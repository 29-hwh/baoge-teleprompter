/**
 * 低端机分档与降级契约（2026-11-26）
 * ============================================================================
 * 这一套守的不是「有没有做优化」，而是**降级有没有降错地方**。
 * 低端机适配最容易出的三类事故：
 *
 *   1) 误判：把正常机当低端机 → 所有人一起掉画质/掉帧率，优化变成了降级；
 *      尤其是 devtools（benchmark -1、memory 0）被误判时，开发期根本看不出问题。
 *   2) 降错维度：为了「省」去砍功能（角色高亮、台词完整性），
 *      而真正该砍的是装饰（大模糊投影）与逐帧唤醒次数。
 *   3) 档位写死不接线：加了 device.js 但页面还在用旧常量 —— 等于没做。
 *
 * 运行：node device_tier.test.js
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
    console.log('  ✗ ' + name + (extra !== undefined ? '  ← ' + extra : ''))
  }
}

const ROOT = __dirname
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

/* ══════════════════════════════════════════════════════════════
 * 1. 判档：拿不到信息一律当正常机
 * ════════════════════════════════════════════════════════════ */
const device = require('./miniprogram/engine/device.js')

function withWx(stub, fn) {
  const had = Object.prototype.hasOwnProperty.call(global, 'wx')
  const old = global.wx
  if (stub) global.wx = stub
  else delete global.wx
  device.reset()
  try {
    return fn()
  } finally {
    if (had) global.wx = old
    else delete global.wx
    device.reset()
  }
}

console.log('\n═══ 1. 判档：宁可少降，不可误降 ═══')
{
  const r = withWx(null, () => ({ low: device.isLow(), frame: device.frameMs(), chunk: device.listChunk() }))
  ok('没有 wx 环境（Node 单测）→ 正常机', r.low === false && r.frame === 16 && r.chunk === 40, JSON.stringify(r))

  const devtools = withWx(
    { getDeviceInfo: () => ({ benchmarkLevel: -1, memorySize: 0, platform: 'devtools' }) },
    () => ({ low: device.isLow(), frame: device.frameMs() })
  )
  ok('开发者工具（benchmark -1 / memory 0）→ 正常机', devtools.low === false && devtools.frame === 16, JSON.stringify(devtools))

  const lowAndroid = withWx(
    { getDeviceInfo: () => ({ benchmarkLevel: 5, memorySize: 3072, platform: 'android' }) },
    () => ({ low: device.isLow(), frame: device.frameMs(), chunk: device.listChunk(), push: device.remotePushMs(), input: device.liveInputMax(), edit: device.editRecalcMs() })
  )
  ok('安卓 benchmark=5 → 低端机', lowAndroid.low === true, JSON.stringify(lowAndroid))
  ok('低端机帧间隔 33ms（≈30fps）', lowAndroid.frame === 33, lowAndroid.frame)
  ok('低端机首屏 24 条', lowAndroid.chunk === 24, lowAndroid.chunk)
  ok('低端机遥控推送放宽到 320ms', lowAndroid.push === 320, lowAndroid.push)
  ok('低端机逐键同步上限 2048 字', lowAndroid.input === 2048, lowAndroid.input)
  ok('低端机角色重排防抖放宽到 700ms', lowAndroid.edit === 700, lowAndroid.edit)

  const highAndroid = withWx(
    { getDeviceInfo: () => ({ benchmarkLevel: 60, memorySize: 8192, platform: 'android' }) },
    () => ({ low: device.isLow(), frame: device.frameMs(), chunk: device.listChunk(), push: device.remotePushMs(), input: device.liveInputMax(), edit: device.editRecalcMs() })
  )
  ok('安卓 benchmark=60 → 正常机', highAndroid.low === false, JSON.stringify(highAndroid))
  ok('正常机帧间隔 16ms（60fps）', highAndroid.frame === 16, highAndroid.frame)
  ok('正常机首屏 40 条', highAndroid.chunk === 40, highAndroid.chunk)
  ok('正常机遥控推送 200ms', highAndroid.push === 200, highAndroid.push)
  ok('正常机逐键同步上限 4096 字', highAndroid.input === 4096, highAndroid.input)
  ok('正常机角色重排防抖仍是 400ms', highAndroid.edit === 400, highAndroid.edit)

  const oldIos = withWx(
    { getDeviceInfo: () => ({ benchmarkLevel: -1, memorySize: 2048, platform: 'ios' }) },
    () => device.isLow()
  )
  ok('iOS 无 benchmark，2GB 内存（老机型）→ 低端机', oldIos === true, oldIos)

  const newIos = withWx(
    { getDeviceInfo: () => ({ benchmarkLevel: -1, memorySize: 6144, platform: 'ios' }) },
    () => device.isLow()
  )
  ok('iOS 6GB 内存 → 正常机', newIos === false, newIos)

  // 老基础库：getDeviceInfo 拿不到 benchmarkLevel，必须回落 getSystemInfoSync
  const fallback = withWx(
    {
      getDeviceInfo: () => ({ memorySize: 3072 }),
      getSystemInfoSync: () => ({ benchmarkLevel: 4, memorySize: 3072 })
    },
    () => device.isLow()
  )
  ok('getDeviceInfo 缺 benchmarkLevel 时回落 getSystemInfoSync', fallback === true, fallback)
}

console.log('\n═══ 2. 判档只读一次设备信息（滚帧里反复读＝自己制造卡顿） ═══')
{
  let calls = 0
  withWx(
    {
      getDeviceInfo: () => {
        calls++
        return { benchmarkLevel: 50, memorySize: 8192 }
      }
    },
    () => {
      device.isLow()
      device.frameMs()
      device.listChunk()
      device.remotePushMs()
      device.liveInputMax()
      device.editRecalcMs()
    }
  )
  ok('6 次调用只读了 1 次设备信息', calls === 1, 'calls=' + calls)
}

/* ══════════════════════════════════════════════════════════════
 * 3. 字数统计口径：countChars 必须与 quickStats.chars 完全一致
 *    （首页卡片的字数换了快实现，口径一变就会「同一条稿两处数字不一样」）
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 3. 轻量字数统计与 quickStats 同口径 ═══')
{
  const parser = require('./miniprogram/engine/parser.js')
  const cases = [
    '林晚：你真的要走了吗？',
    '第一行\r\n第二行\t第三行',
    '全角空格\u3000也算空白',
    '不换行空格\u00a0也要算',
    '\ufeffBOM 开头',
    '零宽空格\u200b不是 \u005cs，要计入',
    '  前后都是空白  ',
    '',
    '😀 表情也算一个字'
  ]
  let allSame = true
  let detail = ''
  cases.forEach((s) => {
    const a = parser.countChars(s)
    const b = parser.quickStats(s).chars
    if (a !== b) {
      allSame = false
      detail += JSON.stringify(s) + ' countChars=' + a + ' quickStats=' + b + '; '
    }
  })
  ok('9 组边界文本两处字数完全一致', allSame, detail)

  ok('空串 / undefined → 0', parser.countChars('') === 0 && parser.countChars(undefined) === 0)
  ok('\u200b 零宽空格计入字数（与 /\\s/ 一致）', parser.countChars('a\u200bb') === 3, parser.countChars('a\u200bb'))
  ok('\u3000 全角空格不计入', parser.countChars('a\u3000b') === 2, parser.countChars('a\u3000b'))

  // 长稿：与 quickStats 同值（真实台本里最常见的形态）
  const long = '【婆婆】（冲着门口喊）你给我回来！这日子没法过了。\n'.repeat(300)
  ok('300 行长稿与 quickStats 同值', parser.countChars(long) === parser.quickStats(long).chars, parser.countChars(long) + ' vs ' + parser.quickStats(long).chars)
}

/* ══════════════════════════════════════════════════════════════
 * 4. 接线：档位必须真的被三处消费点用上
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 4. 接线：加了档位就必须用起来 ═══')
{
  const scrollSrc = read('miniprogram/engine/scroll.js')
  ok('引擎按 this.frameMs 调度定时器', /setInterval\(this\._tick, this\.frameMs/.test(scrollSrc))
  ok('首帧异常时用 this.frameMs 兜底', /dt = this\.frameMs/.test(scrollSrc))

  const tpSrc = read('miniprogram/pages/teleprompter/teleprompter.js')
  ok('提词页把 device.frameMs() 传给引擎', /new ScrollEngine\(\{[\s\S]{0,400}frameMs:\s*device\.frameMs\(\)/.test(tpSrc))
  ok('遥控推送间隔走 device.remotePushMs()', /_pushRemoteState\(force\)[\s\S]{0,400}< device\.remotePushMs\(\)/.test(tpSrc))
  ok('提词页 require 了 device', /require\('\.\.\/\.\.\/engine\/device\.js'\)/.test(tpSrc))

  const idxSrc = read('miniprogram/pages/index/index.js')
  ok('首页首屏条数走 device.listChunk()', /renderLimit:\s*device\.listChunk\(\)/.test(idxSrc))
  ok('首页触底追加也走 device.listChunk()', /const step = device\.listChunk\(\)/.test(idxSrc))
  ok('首页有低端机标记', /low:\s*device\.isLow\(\)/.test(idxSrc))

  const idxWxml = read('miniprogram/pages/index/index.wxml')
  ok('首页根节点带 idx--low', /\{\{\s*low \? 'idx--low' : ''\s*\}\}/.test(idxWxml))

  const idxWxss = read('miniprogram/pages/index/index.wxss')
  ok('低端机样式去掉了焦点卡投影', /\.idx--low \.idx-hero[\s\S]{0,120}box-shadow:\s*none/.test(idxWxss))
  ok('低端机样式去掉了光晕图层', /\.idx--low \.idx-hero::after\s*\{\s*display:\s*none/.test(idxWxss))

  const edSrc = read('miniprogram/pages/edit/edit.js')
  ok('编辑页长稿不再逐键 setData（有 _draft）', /this\._draft = value/.test(edSrc))
  ok('编辑页 setData 受 liveInputMax 约束', /value\.length <= device\.liveInputMax\(\)/.test(edSrc))
  ok('编辑页重排防抖走 device.editRecalcMs()', /device\.editRecalcMs\(\)/.test(edSrc))
  ok('编辑页不再无条件 setData content', !/this\.setData\(\{\s*content:\s*e\.detail\.value\s*\}\)/.test(edSrc))
}

/* ══════════════════════════════════════════════════════════════
 * 5. 首页列表：预览截断语义 + 重活只做一次
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 5. 首页列表：预览只截不扫全文、重活只做一次 ═══')
{
  // 干净进程里的最小 wx（与 index_layout.test.js 同款口径）
  const mem = {}
  global.wx = {
    getStorageSync: (k) => mem[k],
    setStorageSync: (k, v) => {
      mem[k] = v
    },
    showToast: () => {},
    showModal: () => {},
    navigateTo: () => {},
    stopPullDownRefresh: () => {},
    getWindowInfo: () => ({ statusBarHeight: 44, windowWidth: 375, windowHeight: 812 }),
    getSystemInfoSync: () => ({ statusBarHeight: 44, windowWidth: 375, windowHeight: 812 })
  }
  global.getApp = () => ({ globalData: { prefs: {} }, updatePrefs: (p) => p })

  // 重新 require 一份 device / index，确保吃到的就是上面这个 wx
  delete require.cache[require.resolve('./miniprogram/engine/device.js')]
  const device2 = require('./miniprogram/engine/device.js')
  device2.reset()

  const store = require('./miniprogram/engine/store.js')
  const parser = require('./miniprogram/engine/parser.js')

  let pageDef = null
  global.Page = (o) => {
    pageDef = o
  }
  delete require.cache[require.resolve('./miniprogram/pages/index/index.js')]
  require('./miniprogram/pages/index/index.js')

  function newPage() {
    const p = { data: JSON.parse(JSON.stringify(pageDef.data)) }
    Object.keys(pageDef).forEach((k) => {
      if (k !== 'data' && typeof pageDef[k] === 'function') p[k] = pageDef[k].bind(p)
    })
    p.setData = function (patch, cb) {
      Object.assign(this.data, patch)
      if (cb) cb()
    }
    return p
  }

  ok('首屏条数取自档位（正常机 40）', pageDef.data.renderLimit === 40, pageDef.data.renderLimit)
  ok('低端机标记已落到 data', pageDef.data.low === false, pageDef.data.low)

  // 造一篇「换行很多 + 很长」的稿子
  const head = '第1集 归来'
  const longBody = head + '\n\n' + '林晚：这句话很长很长。\n'.repeat(400)
  const s1 = store.create('长稿', longBody)
  store.save(s1)

  const p = newPage()
  p.loadList()

  const card = p.data.list.filter((i) => i.kind === 'script' && i.id === s1.id)[0]
  ok('卡片预览最多 40 字', card && card.preview.length <= 40, card && card.preview.length)
  ok('卡片预览把换行压成空格（不出现换行符）', card && !/[\r\n\t]/.test(card.preview), card && JSON.stringify(card.preview))
  ok('卡片字数与 quickStats 一致', card && card.chars === parser.quickStats(longBody).chars, card && card.chars)

  // 记忆化：第二次 loadList 不该再扫全文
  const origin = parser.countChars
  let calls = 0
  parser.countChars = function (t) {
    calls++
    return origin.call(parser, t)
  }
  p.loadList()
  ok('第二次 loadList 命中缓存，不再重数字数', calls === 0, 'calls=' + calls)

  // 改内容（updatedAt 变）必须失效重算
  const s2 = store.get(s1.id)
  s2.content = longBody + '\n林晚：补一句。'
  store.save(s2)
  p.loadList()
  ok('内容改过后重新统计（缓存失效）', calls >= 1, 'calls=' + calls)

  // 预览不因稿子变长而变慢：扫的字符数只和「显示出来的字数」有关
  // （用截断语义反向验证：预览内容始终等于正文前 40 个有效字符的压缩结果）
  const s3get = store.get(s1.id)
  const expected = s3get.content
    .replace(/\s+/g, ' ')
    .replace(/^\s+/, '')
    .slice(0, 40)
  const card3 = p.data.list.filter((i) => i.kind === 'script' && i.id === s1.id)[0]
  ok('预览语义 = 压缩空白后取前 40 字', card3 && card3.preview === expected, card3 && JSON.stringify(card3.preview))
  parser.countChars = origin
}

/* ══════════════════════════════════════════════════════════════
 * 6. 编辑页：长稿不逐键过桥，但一个字都不能丢
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 6. 编辑页：长稿不逐键 setData，内容一字不丢 ═══')
{
  const memStorage = {}
  global.wx = {
    getWindowInfo: () => ({ windowWidth: 375, windowHeight: 667, statusBarHeight: 20, pixelRatio: 2 }),
    getSystemInfoSync: () => ({ windowWidth: 375, windowHeight: 667, statusBarHeight: 20, pixelRatio: 2 }),
    getStorageSync: (k) => memStorage[k],
    setStorageSync: (k, v) => {
      memStorage[k] = v
    },
    navigateTo: () => {},
    navigateBack: () => {},
    pageScrollTo: () => {},
    createSelectorQuery: () => ({ in: () => ({ select: () => ({ boundingClientRect: () => ({}) }), exec: () => {} }) }),
    showModal: (o) => {
      if (o && typeof o.success === 'function') o.success({ confirm: true })
    },
    showToast: () => {},
    showLoading: () => {},
    hideLoading: () => {},
    showActionSheet: (o) => {
      if (o && o.success) o.success({ tapIndex: 0 })
    },
    requirePrivacyAuthorize: (o) => {
      if (o && o.success) o.success()
    }
  }

  const prefsEngine = require('./miniprogram/engine/prefs.js')
  global.getApp = () => ({
    globalData: { prefs: prefsEngine.load(), currentScript: null },
    updatePrefs(p) {
      this.globalData.prefs = prefsEngine.patch(p)
      return this.globalData.prefs
    }
  })

  let editDef = null
  global.Page = (d) => {
    editDef = d
  }
  delete require.cache[require.resolve('./miniprogram/pages/edit/edit.js')]
  require('./miniprogram/pages/edit/edit.js')

  const store = require('./miniprogram/engine/store.js')

  function makePage() {
    const p = { data: JSON.parse(JSON.stringify(editDef.data)) }
    Object.keys(editDef).forEach((k) => {
      if (k !== 'data' && typeof editDef[k] === 'function') p[k] = editDef[k].bind(p)
    })
    p.setData = function (patch, cb) {
      Object.assign(this.data, patch)
      if (cb) cb()
    }
    return p
  }

  // 长稿：超过 4096 字，走草稿路径
  const longText = '林晚：这是一句台词。\n'.repeat(600) // ≈ 6000 字
  ok('测试用的长稿确实超过阈值', longText.length > 4096, longText.length)

  const p = makePage()
  p.onLoad({})
  const before = p.data.content
  p.onInputContent({ detail: { value: longText } })
  ok('长稿输入后 data.content 仍是旧值（没有逐键过桥）', p.data.content === before, JSON.stringify(p.data.content))
  ok('但 _content() 拿到的是最新正文', p._content() === longText, p._content() && p._content().length)

  // 保存必须落的是「用户看到的」那份正文
  const saved = p._save()
  ok('保存成功', !!saved)
  ok('落盘正文与用户输入一字不差', !!saved && store.get(saved.id).content === longText, saved && saved.content.length)

  // 短稿：仍然同步进 data（历史逻辑零改动，且测试/调试时状态直观）
  const p2 = makePage()
  p2.onLoad({})
  p2.onInputContent({ detail: { value: '林晚：好久不见' } })
  ok('短稿照旧同步进 data.content', p2.data.content === '林晚：好久不见', p2.data.content)

  // 清空：草稿必须一起清，否则「清空后保存」会把旧稿写回去
  const p3 = makePage()
  p3.onLoad({})
  p3.onInputContent({ detail: { value: longText } })
  p3.onTapClear()
  ok('清空后 _content() 为空', p3._content() === '', p3._content() && p3._content().length)
  ok('清空后保存被拒绝（内容不能为空）', p3._save() === null)
}

console.log('\n────────────────────────────────────────────')
console.log('通过 ' + pass + ' / 失败 ' + fail)
if (fail) process.exit(1)
