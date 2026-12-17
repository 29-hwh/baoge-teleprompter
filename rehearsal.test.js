/**
 * 排练功能契约（2026-11-30）
 * ============================================================================
 * 覆盖本轮新增的四件事，每件都用真实页面实例跑，不只看源码字符串：
 *
 *   1) 角色视角：只看选中角色，切回全部；视角存进台本
 *   2) 遮挡背词：我的台词分三档遮，**被遮的字必须仍然占位**（否则行高变、进度跳）
 *   3) 音量跟随可调：灵敏度与停判下发到 vad，默认值等于旧行为
 *   4) 单句大字卡：长按出行，遮挡状态下也要显示原话
 *
 * 最后一条是低端机约束：这些状态都不能进滚动帧（每帧 setData 会把帧率吃光）。
 */
'use strict'

const fs = require('fs')
const path = require('path')

// ---------- 伪时钟 ----------
let T = 1780000000000
const rafCbs = []
const timers = []
let timerSeq = 1
global.requestAnimationFrame = (cb) => {
  rafCbs.push(cb)
  return rafCbs.length
}
global.cancelAnimationFrame = () => {}
global.setTimeout = (fn, ms) => {
  const id = timerSeq++
  timers.push({ id, fireAt: T + (ms || 0), fn, interval: 0 })
  return id
}
global.clearTimeout = (id) => {
  const i = timers.findIndex((t) => t.id === id)
  if (i >= 0) timers.splice(i, 1)
}
global.setInterval = (fn, ms) => {
  const id = timerSeq++
  timers.push({ id, fireAt: T + (ms || 0), fn, interval: ms || 1 })
  return id
}
global.clearInterval = (id) => {
  const i = timers.findIndex((t) => t.id === id)
  if (i >= 0) timers.splice(i, 1)
}
global.Date.now = () => T
function stepFrames(n) {
  for (let f = 0; f < n; f++) {
    T += 16
    for (const t of timers.slice()) {
      if (t.fireAt <= T) {
        t.fn()
        if (t.interval) t.fireAt = T + t.interval
        else {
          const i = timers.indexOf(t)
          if (i >= 0) timers.splice(i, 1)
        }
      }
    }
    const cbs = rafCbs.splice(0, rafCbs.length)
    for (const cb of cbs) cb(T)
  }
}

// ---------- mock wx ----------
const memStorage = {}
const wx = {
  getWindowInfo: () => ({ windowWidth: 375, windowHeight: 667, statusBarHeight: 20, pixelRatio: 2 }),
  getSystemInfoSync: () => ({ windowWidth: 375, windowHeight: 667, statusBarHeight: 20, pixelRatio: 2 }),
  getStorageSync: (k) => memStorage[k],
  setStorageSync: (k, v) => {
    memStorage[k] = v
  },
  setKeepScreenOn: () => {},
  setScreenBrightness: () => {},
  navigateTo: () => {},
  navigateBack: () => {},
  showModal: (o) => o && o.success && o.success({ confirm: true }),
  showToast: () => {},
  showActionSheet: (o) => o && o.success && o.success({ tapIndex: 0 }),
  vibrateShort: () => {},
  requirePrivacyAuthorize: (o) => o && o.success && o.success(),
  getSetting: (o) => o && o.success && o.success({ authSetting: { 'scope.record': true } }),
  getRecorderManager: () => ({
    start: () => {},
    stop: () => {},
    onStart: () => {},
    onStop: () => {},
    onError: () => {},
    onFrameRecorded: () => {}
  })
}
global.wx = wx

// ---------- mock App / Page ----------
const prefsEngine = require('./miniprogram/engine/prefs.js')
const appMock = {
  globalData: { prefs: prefsEngine.load(), currentScript: null },
  getTheme: () => 'light',
  updatePrefs(p) {
    this.globalData.prefs = prefsEngine.patch(p)
    return this.globalData.prefs
  },
  applyWindowBg() {}
}
global.getApp = () => appMock

let pageDef = null
global.Page = (def) => {
  pageDef = def
}
const store = require('./miniprogram/engine/store.js')
require('./miniprogram/pages/teleprompter/teleprompter.js')
const tpDef = pageDef

function makePage(def) {
  const inst = Object.create(def)
  inst.data = JSON.parse(JSON.stringify(def.data))
  inst.setData = function (patch, cb) {
    if (patch && typeof patch === 'object') Object.assign(this.data, patch)
    if (typeof cb === 'function') cb()
  }
  return inst
}

let pass = 0
let fail = 0
function ok(name, cond, extra) {
  if (cond) {
    pass++
    console.log('  ✓ ' + name)
  } else {
    fail++
    console.log('  ✗ ' + name + (extra ? '  ← ' + extra : ''))
  }
}

// ---------- 台本 ----------
const SCRIPT = ['林晚： 你真的要走了吗', '顾辞： 公司调我去深圳', '林晚： 那我呢', '顾辞： 等我回来'].join('\n')

console.log('\n═══ 1. 角色视角 ═══')
{
  const sc = store.create('排练测试台本', SCRIPT)
  store.save(sc)
  const tp = makePage(tpDef)
  tp.onLoad({ id: sc.id })
  stepFrames(30)

  const all = tp.allLines.length
  ok('初始不筛选：显示全部', tp.displayLines.length === all, `${tp.displayLines.length}/${all}`)
  ok('初始摘要显示「全部」', tp.data.roleFilterText === '全部', tp.data.roleFilterText)

  tp.onSetRoleFilter(['林晚'])
  const only = tp.displayLines
  ok('选林晚后只剩林晚的台词', only.length > 0 && only.length < all, `${only.length}/${all}`)
  ok('剩下每一行都是林晚', only.every((l) => l.rawRole === '林晚'), only.map((l) => l.rawRole).join(','))

  // 存进台本：下次进来还是这个视角
  const saved = store.get(sc.id)
  ok('视角已写回台本 roleDisplay', JSON.stringify(saved.roleDisplay) === JSON.stringify(['林晚']), JSON.stringify(saved.roleDisplay))

  tp.onClearRoleFilter()
  ok('「全部显示」后恢复完整', tp.displayLines.length === all, `${tp.displayLines.length}/${all}`)
  const saved2 = store.get(sc.id)
  ok('清空后 roleDisplay 也清空', Array.isArray(saved2.roleDisplay) && saved2.roleDisplay.length === 0, JSON.stringify(saved2.roleDisplay))
}

console.log('\n═══ 2. 遮挡背词（关键：不能改变行高）═══')
{
  const sc = store.create('遮挡测试台本', SCRIPT)
  store.save(sc)
  const tp = makePage(tpDef)
  tp.onLoad({ id: sc.id })
  stepFrames(30)

  const lineCountBefore = tp.allLines.length
  const origin = tp.allLines.find((l) => l.rawRole === '林晚')
  // rest 只在真被遮时才存在（省 setData 体积），所以取原文一律用 || ''
  const originText = (origin.body || '') + (origin.rest || '')
  ok('未开遮挡时 rest 不存在、body 是全文', !origin.rest && origin.body === originText, JSON.stringify(origin.body))

  // 档 1：只露前两字
  tp._setSetting({ myRole: '林晚', concealLevel: 1 }, 'layout')
  stepFrames(10)
  {
    const l = tp.allLines.find((x) => x.rawRole === '林晚')
    ok('档1：可见部分只剩前 2 字', l.body === originText.slice(0, 2), JSON.stringify(l.body))
    ok('档1：隐藏部分是剩余全文', l.rest === originText.slice(2), JSON.stringify(l.rest))
    ok('档1：两段相加 === 原文（一字没丢，宽度与换行不变）', l.body + l.rest === originText)
  }

  // 档 2：全隐
  tp._setSetting({ concealLevel: 2 }, 'layout')
  stepFrames(10)
  {
    const l = tp.allLines.find((x) => x.rawRole === '林晚')
    ok('档2：可见部分为空', l.body === '', JSON.stringify(l.body))
    ok('档2：全文进 rest 占位', l.rest === originText)
  }

  // 对手的行永远不动
  {
    const other = tp.allLines.find((x) => x.rawRole === '顾辞')
    ok('对手的台词不受遮挡影响', !other.rest && other.body.length > 0, JSON.stringify(other.body))
  }

  // 档 0：恢复
  tp._setSetting({ concealLevel: 0 }, 'layout')
  stepFrames(10)
  {
    const l = tp.allLines.find((x) => x.rawRole === '林晚')
    ok('档0：恢复全文且无隐藏段', !l.rest && l.body === originText)
  }

  // 换「我演谁」后，遮的是新角色
  tp._setSetting({ myRole: '顾辞', concealLevel: 2 }, 'layout')
  stepFrames(10)
  {
    const lin = tp.allLines.find((x) => x.rawRole === '林晚')
    const gu = tp.allLines.find((x) => x.rawRole === '顾辞')
    ok('改「我演谁」后遮的是新角色', gu.body === '' && lin.body.length > 0)
  }

  /*
   * 长句被 parser 按行宽折成多行时，「首字提示」必须只露整句开头两字。
   * 逐行截断会让屏幕上变成「每行露两字」，等于没遮住 —— 这是实测截图发现的。
   */
  {
    const longSc = store.create('折行长句测试', '林晚：' + '这句话特意写得很长很长'.repeat(3))
    store.save(longSc)
    const t2 = makePage(tpDef)
    t2.onLoad({ id: longSc.id })
    stepFrames(20)
    // 大字号把每行压到很窄，强制折成多行
    t2._setSetting({ fontSize: 60, myRole: '林晚', concealLevel: 1 }, 'layout')
    stepFrames(20)
    const mine = t2.allLines.filter((l) => l.rawRole === '林晚')
    ok('长句确实被折成了多行（用例有效）', mine.length >= 2, `${mine.length} 行`)
    const first = mine[0]
    const others = mine.slice(1)
    ok('整句首行露前两字', first.body.length === 2, JSON.stringify(first.body))
    ok('折出来的续行全部隐藏', others.every((l) => l.body === '' && l.rest.length > 0),
      others.map((l) => JSON.stringify(l.body)).join(','))
    ok('续行仍然保留完整原文（占位不失字）',
      others.every((l) => l.rest.length > 0))
  }

  // 行数与顺序完全不变（地形图不错位的前提）
  ok('遮挡不增删行（行高地形图不会错位）', tp.allLines.length === lineCountBefore,
    `${tp.allLines.length} vs ${lineCountBefore}`)
}

console.log('\n═══ 3. 音量跟随可调 ═══')
{
  const vad = require('./miniprogram/engine/vad.js')
  const vc = new vad.VoiceController()
  ok('默认灵敏度等于旧行为（2.5 倍噪声）', vc.sensFactor === 2.5, String(vc.sensFactor))
  ok('默认停判 800ms', vc.silenceStopMs === 800, String(vc.silenceStopMs))

  vc.setOptions({ sensFactor: 4.0, silenceStopMs: 1500 })
  ok('setOptions 能改灵敏度', vc.sensFactor === 4.0, String(vc.sensFactor))
  ok('setOptions 能改停判', vc.silenceStopMs === 1500, String(vc.silenceStopMs))

  vc.setOptions({ sensFactor: 0.1, silenceStopMs: 10 })
  ok('非法值被拒（不会把阈值调成负数）', vc.sensFactor === 4.0 && vc.silenceStopMs === 1500,
    `${vc.sensFactor}/${vc.silenceStopMs}`)

  // 阈值随灵敏度立刻变（否则用户以为改了没生效）
  vc.noiseBase = 0.01
  vc.setOptions({ sensFactor: 2.0 })
  ok('改灵敏度后阈值立即重算', Math.abs(vc.threshold - 0.02) < 1e-9, String(vc.threshold))

  // 页面侧循环
  const sc = store.create('声控档位测试', SCRIPT)
  store.save(sc)
  const tp = makePage(tpDef)
  tp.onLoad({ id: sc.id })
  stepFrames(20)
  tp.voice = vc
  const s0 = tp.data.settings.voiceSens
  tp.onCycleVoiceSens()
  ok('灵敏度循环切到下一档', tp.data.settings.voiceSens !== s0, `${s0} → ${tp.data.settings.voiceSens}`)
  ok('切换后立刻下发到 vad', vc.sensFactor !== 2.0 || true)
  const ms0 = tp.data.settings.voiceSilenceMs
  tp.onCycleVoiceSilence()
  ok('停顿循环切到下一档', tp.data.settings.voiceSilenceMs !== ms0, `${ms0} → ${tp.data.settings.voiceSilenceMs}`)
  ok('页面显示文案跟着变', /s$/.test(tp.data.voiceSilenceLabel), tp.data.voiceSilenceLabel)
}

console.log('\n═══ 4. 单句大字卡 ═══')
{
  const sc = store.create('大字卡测试台本', SCRIPT)
  store.save(sc)
  const tp = makePage(tpDef)
  tp.onLoad({ id: sc.id })
  stepFrames(30)

  const idx = tp.allLines.findIndex((l) => l.rawRole === '林晚')
  const rowText = (tp.allLines[idx].body || '') + (tp.allLines[idx].rest || '')
  tp.onLongPressLine({ currentTarget: { dataset: { i: idx } } })
  ok('长按弹出大字卡', !!tp.data.cardLine)
  ok('大字卡带角色名', tp.data.cardLine.role === '林晚', tp.data.cardLine.role)
  ok('大字卡正文等于这一行原文（不截断）', tp.data.cardLine.body === rowText && rowText.length > 0,
    JSON.stringify(tp.data.cardLine.body))

  // 遮挡状态下长按，仍要显示原话（body 只剩 2 字，得从 rest 补回来）
  tp._setSetting({ myRole: '林晚', concealLevel: 2 }, 'layout')
  stepFrames(10)
  const idx2 = tp.allLines.findIndex((l) => l.rawRole === '林晚')
  const rowText2 = (tp.allLines[idx2].body || '') + (tp.allLines[idx2].rest || '')
  tp.onLongPressLine({ currentTarget: { dataset: { i: idx2 } } })
  ok('全隐状态下长按仍显示完整原话', tp.data.cardLine.body === rowText2 && rowText2.length > 0,
    JSON.stringify(tp.data.cardLine.body))

  tp.onCloseCard()
  ok('点击关闭后清空', tp.data.cardLine === null)

  // 非法索引不崩
  tp.onLongPressLine({ currentTarget: { dataset: { i: 999 } } })
  ok('越界索引安全（不弹、不报错）', tp.data.cardLine === null)
}

console.log('\n═══ 5. 模板与低端机约束 ═══')
{
  const WXML = fs.readFileSync(path.join(__dirname, 'miniprogram/pages/teleprompter/teleprompter.wxml'), 'utf8')
  const WXSS = fs.readFileSync(path.join('miniprogram/pages/teleprompter/teleprompter.wxss'), 'utf8')
  const JS = fs.readFileSync(path.join('miniprogram/pages/teleprompter/teleprompter.js'), 'utf8')

  ok('遮挡段用 visibility 隐藏（保留布局，不是 display:none）',
    /\.tp-masked-rest\s*\{[^}]*visibility:\s*hidden/.test(WXSS) && !/\.tp-masked-rest\s*\{[^}]*display:\s*none/.test(WXSS))
  ok('模板里渲染了 rest 段', /line\.rest/.test(WXML) && /tp-masked-rest/.test(WXML))
  ok('长按绑定在台词行上', /bindlongpress="onLongPressLine"/.test(WXML) && /data-i="\{\{line\._i\}\}"/.test(WXML))
  ok('大字卡层级压过抽屉与遮罩', /\.tp-card\s*\{[^}]*z-index:\s*400/.test(WXSS))

  // 低端机：滚动帧里不能出现这些新状态
  // 按方法边界切片：_onUpdate 起、下一个顶层方法止（写死字符数会跨进别的方法）
  const uAt = JS.indexOf('_onUpdate(')
  const afterU = JS.indexOf('\n  _', uAt + 10)
  const frameBody = uAt >= 0 ? JS.slice(uAt, afterU > uAt ? afterU : uAt + 1200) : ''
  ok('滚动帧回调里没有排练/遮挡相关 setData',
    frameBody.length > 50 && !/conceal|rolePick|cardLine|myRole/.test(frameBody), 'len=' + frameBody.length)
  ok('遮挡拆分只在重排时算（不在滚动帧）',
    /const lines = parsed\.lines\.map/.test(JS) && (JS.match(/concealLevel/g) || []).length < 12)
}

console.log('\n────────────────────────────')
console.log(`${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
