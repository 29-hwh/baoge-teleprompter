/**
 * 下拉回弹配色（2026-11-26）
 * ============================================================================
 * 这类问题的特点：**所有逻辑测试都过，只有手指真的往下拉才看得见**。
 *
 *   · 全局 window.backgroundColor 只能写一份静态值，而我们有日夜两套主题；
 *     设黑 → 浅色首页下拉露黑底；设浅色 → 深色页面上拉露白边。
 *   · 提词页永远是黑底，回弹区必须是黑，不能跟着 uiTheme 走。
 *   · 预览页是白纸，回弹区必须是浅色。
 *
 * 所以配色只能动态设（wx.setBackgroundColor），且每个页面都要在 onShow 里
 * 重新声明一次 —— 因为它是全局状态，A 页改完不回设，B 页就继承错的值。
 */
'use strict'
const fs = require('fs')
const path = require('path')

const ROOT = __dirname
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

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

console.log('\n═══ 1. 静态默认值（首帧兜底）═══')
{
  const appJson = JSON.parse(read('miniprogram/app.json'))
  const w = appJson.window || {}
  // 默认主题是 light，所以静态值必须是浅色，否则冷启动第一帧就是黑边
  ok('window.backgroundColor 是浅色基准', w.backgroundColor === '#F2F2F7', w.backgroundColor)
  ok('window.navigationBarBackgroundColor 是浅色基准', w.navigationBarBackgroundColor === '#F2F2F7', w.navigationBarBackgroundColor)
  ok('window.navigationBarTextStyle 是黑字（浅底）', w.navigationBarTextStyle === 'black', w.navigationBarTextStyle)
  ok('window.backgroundTextStyle 是 dark（浅底上的深色 loading 点）', w.backgroundTextStyle === 'dark', w.backgroundTextStyle)

  const idxJson = JSON.parse(read('miniprogram/pages/index/index.json'))
  ok('首页 json 没有旧版米色残留（#F2EDE2）', idxJson.navigationBarBackgroundColor !== '#F2EDE2', idxJson.navigationBarBackgroundColor)
}

console.log('\n═══ 2. app.applyWindowBg 的行为 ═══')
{
  let captured = null
  let textStyle = null
  global.wx = {
    setBackgroundColor: (o) => {
      captured = o
    },
    setBackgroundTextStyle: (o) => {
      textStyle = o
    }
  }
  let appDef = null
  global.App = (d) => {
    appDef = d
  }
  global.getApp = () => appDef
  // 清缓存，保证读到的是当前磁盘内容
  delete require.cache[require.resolve('./miniprogram/app.js')]
  require('./miniprogram/app.js')

  ok('App 定义了 applyWindowBg', !!appDef && typeof appDef.applyWindowBg === 'function')
  appDef.globalData = { theme: 'light', prefs: null }
  appDef.applyWindowBg('light')
  ok('浅色 → 三个方向都是 #F2F2F7', captured && captured.backgroundColor === '#F2F2F7' && captured.backgroundColorTop === '#F2F2F7' && captured.backgroundColorBottom === '#F2F2F7', JSON.stringify(captured))
  ok('浅色 → loading 点是 dark', textStyle && textStyle.textStyle === 'dark', JSON.stringify(textStyle))

  captured = null
  appDef.applyWindowBg('dark')
  ok('深色 → 三个方向都是 #000000', captured && captured.backgroundColor === '#000000' && captured.backgroundColorTop === '#000000' && captured.backgroundColorBottom === '#000000', JSON.stringify(captured))
  ok('深色 → loading 点是 light', textStyle && textStyle.textStyle === 'light', JSON.stringify(textStyle))

  // 老基础库没有这两个 API 时不能崩
  delete global.wx
  global.wx = {}
  let threw = false
  try {
    appDef.applyWindowBg('dark')
  } catch (e) {
    threw = true
  }
  ok('基础库不支持时不抛错（静默退回静态值）', !threw)
}

console.log('\n═══ 3. 每个页面都要重新声明 ═══')
{
  const pages = [
    ['index', 'miniprogram/pages/index/index.js'],
    ['edit', 'miniprogram/pages/edit/edit.js'],
    ['settings', 'miniprogram/pages/settings/settings.js'],
    ['teleprompter', 'miniprogram/pages/teleprompter/teleprompter.js'],
    ['preview', 'miniprogram/pages/preview/preview.js'],
    ['remote', 'miniprogram/pages/remote/remote.js']
  ]
  pages.forEach(([name, file]) => {
    const src = read(file)
    ok(`${name} 页会同步回弹配色`, /applyWindowBg\s*\(/.test(src))
  })

  // 提词页固定黑（它永远是黑底，跟主题无关）
  const tp = read('miniprogram/pages/teleprompter/teleprompter.js')
  ok('提词页固定 dark（不跟 uiTheme 走）', /applyWindowBg\('dark'\)/.test(tp))

  // 预览页固定浅（白纸）
  const pv = read('miniprogram/pages/preview/preview.js')
  ok('预览页固定 light（文档是白纸）', /applyWindowBg\('light'\)/.test(pv))

  // 首页/编辑页/遥控页跟随主题
  const idx = read('miniprogram/pages/index/index.js')
  ok('首页跟随当前主题', /applyWindowBg\(theme\)/.test(idx))
  const ed = read('miniprogram/pages/edit/edit.js')
  ok('编辑页跟随当前主题', /applyWindowBg\(theme\)/.test(ed))
  const rm = read('miniprogram/pages/remote/remote.js')
  ok('遥控页跟随当前主题', /applyWindowBg\(dark \? 'dark' : 'light'\)/.test(rm))

  // 历史坑：app 变量写在 try 里，外面引用直接 ReferenceError
  const badScope = /try\s*\{[^}]*?const app = getApp\(\)[^}]*?\}[\s\S]{0,200}?if \(app &&/.test(rm)
  ok('遥控页 app 变量不困在 try 里（否则直接报错）', !badScope)
}

console.log('\n═══ 4. 不存在「100vh + 系统导航栏」的裁切 ═══')
{
  // 预览页是系统导航栏页面，100vh 会比可视区多出一个导航栏高度，
  // 滚动区底部永远看不到最后几行。
  const pvWxss = read('miniprogram/pages/preview/preview.wxss')
  ok('预览页根容器不用 100vh', !/\.prev\s*\{[^}]*height:\s*100vh/.test(pvWxss))
  ok('预览页 page 高度撑满（height:100% 才有参照）', /page\s*\{[^}]*height:\s*100%/.test(pvWxss))

  // custom 导航栏页面用 100vh 是对的（页面从 y=0 开始画），只允许 min-height
  const idxWxss = read('miniprogram/pages/index/index.wxss')
  ok('首页（custom 导航）用 min-height: 100vh', /min-height:\s*100vh/.test(idxWxss))
}

console.log('\n────────────────────────────')
console.log(`${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
