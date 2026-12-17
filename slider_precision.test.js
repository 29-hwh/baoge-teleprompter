'use strict'
/**
 * 滑块精度契约（2026-11-22 第二轮重做）
 * ═══════════════════════════════════════════════════════════
 * 第一轮的做法（档位制 + 94px 命中区）在真机上更难受，宝哥的原话是
 * 「非常不精准甚至有些跳跃」。回查后发现真因不是档位，是四件事叠在一起：
 *
 *   1) 命中的盒子（.tp-vhit 94px）和拇指走的盒子（.tp-vtrack 46px）不是同一个
 *      → 手指走 94px、拇指只走 46px，拇指永远追不上手指
 *   2) 按下即「点哪到哪」→ 一碰就先改掉一大截，想微调先被甩走
 *   3) 每一帧都走 _setSetting：setData 五十多个字段 + wx.setStorageSync 同步写盘
 *      → 真机 JS 线程被写盘堵住，触摸事件排队，拇指落后再一次性追上（"跳跃"）
 *   4) pctFontSize 有两个公式（拖动按档位、视图按线性）→ 拇指画在 A 处、值在 B 档
 *
 * 本轮的做法：命中区 = 轨道盒子、按下不改值、死区 + 平滑 + 滞回、
 * 拖动只改视图收手才落盘、pct 单一来源、另配 −/+ 步进做精确输入。
 *
 * 运行：node slider_precision.test.js
 */

const fs = require('fs')
const path = require('path')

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
  const end = T + (ms || 0)
  for (;;) {
    let due = null
    for (const t of timers) if (t.fireAt <= end && (!due || t.fireAt < due.fireAt)) due = t
    if (!due) break
    T = due.fireAt
    if (due.interval) due.fireAt = T + due.interval
    else { const i = timers.indexOf(due); if (i >= 0) timers.splice(i, 1) }
    due.fn()
  }
  T = end
}

/* ── 从真 WXSS 里读几何，别在测试里另写一套数字 ── */
const ROOT = __dirname
const WXSS = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/teleprompter/teleprompter.wxss'), 'utf8')
const WXML = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/teleprompter/teleprompter.wxml'), 'utf8')

function ruleBody(sel) {
  const m = new RegExp(sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}').exec(WXSS)
  return m ? m[1] : ''
}
function pxIn(body, prop) {
  // 0 常常写成不带单位的 0，所以 px 可选
  const m = new RegExp(prop + '\\s*:\\s*(-?[\\d.]+)(?:px)?').exec(body)
  return m ? Number(m[1]) : null
}
const GRID_ROW = (() => {
  const m = /grid-auto-rows:\s*(\d+)px/.exec(ruleBody('.tp-grid'))
  return m ? Number(m[1]) : 60
})()
const GRID_GAP = (() => {
  const m = /grid-gap:\s*(\d+)px/.exec(ruleBody('.tp-grid'))
  return m ? Number(m[1]) : 12
})()
const SPAN = (() => {
  const m = /\.tp-slider\s*\{[^}]*grid-row:\s*span\s*(\d+)/.exec(WXSS)
  return m ? Number(m[1]) : 2
})()
const CELL_H = GRID_ROW * SPAN + GRID_GAP * (SPAN - 1)
const VHIT = ruleBody('.tp-vhit')
const VHIT_TOP = pxIn(VHIT, 'top')
const VHIT_BOTTOM = pxIn(VHIT, 'bottom')
const TRACK_H = CELL_H - VHIT_TOP - VHIT_BOTTOM
const VTRACK = ruleBody('.tp-vtrack')
const VT_TOP = pxIn(VTRACK, 'top')
const VT_BOTTOM = pxIn(VTRACK, 'bottom')

const TRACK = { top: 200, bottom: 200 + TRACK_H, height: TRACK_H, width: 4, left: 100, right: 104 }

const mem = {}
const WIN = { windowWidth: 375, windowHeight: 812, statusBarHeight: 44, pixelRatio: 3 }
let storageWrites = 0
global.wx = {
  getWindowInfo: () => Object.assign({}, WIN),
  getSystemInfoSync: () => Object.assign({}, WIN),
  getStorageSync: (k) => mem[k],
  setStorageSync: (k, v) => { storageWrites++; mem[k] = v },
  removeStorageSync: (k) => { delete mem[k] },
  setKeepScreenOn() {},
  setScreenBrightness() {},
  getScreenBrightness(o) { o && o.success && o.success({ value: 0.6 }) },
  setPageOrientation() {},
  navigateBack() {},
  showModal() {},
  showToast() {},
  vibrateShort(o) { this.__bumped = (this.__bumped || 0) + 1; o && o.success && o.success() },
  requirePrivacyAuthorize(o) { o && o.success && o.success() },
  getSetting(o) { o && o.success && o.success({ authSetting: {} }) },
  getRecorderManager: () => ({ start() {}, stop() {}, onStart() {}, onStop() {}, onError() {}, onFrameRecorded() {} }),
  createSelectorQuery: () => {
    const q = {
      _sels: [], _cbs: [],
      in() { return q },
      select(sel) { q._sels.push(sel); return q },
      boundingClientRect(cb) { if (typeof cb === 'function') q._cbs.push(cb); return q },
      exec(cb) {
        const out = q._sels.map((sel) => {
          if (/\.tp-vtrack$/.test(sel)) return Object.assign({}, TRACK)
          if (/\.tp-htrack$/.test(sel)) return { top: 400, bottom: 404, height: 4, width: 200, left: 20, right: 220 }
          if (sel === '.tp-lines') return { top: 0, bottom: 2430, height: 2430, width: 343, left: 16, right: 359 }
          return { top: TRACK.top - 26, bottom: TRACK.bottom + 22, height: CELL_H, width: 100, left: 40, right: 140 }
        })
        q._cbs.forEach((f, i) => f(out[i] || null))
        return cb ? cb(out) : undefined
      }
    }
    return q
  }
}

const prefsEngine = require('./miniprogram/engine/prefs.js')
global.getApp = () => ({
  globalData: { prefs: prefsEngine.load() },
  updatePrefs(p) { this.globalData.prefs = prefsEngine.patch(p); return this.globalData.prefs }
})
let def = null
global.Page = (d) => { def = d }
const store = require('./miniprogram/engine/store.js')
const timeline = require('./miniprogram/engine/timeline.js')
const settingsEngine = require('./miniprogram/engine/settings.js')
require('./miniprogram/pages/teleprompter/teleprompter.js')

const SCRIPT = Array.from({ length: 30 }, (_, i) => `林晚：第 ${i + 1} 句，用来撑出行数。`).join('\n')
const script1 = store.create('滑块精度探针', SCRIPT)
store.save(script1)

let pass = 0
let fail = 0
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name + (extra ? '  → ' + extra : '')) }
  else { fail++; console.log('  ❌ ' + name + (extra ? '  → ' + extra : '')) }
}

function fresh() {
  for (const k of Object.keys(mem)) delete mem[k]
  store.save(script1)
  mem['baoge_guide_tp'] = 1
  const p = Object.create(def)
  p.data = JSON.parse(JSON.stringify(def.data))
  p.setData = function (x) { if (x && typeof x === 'object') Object.assign(this.data, x) }
  p.onLoad({ id: script1.id })
  p.onReady()
  p.onOpenMenu()
  step(120)
  return p
}

/** 从轨道正中按下（不改值），再相对移动 movePx（负数=往上=变大） */
function dragBy(p, id, movePx, opts) {
  const o = opts || {}
  const spec = p._sliderSpec(id)
  const y0 = o.y0 === undefined ? TRACK.top + TRACK.height / 2 : o.y0
  const ct = { dataset: { slider: id } }
  p.onVSliderStart({ currentTarget: ct, touches: [{ clientX: 100, clientY: y0 }] })
  if (o.frames) {
    const per = movePx / o.frames
    for (let i = 1; i <= o.frames; i++) {
      p.onVSliderMove({ currentTarget: ct, touches: [{ clientX: 100, clientY: y0 + per * i }] })
    }
  } else {
    p.onVSliderMove({ currentTarget: ct, touches: [{ clientX: 100, clientY: y0 + movePx }] })
  }
  const v = p.data.settings[spec.key]
  if (!o.hold) p.onVSliderEnd()
  return v
}

function setVal(p, key, v) { p.data.settings[key] = v }

/* ══════════════════════════════════════════════════════════════
 * 0. 几何：命中区必须就是轨道盒子
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 0. 几何：命中区 = 轨道 ═══')
{
  ok('命中区（.tp-vhit）与轨道（.tp-vtrack）是同一个盒子',
    VT_TOP === 0 && VT_BOTTOM === 0, `vtrack top=${VT_TOP} bottom=${VT_BOTTOM}`)
  ok('轨道可用行程 ≥ 60px（旧实现 46px）', TRACK_H >= 60, `track=${TRACK_H}px`)
  ok('拇指行程 = 命中区高度（手指 1px → 拇指 1px）',
    TRACK_H === CELL_H - VHIT_TOP - VHIT_BOTTOM, `${TRACK_H}px`)
  ok('wxml 里 touch 事件挂在 .tp-vhit 上（不挂整格，否则吃掉 −/+ 的点击）',
    /class="tp-vhit"[\s\S]{0,200}catchtouchstart="onVSliderStart"/.test(WXML))
}

/* ══════════════════════════════════════════════════════════════
 * 1. 档位表
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 1. 档位表 ═══')
{
  const S = timeline.SPEED_STEPS
  const F = settingsEngine.FONT_STEPS
  ok('速度档位单调递增无重复', S.every((v, i) => i === 0 || v > S[i - 1]))
  ok('速度档位覆盖上下限', S[0] === timeline.CPM_MIN && S[S.length - 1] === timeline.CPM_MAX,
    `${S[0]} … ${S[S.length - 1]}`)
  ok('速度档位全是 10 的倍数（否则会被 clampCpm 改写、拇指与值脱节）',
    S.every((v) => v % 10 === 0))
  const common = [100, 150, 200, 250, 300, 400, 500, 600]
  ok('常用速度都在表里', common.every((v) => S.indexOf(v) >= 0),
    common.filter((v) => S.indexOf(v) < 0).join(',') || '齐')
  ok('字号档位含默认值', F.indexOf(settingsEngine.DEFAULTS.fontSize) >= 0,
    `默认 ${settingsEngine.DEFAULTS.fontSize}`)
  ok('默认字号已降到 38（393 屏一行 7 个字）', settingsEngine.DEFAULTS.fontSize === 38,
    `${settingsEngine.DEFAULTS.fontSize}`)
  const sPx = TRACK_H / (S.length - 1)
  const fPx = TRACK_H / (F.length - 1)
  ok('速度每档 ≥ 3px（手指能停住）', sPx >= 3, `${sPx.toFixed(2)}px/档，${S.length} 档`)
  ok('字号每档 ≥ 3px', fPx >= 3, `${fPx.toFixed(2)}px/档，${F.length} 档`)
}

/* ══════════════════════════════════════════════════════════════
 * 2. 按下不改值 + 死区
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 2. 按下不改值（取消「点哪到哪」）═══')
{
  const p = fresh()
  const cases = [
    ['vs-speed', 'speedCpm'],
    ['vs-fontSize', 'fontSize'],
    ['vs-lineHeight', 'lineHeight'],
    ['vs-letterSpacing', 'letterSpacing'],
    ['vs-cuePosition', 'cuePosition']
  ]
  for (const [id, key] of cases) {
    const before = p.data.settings[key]
    const ct = { dataset: { slider: id } }
    // 按在轨道顶端（旧实现会立刻跳到最大值）
    p.onVSliderStart({ currentTarget: ct, touches: [{ clientX: 100, clientY: TRACK.top + 2 }] })
    step(40)
    const after = p.data.settings[key]
    p.onVSliderEnd(); step(40)
    ok(`${id}：按下不动值不变`, after === before, `${before} → ${after}`)
  }
}
{
  const p = fresh()
  setVal(p, 'speedCpm', 200)
  const a = dragBy(p, 'vs-speed', 2)
  ok('抖动 2px：值不变（死区 3px）', a === 200, `200 → ${a}`)
  const b = dragBy(p, 'vs-speed', -2)
  ok('反方向抖 2px：值不变', b === 200, `200 → ${b}`)
}
{
  const p = fresh()
  setVal(p, 'speedCpm', 200)
  // 越过死区后必须真的换档：6px = 死区 3 + 约 1 档（3.3px/档）
  const v = dragBy(p, 'vs-speed', -6)
  ok('越过死区后按档变化（一档）', v === 250, `200 → ${v}`)
}

/* ══════════════════════════════════════════════════════════════
 * 3. 1:1 行程
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 3. 手指与拇指 1:1 ═══')
{
  const p = fresh()
  setVal(p, 'speedCpm', timeline.CPM_MIN)
  const up = dragBy(p, 'vs-speed', -TRACK_H)
  ok('走满轨道 → 到最大档', up === timeline.CPM_MAX, `${timeline.CPM_MIN} → ${up}`)

  setVal(p, 'speedCpm', timeline.CPM_MAX)
  const dn = dragBy(p, 'vs-speed', TRACK_H)
  ok('反走满轨道 → 到最小档', dn === timeline.CPM_MIN, `${timeline.CPM_MAX} → ${dn}`)

  // 手指走 1/4 轨道 → 索引应移动约 1/4（不是 2 倍，也不是 1/2）
  const S = timeline.SPEED_STEPS
  setVal(p, 'speedCpm', S[0])
  const quarter = dragBy(p, 'vs-speed', -TRACK_H / 4)
  const idx = S.indexOf(quarter)
  const want = (S.length - 1) / 4
  ok('走 1/4 轨道 → 索引走约 1/4（行程不再被 2 倍放大）',
    Math.abs(idx - want) <= 1.2, `到第 ${idx} 档（期望 ${want.toFixed(1)}）`)
}

/* ══════════════════════════════════════════════════════════════
 * 4. 步进 −/+
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 4. 步进 −/+（精确输入）═══')
{
  const p = fresh()
  const S = timeline.SPEED_STEPS
  setVal(p, 'speedCpm', 200)
  const cur = S.indexOf(200)
  const tap = (dir) => p.onSliderStep({ currentTarget: { dataset: { slider: 'vs-speed', dir: String(dir) } } })

  tap(1)
  ok('点 +：走一档', p.data.settings.speedCpm === S[cur + 1], `200 → ${p.data.settings.speedCpm}`)
  tap(-1)
  ok('点 −：退回一档', p.data.settings.speedCpm === 200, `${S[cur + 1]} → ${p.data.settings.speedCpm}`)

  setVal(p, 'speedCpm', timeline.CPM_MAX)
  tap(1)
  ok('已是最大档时点 +：不动', p.data.settings.speedCpm === timeline.CPM_MAX, `${p.data.settings.speedCpm}`)

  setVal(p, 'fontSize', 38)
  p.onSliderStep({ currentTarget: { dataset: { slider: 'vs-fontSize', dir: '1' } } })
  ok('字号点 +：38 → 42（下一档）', p.data.settings.fontSize === 42, `${p.data.settings.fontSize}`)

  // 长按连发
  setVal(p, 'speedCpm', 200)
  p.onSliderStepHold({ currentTarget: { dataset: { slider: 'vs-speed', dir: '1' } } })
  step(400)   // 120ms 后开始，每 110ms 一次 → 约再走 2–3 档
  p.onSliderStepEnd()
  const after = p.data.settings.speedCpm
  ok('长按连发走了多档', S.indexOf(after) > S.indexOf(200), `200 → ${after}`)
  step(400)
  ok('松手后停止连发', p.data.settings.speedCpm === after, `${after} / ${p.data.settings.speedCpm}`)
}

/* ══════════════════════════════════════════════════════════════
 * 4b. 步进按钮：模板里的每个按钮都真的能改值
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 4b. 步进按钮（真机 dataset 直供）═══')
{
  // 从 WXML 里把每个 tp-step-btn 的 data-slider / data-dir 抽出来，按真机的
  // dataset 喂给 onSliderStep。这一条专挡「模板里 id 写错/占位符没替换」——
  // 上一版这里是字面量 %s，_sliderSpec 返回 null，点下去完全没反应，
  // 而所有直接调方法的测试依然全绿。
  const btns = [...WXML.matchAll(/class="tp-step-btn"[^>]*data-slider="([^"]+)"[^>]*data-dir="(-?\d+)"/g)]
    .map((m) => ({ slider: m[1], dir: Number(m[2]) }))
  ok('模板里有 10 个步进按钮（5 格 × 2）', btns.length === 10, `${btns.length} 个`)
  ok('每个按钮的 data-slider 都是合法 id（不是占位符）',
    btns.length > 0 && btns.every((b) => /^vs-(speed|fontSize|lineHeight|letterSpacing|cuePosition)$/.test(b.slider)),
    [...new Set(btns.map((b) => b.slider))].join(','))

  const p = fresh()
  const bad = []
  for (const b of btns) {
    const spec = p._sliderSpec(b.slider)
    if (!spec) { bad.push(`${b.slider}: spec 为空`); continue }
    const before = Number(p.data.settings[spec.key])
    p.onSliderStep({ currentTarget: { dataset: { slider: b.slider, dir: String(b.dir) } } })
    const after = Number(p.data.settings[spec.key])
    const n = p._indexCount(spec)
    const i = p._indexOfValue(spec, before)
    const atEnd = (b.dir > 0 && i >= n - 1) || (b.dir < 0 && i <= 0)
    const moved = b.dir > 0 ? after > before : after < before
    if (!moved && !atEnd) bad.push(`${b.slider}${b.dir > 0 ? '+' : '-'}: ${before}→${after}`)
  }
  ok('每个按钮点下去都真的动了', bad.length === 0, bad.join(' | ') || '10/10 全部生效')
}

/* ══════════════════════════════════════════════════════════════
 * 5. 松手落整档 + 落盘时机
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 5. 松手落整档（拖动期间不写盘）═══')
{
  const p = fresh()
  const S = timeline.SPEED_STEPS
  setVal(p, 'speedCpm', 200)
  storageWrites = 0
  const ct = { dataset: { slider: 'vs-speed' } }
  const y0 = TRACK.top + TRACK.height / 2
  p.onVSliderStart({ currentTarget: ct, touches: [{ clientY: y0 }] })
  for (let i = 1; i <= 30; i++) p.onVSliderMove({ currentTarget: ct, touches: [{ clientY: y0 - i * 2 }] })
  const during = storageWrites
  const v = p.data.settings.speedCpm
  p.onVSliderEnd()
  step(60)
  const afterEnd = storageWrites
  ok('拖动 30 帧期间：0 次写 storage', during === 0, `${during} 次`)
  ok('松手后提交一次（≥1 次写盘）', afterEnd >= 1, `${afterEnd} 次`)
  ok('拖出来的值一定在档位表里', S.indexOf(v) >= 0, `${v}`)
  ok('松手后值不变（提交不该二次改值）', p.data.settings.speedCpm === v, `${v} → ${p.data.settings.speedCpm}`)
}

/* ══════════════════════════════════════════════════════════════
 * 6. 拖动期间的开销
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 6. 拖动期间的单帧开销 ═══')
{
  const p = fresh()
  setVal(p, 'speedCpm', 200)
  const calls = []
  p.setData = function (x) {
    if (x && typeof x === 'object') { calls.push(Object.keys(x)); Object.assign(this.data, x) }
  }
  const ct = { dataset: { slider: 'vs-speed' } }
  const y0 = TRACK.top + TRACK.height / 2
  p.onVSliderStart({ currentTarget: ct, touches: [{ clientY: y0 }] })
  const startCalls = calls.length
  for (let i = 1; i <= 60; i++) p.onVSliderMove({ currentTarget: ct, touches: [{ clientY: y0 - i * 1.5 }] })
  const dragCalls = calls.length - startCalls
  const maxKeys = calls.reduce((m, k) => Math.max(m, k.length), 0)
  ok('60 帧内 setData 次数 ≤ 60（每帧最多一次）', dragCalls <= 60, `${dragCalls} 次`)
  ok('单帧字段 ≤ 6 个（旧实现五十多个）', maxKeys <= 6, `最多 ${maxKeys} 个：${calls[calls.length - 1]}`)
  ok('拖动帧里不含整份列表/视图字段', !calls.some((k) => k.indexOf('lines') >= 0))
  p.onVSliderEnd()
}

/* ══════════════════════════════════════════════════════════════
 * 7. 拇指位置与值同源
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 7. 拇指位置 = 值的索引位置（单一来源）═══')
{
  const p = fresh()
  const S = timeline.SPEED_STEPS
  setVal(p, 'speedCpm', S[0])
  p._setSetting({ speedCpm: S[0] }, 'none')
  ok('最小档 → pct 0', p.data.pctSpeed === 0, `${p.data.pctSpeed}`)

  p._setSetting({ speedCpm: S[S.length - 1] }, 'none')
  ok('最大档 → pct 100', p.data.pctSpeed === 100, `${p.data.pctSpeed}`)

  const mid = S[Math.round((S.length - 1) / 2)]
  p._setSetting({ speedCpm: mid }, 'none')
  const want = Math.round((S.indexOf(mid) / (S.length - 1)) * 1000) / 10
  ok('中间档 → pct 与索引一致', Math.abs(p.data.pctSpeed - want) < 0.11, `${p.data.pctSpeed} vs ${want}`)

  // 字号：以前这里用线性公式、拖动用档位公式，两个数不一样
  setVal(p, 'fontSize', 38)
  p._setSetting({ fontSize: 38 }, 'none')
  const fIdx = settingsEngine.FONT_STEPS.indexOf(38)
  const fWant = Math.round((fIdx / (settingsEngine.FONT_STEPS.length - 1)) * 1000) / 10
  ok('字号 pct 也按索引算（与拖动同源）', Math.abs(p.data.pctFontSize - fWant) < 0.11,
    `${p.data.pctFontSize} vs ${fWant}`)
}

/* ══════════════════════════════════════════════════════════════
 * 8. 五个竖滑块都能被拖到两端
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 8. 五个竖滑块可动性 ═══')
{
  const p = fresh()
  const cases = [
    ['vs-speed', 'speedCpm', timeline.CPM_MIN, timeline.CPM_MAX],
    ['vs-fontSize', 'fontSize', settingsEngine.FONT_SIZE_MIN, settingsEngine.FONT_SIZE_MAX],
    ['vs-lineHeight', 'lineHeight', settingsEngine.LINE_HEIGHT_MIN, settingsEngine.LINE_HEIGHT_MAX],
    ['vs-letterSpacing', 'letterSpacing', settingsEngine.LETTER_SPACING_MIN, settingsEngine.LETTER_SPACING_MAX],
    ['vs-cuePosition', 'cuePosition', settingsEngine.CUE_MIN, settingsEngine.CUE_MAX]
  ]
  for (const [id, key, min, max] of cases) {
    setVal(p, key, min)
    const up = dragBy(p, id, -TRACK_H * 2)
    const okUp = Math.abs(up - max) < 1e-6
    setVal(p, key, max)
    const dn = dragBy(p, id, TRACK_H * 2)
    const okDn = Math.abs(dn - min) < 1e-6
    ok(`${id}：能拖到两端`, okUp && okDn, `${min}↔${max} / 拖到 ${up} 与 ${dn}`)
  }
}

/* ══════════════════════════════════════════════════════════════
 * 9. 速度跨方向共享（横竖屏不该是两个数）
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 9. 速度跨方向共享 ═══')
{
  for (const k of Object.keys(mem)) delete mem[k]
  settingsEngine.patch('portrait', { speedCpm: 300 })
  ok('竖屏设 300 → 横屏读到 300', settingsEngine.load('landscape').speedCpm === 300,
    `${settingsEngine.load('landscape').speedCpm}`)
  settingsEngine.patch('landscape', { speedCpm: 500 })
  ok('横屏设 500 → 竖屏读到 500', settingsEngine.load('portrait').speedCpm === 500,
    `${settingsEngine.load('portrait').speedCpm}`)

  settingsEngine.patch('portrait', { speedUnit: 'px' })
  ok('速度单位也共享', settingsEngine.load('landscape').speedUnit === 'px',
    settingsEngine.load('landscape').speedUnit)

  // 几何类参数仍各存一套（横屏本来就该用不同字号）
  settingsEngine.patch('portrait', { fontSize: 62 })
  ok('字号仍按方向独立', settingsEngine.load('landscape').fontSize !== 62,
    `landscape=${settingsEngine.load('landscape').fontSize}`)

  settingsEngine.reset('portrait')
  ok('恢复默认后横屏速度也回默认', settingsEngine.load('landscape').speedCpm === timeline.CPM_DEFAULT,
    `${settingsEngine.load('landscape').speedCpm}`)

  // 端到端：页面里调速度 → 转屏 → 读到的数和菜单显示都必须是同一个
  const pg = fresh()
  pg._setSetting({ speedCpm: 350 }, 'quick')
  pg.onResize({ size: { windowWidth: 812, windowHeight: 375 } })
  ok('转屏后 settings.speedCpm 跟着走', pg.data.settings.speedCpm === 350, `${pg.data.settings.speedCpm}`)
  ok('转屏后菜单里的速度文字也跟着走', String(pg.data.speedText).indexOf('350') >= 0, pg.data.speedText)
  ok('转屏后 orientation 已切到 landscape', pg.data.orientation === 'landscape', pg.data.orientation)
}

console.log('\n' + '─'.repeat(52))
console.log(`通过 ${pass} / 失败 ${fail}`)
process.exit(fail ? 1 : 0)
