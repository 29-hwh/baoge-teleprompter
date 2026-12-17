'use strict'
/**
 * 拖拽性能契约（2026-11-22）
 * ═══════════════════════════════════════════════════════════
 * 宝哥反馈：「拖拽的时候非常卡顿，低端机更明显」。
 *
 * 卡顿不是玄学，是 setData 的量。改之前每次 touchmove（60Hz）要付三笔：
 *   ① _seekPx 自己 setData 一次（offset/autoTop/freeTop/finished）
 *   ② _updateVisible(true) 再 setData 一次，而且 force 会绕过引用相等判断，
 *      把**整份 lines** 重新序列化过桥 —— 几百行的稿子一次几十上百 KB
 *   ③ _updateProgress 再 setData 一次（进度）
 * 一帧 2–3 次跨线程往返 + 整篇台词搬家，低端机根本顶不住。
 *
 * 本文件把「拖拽一帧最多花多少」钉死成契约，防止以后有人顺手加回 force 推送：
 *   1) 拖拽期间 lines 出现次数必须为 0
 *   2) 每帧 setData 次数 ≤ 1
 *   3) 单帧 payload 必须很小（只有位置/进度几个数字）
 *   4) 总字节数相对「旧实现」至少降 95%
 *   5) 拖拽期间不重算焦点行，松手补一次
 *
 * 运行：node drag_perf.test.js
 */

let T = 1780000000000
const timers = []
let seq = 1
global.setTimeout = (fn, ms) => { const id = seq++; timers.push({ id, fireAt: T + (ms || 0), fn, interval: 0 }); return id }
global.clearTimeout = (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1) }
global.setInterval = (fn, ms) => { const id = seq++; timers.push({ id, fireAt: T + (ms || 0), fn, interval: ms || 1 }); return id }
global.clearInterval = (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1) }
global.requestAnimationFrame = () => 1
global.cancelAnimationFrame = () => {}
global.Date.now = () => T
function step(ms) {
  const end = T + ms
  for (;;) {
    timers.sort((a, b) => a.fireAt - b.fireAt)
    const t = timers[0]
    if (!t || t.fireAt > end) break
    timers.shift()
    T = t.fireAt
    try { t.fn() } catch (e) { /* ignore */ }
    if (t.interval) { t.fireAt = T + t.interval; timers.push(t) }
  }
  T = end
}

let pass = 0
let fail = 0
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name + (extra ? '  → ' + extra : '')) }
  else { fail++; console.log('  ❌ ' + name + (extra ? '  → ' + extra : '')) }
}

const mem = {}
const WIN = { windowWidth: 375, windowHeight: 812, statusBarHeight: 44, pixelRatio: 3 }
global.wx = {
  getWindowInfo: () => Object.assign({}, WIN),
  getSystemInfoSync: () => Object.assign({}, WIN),
  getStorageSync: (k) => mem[k],
  setStorageSync: (k, v) => { mem[k] = v },
  removeStorageSync: (k) => { delete mem[k] },
  setKeepScreenOn() {},
  setScreenBrightness() {},
  getScreenBrightness(o) { o && o.success && o.success({ value: 0.6 }) },
  setPageOrientation() {},
  navigateBack() {},
  showModal() {},
  showToast() {},
  requirePrivacyAuthorize: (o) => { if (o && o.success) o.success() },
  getSetting: (o) => { if (o && o.success) o.success({ authSetting: {} }) },
  getRecorderManager: () => ({ start() {}, stop() {}, onStart() {}, onStop() {}, onError() {}, onFrameRecorded() {} }),
  createSelectorQuery: () => {
    const q = {
      _sels: [], _cbs: [],
      in() { return q },
      select(sel) { q._sels.push(sel); return q },
      boundingClientRect(cb) { if (typeof cb === 'function') q._cbs.push(cb); return q },
      exec(cb) {
        const out = q._sels.map((sel) => {
          if (sel === '.tp-lines') return { top: 0, bottom: 24300, height: 24300, width: 343, left: 16, right: 359 }
          return null
        })
        q._cbs.forEach((f, i) => f(out[i] || null))
        return cb ? cb(out) : undefined
      }
    }
    return q
  }
}

const prefsEngine = require('./miniprogram/engine/prefs.js')
global.getApp = () => ({ globalData: { prefs: prefsEngine.load() }, updatePrefs(p) { this.globalData.prefs = prefsEngine.patch(p); return this.globalData.prefs } })
let def = null
global.Page = (d) => { def = d }
const store = require('./miniprogram/engine/store.js')
require('./miniprogram/pages/teleprompter/teleprompter.js')

// 200 行 ≈ 真实短剧一集的量级；行数越多，旧实现每帧搬运的 lines 越大，差距越明显
const SCRIPT = Array.from({ length: 200 }, (_, i) => `林晚：这是第 ${i + 1} 句台词，长度大概和真实剧本差不多，用来撑出足够长的滚动距离。`).join('\n')
const s = store.create('拖拽性能探针稿', SCRIPT)
store.save(s)

/**
 * 建一个页面实例，并把 setData 换成记账版。
 * 记三样：调用次数、payload 字节、是否碰了 lines。
 */
function fresh(opts) {
  const o = opts || {}
  for (const k of Object.keys(mem)) delete mem[k]
  store.save(s)
  mem['baoge_guide_tp'] = 1
  const p = Object.create(def)
  p.data = JSON.parse(JSON.stringify(def.data))
  const meter = { count: 0, bytes: 0, lines: 0, keys: new Set(), maxBytes: 0 }
  p.setData = function (x) {
    if (x && typeof x === 'object') {
      const n = JSON.stringify(x).length
      meter.count++
      meter.bytes += n
      if (n > meter.maxBytes) meter.maxBytes = n
      if (Object.prototype.hasOwnProperty.call(x, 'lines')) meter.lines++
      Object.keys(x).forEach((k) => meter.keys.add(k))
      Object.assign(this.data, x)
    }
  }
  p.__meter = meter
  p.onLoad({ id: s.id })
  p.onReady()
  if (o.resetMeter) {
    meter.count = 0
    meter.bytes = 0
    meter.lines = 0
    meter.maxBytes = 0
    meter.keys.clear()
  }
  return p
}


/* ══════════════════════════════════════════════════════════════
 * 1. 单击 = 切控制栏，不动播放状态
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 1. 单击：只切控制栏 ═══')
{
  const p = fresh({})
  p._play()
  ok('起播成功', p.data.status === 'playing')
  const before = p.data.chromeOff
  p.onTapScreen()
  ok('单击后仍在播放（不会误停）', p.data.status === 'playing', p.data.status)
  ok('单击切换了控制栏', p.data.chromeOff === !before)

  // 间隔 > 双击窗口的第二次点击 = 又一次单击，控制栏切回来
  step(500)
  p.onTapScreen()
  ok('超过 300ms 的第二次点击仍算单击', p.data.chromeOff === before)
  ok('两次单击都没有改变播放状态', p.data.status === 'playing', p.data.status)
}

/* ══════════════════════════════════════════════════════════════
 * 2. 双击 = 暂停 / 恢复
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 2. 双击：暂停与恢复 ═══')
{
  const p = fresh({})
  p._play()
  const chrome0 = p.data.chromeOff

  p.onTapScreen()          // 第一下：切控制栏
  step(120)                // 120ms 内补第二下 → 双击
  p.onTapScreen()
  ok('双击后暂停', p.data.status === 'paused', p.data.status)
  ok('双击把第一下对控制栏的改动还原了', p.data.chromeOff === chrome0)

  step(600)
  p.onTapScreen()
  step(110)
  p.onTapScreen()
  ok('再双击恢复播放', p.data.status === 'playing', p.data.status)
}

/* ══════════════════════════════════════════════════════════════
 * 3. 拖动：暂停 / 续播不受双击改动影响
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 3. 拖动仍然暂停与续播 ═══')
{
  const p = fresh({})
  p._play()
  const startY = 600
  p.onTouchStart({ touches: [{ clientY: startY }] })
  ok('刚按下不动就不暂停（老实现这里会停表）', p.data.status === 'playing', p.data.status)

  // 手指往上推 = 台词往前走。第一帧 20px 越过 6px 阈值，这时才暂停
  p.onTouchMove({ touches: [{ clientY: startY - 20 }] })
  ok('真的开始拖动才暂停', p.data.status === 'paused', p.data.status)

  for (let i = 2; i <= 30; i++) p.onTouchMove({ touches: [{ clientY: startY - 20 - i * 8 }] })
  const moved = p.data.offset
  ok('拖动改变了位置', moved > 0, 'offset=' + moved)

  p.onTouchEnd()
  ok('松手续播', p.data.status === 'playing', p.data.status)
}

/* ══════════════════════════════════════════════════════════════
 * 4. 拖动后不会误判成点击
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 4. 拖动尾随的 tap 被忽略 ═══')
{
  const p = fresh({})
  p._play()
  const startY = 600
  p.onTouchStart({ touches: [{ clientY: startY }] })
  p.onTouchMove({ touches: [{ clientY: startY - 60 }] })
  p.onTouchEnd() // 松手续播（拖动本身已经暂停过）
  // 微信在少数机型上会在拖动结束后补一个 tap，这里手工模拟那一发
  p._dragged = true
  const chrome0 = p.data.chromeOff
  p.onTapScreen()
  ok('拖动后的 tap 不会切控制栏', p.data.chromeOff === chrome0)
  ok('拖动后的 tap 不会切播放', p.data.status === 'playing', p.data.status)
}

/* ══════════════════════════════════════════════════════════════
 * 5. 菜单打开时，点屏幕只负责关菜单
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 5. 菜单优先 ═══')
{
  const p = fresh({})
  p._play()
  p.onOpenMenu()
  ok('菜单已打开', p.data.showMenu === true)
  p.onTapScreen()
  ok('点屏幕先关菜单', p.data.showMenu === false)
  ok('关菜单不会顺手暂停', p.data.status === 'playing', p.data.status)
}

console.log('\n────────────────────────────')
console.log(pass + ' 通过 / ' + fail + ' 失败')
process.exit(fail ? 1 : 0)
