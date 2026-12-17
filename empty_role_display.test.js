/**
 * 空台词行显示层回归（2026-12-18）
 * ============================================================================
 * 稿件里偶发只有「老公（画外）：」没有正文的空台词行（真实稿 30 条里 1 处）。
 * 规则：
 *   - 拆分/落盘/解析全链路保留原文与行高，零丢字；
 *   - 提词显示层仅给该行打 emptyRole 标记（WXML 加 tp-line--empty-role，灰字弱化）；
 *   - 普通台词、续行、遮挡模式产生的空 body 都不误标。
 * 运行：node empty_role_display.test.js
 */
'use strict'

const timers = []
let seq = 1
let T = 1780000000000
global.setTimeout = (fn, ms) => { const id = seq++; timers.push({ id, fireAt: T + (ms || 0), fn, interval: 0 }); return id }
global.clearTimeout = (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1) }
global.setInterval = (fn, ms) => { const id = seq++; timers.push({ id, fireAt: T + (ms || 0), fn, interval: ms || 1 }); return id }
global.clearInterval = (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1) }
global.requestAnimationFrame = (cb) => { const id = seq++; timers.push({ id, fireAt: T + 16, fn: cb, interval: 0 }); return id }
global.cancelAnimationFrame = () => {}
global.Date.now = () => T

const mem = {}
const WIN = { windowWidth: 375, windowHeight: 812, statusBarHeight: 44, pixelRatio: 3 }
global.wx = {
  getWindowInfo: () => Object.assign({}, WIN),
  getSystemInfoSync: () => Object.assign({}, WIN),
  getStorageSync: (k) => mem[k],
  setStorageSync: (k, v) => { mem[k] = v },
  setKeepScreenOn() {}, setScreenBrightness() {}, setPageOrientation() {},
  navigateTo() {}, navigateBack() {}, showModal() {}, showToast() {},
  requirePrivacyAuthorize: (o) => { if (o && o.success) o.success() },
  getSetting: (o) => { if (o && o.success) o.success({ authSetting: {} }) },
  getRecorderManager: () => ({ start() {}, stop() {}, onStart() {}, onStop() {}, onError() {}, onFrameRecorded() {} }),
  createSelectorQuery: () => {
    const q = {
      in() { return q },
      select() { return q },
      boundingClientRect() { return q },
      exec(cb) { if (cb) cb([]) }
    }
    return q
  }
}

const prefsEngine = require('./miniprogram/engine/prefs.js')
const appMock = {
  globalData: { prefs: prefsEngine.load(), currentScript: null },
  updatePrefs(p) { this.globalData.prefs = prefsEngine.patch(p) }
}
global.getApp = () => appMock
let pageDef = null
global.Page = (d) => { pageDef = d }
const store = require('./miniprogram/engine/store.js')
require('./miniprogram/pages/teleprompter/teleprompter.js')

function makePage() {
  const inst = Object.create(pageDef)
  inst.data = JSON.parse(JSON.stringify(pageDef.data))
  inst.setData = function (p) { if (p && typeof p === 'object') Object.assign(this.data, p) }
  return inst
}

let pass = 0
let fail = 0
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name) } else { fail++; console.log('  ✗ ' + name + (detail ? ' → ' + detail : '')) }
}

function loadText(title, text) {
  for (const k of Object.keys(mem)) delete mem[k]
  mem['baoge_guide_tp'] = 1
  T += 1000
  const s = store.create(title, text)
  store.save(s)
  const p = makePage()
  p.onLoad({ id: s.id })
  p.onReady()
  return p
}

console.log('═══ 1. 真实 30 条稿（落盘后的单集）：唯一空台词行被标记 ═══')
{
  const util = require('./miniprogram/utils/util.js')
  const text = require('fs').readFileSync(require('path').join(__dirname, 'tests/fixtures/ad30_plain.txt'), 'utf8')
  const parts = util.smartSplitScripts(text)
  ok('真实稿拆出 30 篇', parts.length === 30, String(parts.length))
  const hit = parts.filter((x) => x.content.split('\n').some((l) => l.trim() === '老公（画外）：'))
  ok('整个 30 条里恰好一篇含空台词行', hit.length === 1, String(hit.length))
  // 注意：提词台单篇超过 BLOB_LINES 会降级成 1 个纯文本块，用真实拆出的单篇（约 12 行）加载
  const p = loadText(hit[0].title, hit[0].content)
  const lines = p.data.lines || []
  const empties = lines.filter((l) => l.emptyRole)
  ok('整篇只有 1 个空台词行被标记', empties.length === 1, String(empties.length))
  ok('该行就是「老公（画外）：」且没有改写原文', empties.length === 1 && empties[0].rolePrefix === '老公（画外）：' && empties[0].body === '', JSON.stringify(empties[0]))
  ok('普通台词行不会被误标', lines.filter((l) => l.body).every((l) => !l.emptyRole))
  ok('空台词行仍占一行（没有从数据里删掉）', lines.some((l) => l.rolePrefix === '老公（画外）：' && l.body === ''))
}

console.log('\n═══ 2. 边界：普通台词 / 空行 / 长句续行 不误标 ═══')
{
  const text = [
    '第一场 家里',
    '',
    '老公（画外）：',
    '老公（画外）：它还带自动连播功能，一集播完自己接下一集，中间不用人操心。',
    '老婆：好'
  ].join('\n')
  const p = loadText('边界稿', text)
  const lines = p.data.lines || []
  ok('空台词行 1 个被标记', lines.filter((l) => l.emptyRole).length === 1, JSON.stringify(lines.map((l) => [l.rolePrefix, l.body, l.emptyRole])))
  ok('长台词折出的续行不误标', lines.filter((l) => l.emptyRole).every((l) => l.body === ''))
  ok('空行呼吸点（spacer）不误标', lines.filter((l) => !l.rolePrefix && !l.body).every((l) => !l.emptyRole))
  ok('普通台词不误标', lines.filter((l) => l.body && l.rolePrefix).every((l) => !l.emptyRole))
}

console.log('\n═══ 3. 模板与样式已接上 tp-line--empty-role ═══')
{
  const fs = require('fs')
  const wxml = fs.readFileSync(require('path').join(__dirname, 'miniprogram/pages/teleprompter/teleprompter.wxml'), 'utf8')
  const wxss = fs.readFileSync(require('path').join(__dirname, 'miniprogram/pages/teleprompter/teleprompter.wxss'), 'utf8')
  ok('WXML 按 line.emptyRole 加类名', /tp-line--empty-role/.test(wxml) && /line\.emptyRole\s*\?/.test(wxml))
  ok('WXSS 有弱化样式（opacity < 1）', /\.tp-line--empty-role\s*\{[^}]*opacity\s*:\s*0?\.\d+/.test(wxss))
}

console.log('\n────────────────────────────')
console.log(`结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
