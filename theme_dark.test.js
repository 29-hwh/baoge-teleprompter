/**
 * 深色模式契约测试（2026-11-23）
 * ============================================================================
 * 这一套守的不是「有没有做深色」，而是**深色有没有做歪**。
 * 深色模式最容易出的三个事故，这里各钉一条：
 *
 *   1) 白块刺眼：黑底上给纯白大卡（焦点卡、分段选中项），夜里等于手电筒；
 *   2) 字看不见：文字色写死在浅色值上，切成深色后深字压深底；
 *   3) 台词被误伤：把「界面明暗」和「看稿配色」混成一件事，
 *      一切夜间就把台词区刷黑 —— 那是提词器最不该犯的错。
 */
'use strict'
const fs = require('fs')
const path = require('path')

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

const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8')

/** 取出某段 CSS 里的某个变量值（用于断言「深色下这一块不是白的」） */
function varIn(block, name) {
  const m = new RegExp('--' + name + '\\s*:\\s*([^;]+);').exec(block)
  return m ? m[1].trim().toLowerCase() : null
}

console.log('\n═══ 1. 主题系统地基 ═══')
{
  const APP = read('miniprogram/app.js')
  const PREFS = read('miniprogram/engine/prefs.js')

  ok('app 暴露 getTheme / setTheme / toggleTheme', /getTheme\s*\(/.test(APP) && /setTheme\s*\(/.test(APP) && /toggleTheme\s*\(/.test(APP))
  ok('主题存在 prefs.uiTheme（和看稿配色分开）', /uiTheme/.test(PREFS) && /colorScheme/.test(PREFS))
  ok('uiTheme 默认 light', /uiTheme:\s*'light'/.test(PREFS))
  ok('主题写入走 prefs.patch（统一落盘）', /prefs\.patch\(\{\s*uiTheme/.test(APP))
}

console.log('\n═══ 2. 首页深色：不能有刺眼白块 ═══')
{
  const WXSS = read('miniprogram/pages/index/index.wxss')
  const darkBlock = (/\.idx--dark\s*\{([\s\S]*?)\n\}/.exec(WXSS) || [, ''])[1]

  ok('.idx--dark 变量块存在', darkBlock.length > 50)
  ok('深色画布是纯黑（OLED 省电）', varIn(darkBlock, 'paper') === '#000000', varIn(darkBlock, 'paper'))

  const heroBg = varIn(darkBlock, 'hero-bg')
  ok(
    '焦点卡深色下不再是纯白（深靛蓝，夜间不刺眼）',
    !!heroBg && heroBg !== '#ffffff' && heroBg !== '#fff',
    'hero-bg=' + heroBg
  )
  // 亮度粗判：取 #RRGGBB 的加权亮度，应明显偏暗
  if (heroBg && /^#[0-9a-f]{6}$/.test(heroBg)) {
    const r = parseInt(heroBg.slice(1, 3), 16)
    const g = parseInt(heroBg.slice(3, 5), 16)
    const b = parseInt(heroBg.slice(5, 7), 16)
    const lum = 0.299 * r + 0.587 * g + 0.114 * b
    ok('焦点卡亮度 < 60（0-255）', lum < 60, 'lum=' + lum.toFixed(1))
  } else {
    ok('焦点卡亮度可计算', false, heroBg)
  }

  ok('深色焦点卡仍与卡片不同色（保住焦点关系）', heroBg !== '#1c1c1e', heroBg)
  ok('深色焦点卡有淡蓝内描边（黑底上不至于沉掉）', /\.idx--dark \.idx-hero\s*\{[\s\S]{0,200}inset 0 0 0 1rpx/.test(WXSS))
  ok(
    '深色分段控件选中项不是白药丸',
    /\.idx--dark \.idx-tab\.on\s*\{[\s\S]{0,120}background:\s*#48484A/i.test(WXSS)
  )
}

console.log('\n═══ 3. 提词页深色：只换壳，不碰台词 ═══')
{
  const WXML = read('miniprogram/pages/teleprompter/teleprompter.wxml')
  const WXSS = read('miniprogram/pages/teleprompter/teleprompter.wxss')
  const JS = read('miniprogram/pages/teleprompter/teleprompter.js')

  ok('抽屉绑定了 uiDark 主题类', /uiDark \? 'tp-sheet--dark'/.test(WXML))
  ok('onShow 会同步主题（从首页切完进来能跟上）', /onShow\(\)\s*\{[\s\S]{0,120}_syncUiTheme/.test(JS))
  ok('抽屉深色底色是深灰而非浅灰', /\.tp-sheet--dark\s*\{[^}]*background:\s*#1C1C1E/i.test(WXSS))
  ok('格子深色下换分组灰（原 #ddd 会亮得刺眼）', /\.tp-sheet--dark \.tp-cell\s*\{[^}]*background:\s*#2C2C2E/i.test(WXSS))
  ok('深色下数值用亮红（#c62828 在深底上看不见）', /\.tp-sheet--dark \.tp-cell-val\s*\{[^}]*#FF6B6B/i.test(WXSS))
  ok('深色下滑块轨道提亮（黑轨道在黑底上等于消失）', /\.tp-sheet--dark \.tp-vtrack[\s\S]{0,160}rgba\(255, 255, 255/.test(WXSS))

  // 最关键一条：深色样式绝不能落到台词区
  const darkRules = WXSS.split('.tp-sheet--dark')
    .slice(1)
    .map((seg) => seg.split('}')[0])
    .join('\n')
  ok(
    '深色样式没有波及台词区（.tp-line / .tp-body / .tp-lines）',
    !/\.tp-line|\.tp-body|\.tp-lines/.test(darkRules)
  )
  ok('台词配色仍由 colorScheme 决定（isDark 独立于 uiDark）', /isDark/.test(JS) && /uiDark/.test(JS))
}

console.log('\n────────────────────────────')
console.log(pass + ' 通过 / ' + fail + ' 失败')
process.exit(fail ? 1 : 0)
