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
 * 1. 主区域拖拽：60 帧手指滑动
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 1. 主区域拖拽 60 帧（模拟 1 秒的手指滑动）═══')
{
  const p = fresh({ resetMeter: true })
  ok('稿件已排版出可滚动距离', p.data.totalScroll > 1000, `totalScroll=${p.data.totalScroll}`)

  const m = p.__meter
  const before = p.data.offset
  p.onTouchStart({ touches: [{ clientY: 700 }] })
  // 60 帧、每帧上移 6px（手指往上划 = 台词往前走 = offset 增大）
  for (let i = 1; i <= 60; i++) p.onTouchMove({ touches: [{ clientY: 700 - i * 6 }] })
  p.onTouchEnd()

  const perFrame = m.count / 60
  ok('拖拽期间一次都没有重推 lines', m.lines === 0, `lines 推送 ${m.lines} 次`)
  ok('每帧 setData ≤ 1 次', perFrame <= 1.01, `${perFrame.toFixed(2)} 次/帧（共 ${m.count} 次）`)
  ok('单帧 payload 很小（不含台词）', m.maxBytes < 300, `最大 ${m.maxBytes} 字节`)
  ok('拖拽后位置确实变了', p.data.offset !== before, `${before} → ${p.data.offset}`)
  ok('位置随手指方向正确（下划 = 内容上移 = offset 增大）', p.data.offset > before, `Δ=${p.data.offset - before}`)

  // 与「旧实现」的字节对比：旧版每帧多推一次整份 lines + 一次进度
  const linesBytes = JSON.stringify(p.displayLines).length
  const legacyPerFrame = linesBytes + 120
  const ratio = 1 - m.bytes / (legacyPerFrame * 60)
  ok('总过桥字节相对旧实现降幅 ≥ 95%',
    ratio >= 0.95,
    `现在 ${(m.bytes / 1024).toFixed(1)}KB vs 旧实现约 ${((legacyPerFrame * 60) / 1024).toFixed(0)}KB（降 ${(ratio * 100).toFixed(1)}%）`)
  console.log(`     单帧台词体量 ${(linesBytes / 1024).toFixed(1)}KB × 60 帧 = ${((linesBytes * 60) / 1024 / 1024).toFixed(2)}MB —— 这就是以前卡顿的来源`)
}

/* ══════════════════════════════════════════════════════════════
 * 2. 进度条拖拽：同样一帧一次
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 2. 右侧进度条拖拽 60 帧 ═══')
{
  const p = fresh({ resetMeter: true })
  const m = p.__meter
  p.onProgressTouchStart({ touches: [{ clientY: 100 }] })
  // 按下落位那一次单独算（那是即时反馈，必须有），下面只统计 60 帧滑动
  m.count = 0; m.bytes = 0; m.lines = 0; m.keys.clear()
  // 每帧 12px，最后一帧 820 > 屏高 812 → 应该被 clamp 到 100%
  for (let i = 1; i <= 60; i++) p.onProgressTouchMove({ touches: [{ clientY: 100 + i * 12 }] })
  p.onProgressTouchEnd()

  const perFrame = m.count / 60
  ok('进度条拖拽期间不重推 lines', m.lines === 0, `lines ${m.lines} 次`)
  ok('进度条每帧 setData ≤ 1 次', perFrame <= 1.01, `${perFrame.toFixed(2)} 次/帧`)
  ok('位置与进度在同一次 setData 里更新（不再分两次）',
    m.keys.has('offset') && m.keys.has('progressValue'), `keys=${Array.from(m.keys).join(',')}`)
  ok('拖到底进度到 100%', p.data.progressValue === 100, `progress=${p.data.progressValue}%`)
}

/* ══════════════════════════════════════════════════════════════
 * 3. 焦点模式：拖拽中不重算焦点行，松手补一次
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 3. 焦点模式：focusIndex 延后到松手 ═══')
{
  const p = fresh({ resetMeter: true })
  // 直接打开 focus（等价于菜单里勾选，避免走一遍滑块）
  p.setData({ focus: true })
  p.data.focus = true
  p._focusIndexBefore = p.data.focusIndex

  const m = p.__meter
  m.count = 0
  m.keys.clear()

  p.onTouchStart({ touches: [{ clientY: 700 }] })
  for (let i = 1; i <= 40; i++) p.onTouchMove({ touches: [{ clientY: 700 - i * 8 }] })
  const duringFocusKey = m.keys.has('focusIndex')
  const duringOffset = p.data.offset
  p.onTouchEnd()

  ok('拖拽过程中不推送 focusIndex（避免整页重算 class）', duringFocusKey === false)
  ok('松手后补算焦点行', p.data.focusIndex !== p._focusIndexBefore,
    `${p._focusIndexBefore} → ${p.data.focusIndex}`)
  ok('焦点行与松手位置一致', p.data.focusIndex === p._focusIndexOf(p.engine.current),
    `focusIndex=${p.data.focusIndex} 期望=${p._focusIndexOf(p.engine.current)}`)
  ok('拖拽本身仍然生效', duringOffset > 0, `offset=${duringOffset}`)
}

/* ══════════════════════════════════════════════════════════════
 * 4. 功能不回归：边界、clamp、续播
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 4. 功能不回归 ═══')
{
  const p = fresh({ resetMeter: true })
  const total = p.data.totalScroll

  p._seekPx(-9999)
  ok('向上拖出边界 → 停在 0', p.data.offset === 0, `offset=${p.data.offset}`)
  p._seekPx(total + 9999)
  ok('向下拖出边界 → 停在 totalScroll', p.data.offset === total, `offset=${p.data.offset}`)

  // 播放中拖拽 → 暂停 → 松手续播
  const q = fresh({ resetMeter: true })
  q.onTapPlay()
  ok('先处于播放态', q.data.playing === true)
  q.onTouchStart({ touches: [{ clientY: 500 }] })
  // 2026-11-23 改手势：按下不动不再停表（否则轻点会「停一下又起」，单击永远停不下来）
  ok('按下不动不暂停', q.data.playing === true)
  q.onTouchMove({ touches: [{ clientY: 460 }] })
  ok('真的拖动了才暂停', q.data.playing === false)
  q.onTouchEnd()
  ok('松手恢复播放', q.data.playing === true)

  // 没有位移的 move 不应该产生 setData（判等生效）
  const r = fresh({ resetMeter: true })
  r.onTouchStart({ touches: [{ clientY: 600 }] })
  r.onTouchMove({ touches: [{ clientY: 600 }] })
  r.onTouchMove({ touches: [{ clientY: 600 }] })
  ok('原地不动不发 setData（同一位置判等跳过）', r.__meter.count === 0, `${r.__meter.count} 次`)
}

/* ══════════════════════════════════════════════════════════════
 * 5. 播放路径没被拖累：逐帧回调仍然每帧最多一次
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 5. 播放路径：逐帧回调仍然是「一帧一次、不发 lines」═══')
{
  const p = fresh({ resetMeter: true })
  p.onTapPlay()
  const m = p.__meter
  m.count = 0
  m.lines = 0
  m.keys.clear()
  step(1000) // 播 1 秒 ≈ 60 帧
  const frames = Math.round(1000 / 16)
  ok('播放 1 秒期间不重推 lines', m.lines === 0, `lines ${m.lines} 次`)
  ok('每帧 setData 不超过 1 次', m.count <= frames + 2, `${m.count} 次 / ${frames} 帧`)
  ok('播放期间只动机器友好的字段', !m.keys.has('lines') && m.keys.has('offset'),
    `keys=${Array.from(m.keys).join(',')}`)
}

console.log('\n────────────────────────────')
console.log(pass + ' 通过 / ' + fail + ' 失败')
process.exit(fail ? 1 : 0)
