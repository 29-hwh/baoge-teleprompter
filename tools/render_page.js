/**
 * 真模板预览：把 miniprogram 里的 .wxml + .wxss 直接渲染成 HTML 再截图。
 * ============================================================================
 * 为什么要重做（2026-10-28）：
 *   旧预览脚本是手写 HTML 片段，模板写错了它照样渲染得漂漂亮亮。
 *   结果提词页 `<view wx:for="{{lines}}">` 漏了 wx:for-item="line"、
 *   整页一个字都没有，而「截图复核」却显示一切正常。
 *
 * 本工具的铁律：不再重写任何结构，只做 WXML → HTML 的机械翻译，
 *   页面长什么样由真实模板决定，写错了就渲染不出来，立刻暴露。
 *
 * 用法：
 *   node tools/render_page.js teleprompter            # 提词页（静止态）
 *   node tools/render_page.js teleprompter --menu     # 打开设置菜单
 *   node tools/render_page.js teleprompter --playing  # 播放中
 *   node tools/render_page.js index                   # 首页（有台本）
 *   node tools/render_page.js index --empty           # 首页空态
 * 输出：/tmp/page_<name>.html（再用 tools/guide_fit/shot_page.js 截图）
 */
'use strict'
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const MP = path.join(ROOT, 'miniprogram')
const ARGS = process.argv.slice(2)
const PAGE = ARGS[0] || 'teleprompter'
const has = (f) => ARGS.includes(f)

/* ==========================================================================
 * 一、WXML 解析
 * ======================================================================== */

function parseAttrs(s) {
  const out = {}
  const re = /([A-Za-z_:][\w:.-]*)(?:\s*=\s*"([^"]*)")?/g
  let m
  while ((m = re.exec(s))) {
    if (!m[1]) continue
    out[m[1]] = m[2] === undefined ? true : m[2]
  }
  return out
}

function parse(src) {
  const root = { type: 'root', name: '#root', attrs: {}, children: [] }
  const stack = [root]
  const re =
    /<!--[\s\S]*?-->|<\/([A-Za-z][\w-]*)\s*>|<([A-Za-z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g
  let last = 0
  let m
  const pushText = (t) => {
    if (t) stack[stack.length - 1].children.push({ type: 'text', text: t })
  }
  while ((m = re.exec(src))) {
    if (m.index > last) pushText(src.slice(last, m.index))
    last = re.lastIndex
    if (m[0].startsWith('<!--')) continue
    if (m[1]) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].name === m[1]) {
          stack.length = i
          break
        }
      }
    } else {
      const el = {
        type: 'el',
        name: m[2],
        attrs: parseAttrs(m[3]),
        children: []
      }
      stack[stack.length - 1].children.push(el)
      if (!m[4] && !/^(input|image|img|br|hr|icon)$/.test(m[2])) stack.push(el)
    }
  }
  if (last < src.length) pushText(src.slice(last))
  return root
}

/* ==========================================================================
 * 二、表达式求值
 * ======================================================================== */

const exprCache = new Map()
function evalExpr(expr, scope) {
  let fn = exprCache.get(expr)
  if (!fn) {
    try {
      // eslint-disable-next-line no-new-func
      fn = new Function('$s', 'with($s){ return (' + expr + ') }')
    } catch (e) {
      fn = () => undefined
    }
    exprCache.set(expr, fn)
  }
  try {
    return fn(scope)
  } catch (e) {
    return undefined
  }
}

/** 把含 {{}} 的字符串求值；整串就是一个表达式时保留原始类型 */
function interp(str, scope) {
  if (typeof str !== 'string') return str
  const only = str.match(/^\s*\{\{([\s\S]*)\}\}\s*$/)
  if (only && str.indexOf('{{') === only.index) {
    const v = evalExpr(only[1], scope)
    return v === undefined || v === null ? '' : v
  }
  return str.replace(/\{\{([\s\S]*?)\}\}/g, (_, e) => {
    const v = evalExpr(e, scope)
    return v === undefined || v === null ? '' : String(v)
  })
}

/* ==========================================================================
 * 三、渲染
 * ======================================================================== */

const TAG_MAP = {
  view: 'div',
  text: 'span',
  'scroll-view': 'div',
  block: null, // 只做作用域/条件，不产出标签
  image: 'img',
  'rich-text': 'div',
  navigator: 'a',
  switch: 'div',
  slider: 'div',
  picker: 'div'
}

const DROP_ATTR = /^(wx:|bind|catch|capture-|mut-bind|data-|hover-|scroll-|enhanced$|show-scrollbar|enable-|throttle|refresher|using-stats|scroll-y$|scroll-x$)/

const esc = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function isWhitespaceText(n) {
  return n.type === 'text' && !n.text.trim()
}

function renderChildren(nodes, scope) {
  let html = ''
  let chain = null // { matched: boolean } 用于 wx:if / elif / else
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    if (isWhitespaceText(n)) {
      html += renderChildren([], scope) // 空白不打断条件链
      continue
    }
    if (n.type === 'text') {
      chain = null
      html += esc(interp(n.text, scope)).replace(/&lt;br\s*\/?&gt;/g, '<br>')
      continue
    }
    const a = n.attrs

    // ── wx:for 优先于 wx:if（与官方一致：先循环，再逐项判断） ──
    if (a['wx:for'] !== undefined) {
      const listExpr = String(a['wx:for']).replace(/^\{\{|\}\}$/g, '')
      const list = evalExpr(listExpr, scope) || []
      const itemName = a['wx:for-item'] || 'item'
      const idxName = a['wx:for-index'] || 'index'
      const arr = Array.isArray(list) ? list : []
      const rest = Object.assign({}, n)
      delete rest.attrs['wx:for']
      for (let k = 0; k < arr.length; k++) {
        const child = Object.create(scope)
        child[itemName] = arr[k]
        child[idxName] = k
        html += renderChildren([rest], child)
      }
      chain = null
      continue
    }

    // ── 条件链 ──
    const hasIf = a['wx:if'] !== undefined
    const hasElif = a['wx:elif'] !== undefined
    const hasElse = a['wx:else'] !== undefined
    if (hasIf) {
      const v = !!interp(a['wx:if'], scope)
      chain = { matched: v }
      if (!v) continue
    } else if (hasElif) {
      if (!chain) continue
      if (chain.matched) continue
      const v = !!interp(a['wx:elif'], scope)
      if (v) chain.matched = true
      else continue
    } else if (hasElse) {
      if (!chain) continue
      if (chain.matched) continue
      chain.matched = true
    } else {
      chain = null
    }

    html += renderEl(n, scope)
  }
  return html
}

function renderEl(el, scope) {
  const tag = TAG_MAP[el.name] === undefined ? el.name : TAG_MAP[el.name]
  let textareaValue = ''
  const inner = () => renderChildren(el.children, scope)
  if (tag === null) return inner() // <block>

  const attrs = []
  let extraStyle = ''
  for (const k of Object.keys(el.attrs)) {
    if (k === 'wx:if' || k === 'wx:elif' || k === 'wx:else' || k === 'wx:for' || k === 'wx:key') continue
    if (k === 'wx:for-item' || k === 'wx:for-index') continue
    if (k === 'scroll-y') {
      extraStyle += 'overflow-y:auto;'
      continue
    }
    if (k === 'scroll-x') {
      extraStyle += 'overflow-x:auto;'
      continue
    }
    if (DROP_ATTR.test(k)) continue
    let v = el.attrs[k]
    if (typeof v === 'string') v = interp(v, scope)
    if (v === '' || v === false) continue
    if (k === 'class') attrs.push(`class="${esc(v)}"`)
    else if (k === 'style') attrs.push(`style="${esc(v + extraStyle)}"`)
    else if (k === 'src') attrs.push(`src="${esc(v)}"`)
    else if (k === 'value') {
      // input 要写成 value 属性，textarea 要当 inner text，
      // 否则编辑页截图里标题框/正文框永远是空的（内容被丢成 data-value）
      if (tag === 'input') attrs.push(`value="${esc(v)}"`)
      else if (el.name === 'textarea') textareaValue = String(v)
      continue
    } else if (k === 'placeholder') {
      // 透传成真属性：否则搜索框 / 标题框在预览里永远是空框，
      // 「有没有提示字、提示字会不会挡住输入」只能靠猜（2026-12-13）
      attrs.push(`placeholder="${esc(v)}"`)
    } else if (k === 'placeholder-class') {
      // 小程序的 placeholder-class 在浏览器里没有对应物，样式统一由下面的
      // ::placeholder 规则兜（颜色近似即可，布局/占位宽度与真机一致）
      continue
    } else attrs.push(`data-${k}="${esc(v)}"`)
  }
  if (extraStyle && !attrs.some((x) => x.startsWith('style='))) attrs.push(`style="${extraStyle}"`)

  if (/^(input|img|br|hr)$/.test(tag)) return `<${tag} ${attrs.join(' ')}>`
  if (tag === 'textarea') return `<textarea ${attrs.join(' ')}>${esc(textareaValue)}</textarea>`
  return `<${tag} ${attrs.join(' ')}>${inner()}</${tag}>`
}

function render(wxmlSrc, data) {
  const tree = parse(wxmlSrc)
  return renderChildren(tree.children, Object.assign({}, data))
}

/* ==========================================================================
 * 四、WXSS → CSS
 * ======================================================================== */

function wxssToCss(src, baseWidth) {
  const ratio = baseWidth / 750
  return src
    .replace(/(-?[\d.]+)rpx/g, (_, n) => `${(Number(n) * ratio).toFixed(2)}px`)
    .replace(/(^|\n)\s*page\s*\{/g, '$1body{')
}

/**
 * 视口宽度：真机上 rpx = 视口宽 / 750，所以预览也必须按同一个基准换算。
 * 旧版把 375 写死，截 768 宽的平板图时 rpx 仍是 0.5px —— 元素按手机尺寸画、
 * 百分比宽度按平板算，于是「卡片只占一半、右边大片空白」的假象。
 * --w=768 让 rpx 真的变成 1.024px，截出来的才是真机观感。
 */
const VIEW_W = (() => {
  const a = (process.argv.slice(2).find((x) => x.indexOf('--w=') === 0) || '').split('=')[1]
  const v = Number(a)
  return isFinite(v) && v >= 300 ? v : 375
})()

/* ==========================================================================
 * 五、页面数据：真的把页面跑起来，拿到真实 data
 * ======================================================================== */

function makeHarness(opts) {
  const o = opts || {}
  let T = 1780000000000
  const timers = []
  let seq = 1
  global.setTimeout = (fn, ms) => {
    const id = seq++
    timers.push({ id, fireAt: T + (ms || 0), fn })
    return id
  }
  global.clearTimeout = (id) => {
    const i = timers.findIndex((t) => t.id === id)
    if (i >= 0) timers.splice(i, 1)
  }
  global.setInterval = (fn, ms) => {
    const id = seq++
    timers.push({ id, fireAt: T + (ms || 0), fn })
    return id
  }
  global.clearInterval = (id) => {
    const i = timers.findIndex((t) => t.id === id)
    if (i >= 0) timers.splice(i, 1)
  }
  global.requestAnimationFrame = (cb) => {
    const id = seq++
    timers.push({ id, fireAt: T + 16, fn: cb })
    return id
  }
  global.cancelAnimationFrame = () => {}
  global.Date.now = () => T

  const mem = {}
  const W = o.width || VIEW_W
  const H = o.height || 812
  // 刘海机（iPhone 14 Pro 一类）的窗口信息：状态栏 54、左右安全区 0、底部 34
  // 只有 --notch 才模拟，默认给普通机，截图才不会被误读成 bug
  // iPad / 平板状态栏只有 24px（无刘海、无底部 home 条）
  const notch = o.notch
  const statusBarHeight = notch ? 54 : W >= 600 ? 24 : 44
  const win = {
    windowWidth: W,
    windowHeight: H,
    statusBarHeight: statusBarHeight,
    pixelRatio: 3,
    safeArea: notch
      ? { left: 0, right: W, top: statusBarHeight, bottom: H - 34, width: W, height: H - statusBarHeight - 34 }
      : { left: 0, right: W, top: statusBarHeight, bottom: H, width: W, height: H - statusBarHeight }
  }
  const wx = {
    getWindowInfo: () => Object.assign({}, win),
    getSystemInfoSync: () => Object.assign({}, win),
    // 胶囊按钮：右上角 87×32，上边距状态栏 4px（微信官方实测值，各家 ROM 略有差异）
    getMenuButtonBoundingClientRect: () => ({
      width: 87,
      height: 32,
      top: statusBarHeight + 4,
      bottom: statusBarHeight + 36,
      right: W - 7,
      left: W - 94
    }),
    getStorageSync: (k) => mem[k],
    setStorageSync: (k, v) => {
      mem[k] = v
    },
    setKeepScreenOn() {},
    setScreenBrightness() {},
    setPageOrientation() {},
    navigateTo() {},
    navigateBack() {},
    showModal() {},
    showToast: (x) => console.log('  [toast]', (x && x.title) || x),
    requirePrivacyAuthorize: (x) => {
      if (x && x.success) x.success()
    },
    getSetting: (x) => {
      if (x && x.success) x.success({ authSetting: {} })
    },
    getRecorderManager: () => ({
      start() {},
      stop() {},
      onStart() {},
      onStop() {},
      onError() {},
      onFrameRecorded() {}
    }),
    createSelectorQuery: () => ({
      in() {
        return this
      },
      select() {
        return this
      },
      selectAll() {
        return this
      },
      boundingClientRect(cb) {
        this._cb = cb
        return this
      },
      exec() {
        if (this._cb) this._cb(null)
      }
    }),
    pageScrollTo() {},
    stopPullDownRefresh() {}
  }
  global.wx = wx
  return { wx, mem, Win: win }
}
const SAMPLE = [
  '第一场 办公室 日',
  '',
  '林晚：小陈，这份报表今天必须发出去，客户那边已经催了两遍。',
  '陈默：姐，财务还差一组数，我盯了一上午了。',
  '林晚：那就先发，缺的明天补上，别让人家等。',
  '',
  '第二场 走廊 夜',
  '陈默：她今天状态不太对，一整天没怎么说话。',
  '王二：都这样，过两天就好了。'
].join('\n')

function buildTeleprompter() {
  // --landscape 时按 iPhone 横屏尺寸跑，验证横屏抽屉（含被微信胶囊遮挡的头部）
  const h = makeHarness(has('--landscape') ? { width: 812, height: 375 } : {})
  // 首次引导会盖住台词，截图默认跳过（要看引导时加 --guide）
  if (!has('--guide')) h.wx.setStorageSync('baoge_guide_tp', 1)
  const prefsEngine = require(path.join(MP, 'engine/prefs.js'))
  const appMock = {
    globalData: { prefs: prefsEngine.load(), currentScript: null },
    updatePrefs(p) {
      this.globalData.prefs = prefsEngine.patch(p)
    },
    getTheme() {
      return has('--dark') ? 'dark' : 'light'
    }
  }
  global.getApp = () => appMock
  let def = null
  global.Page = (d) => {
    def = d
  }
  const store = require(path.join(MP, 'engine/store.js'))
  delete require.cache[require.resolve(path.join(MP, 'pages/teleprompter/teleprompter.js'))]
  require(path.join(MP, 'pages/teleprompter/teleprompter.js'))

  // --long：造一份 400 行原稿（断行后约 1600 视觉行）验证超长稿降级模式
  const SCRIPT = has('--long')
    ? Array.from({ length: 400 }, (_, i) => `林晚：这是第 ${i + 1} 句台词，用来验证超长稿的降级渲染是否正常。`).join('\n')
    : SAMPLE
  const s = store.create(has('--long') ? '整季剧本（超长稿）' : '短剧《归期》第一集', SCRIPT)
  store.save(s)

  const inst = Object.create(def)
  inst.data = JSON.parse(JSON.stringify(def.data))
  inst.setData = function (patch) {
    if (patch && typeof patch === 'object') Object.assign(this.data, patch)
  }
  inst.onLoad({ id: s.id })
  inst.onReady()
  // --speed=1500：把速度调到指定值再截图（用来核对滑块顶端/刻度是否与新范围一致）
  const speedArg = ARGS.find((a) => a.indexOf('--speed=') === 0)
  if (speedArg) {
    const v = Number(speedArg.split('=')[1])
    if (isFinite(v)) inst._applySliderValue('vs-speed', v)
  }
  if (has('--menu')) {
    // 菜单展开会盖住下半屏。若仍停在开头（startPad 40vh 留白），上半屏只剩黑底，
    // 截出来像「页面坏了」。先往前落一点，让面板上方还能看到 3–4 行台词。
    if (!has('--no-seek')) inst._seekPx(300)
    inst.onOpenMenu()
  }
  if (has('--playing')) inst.onTapPlay()
  return inst
}

function buildSettings() {
  makeHarness({})
  global.getApp = () => ({
    globalData: { prefs: {} },
    updatePrefs: (p) => p,
    getTheme() {
      return has('--dark') ? 'dark' : 'light'
    }
  })
  let def = null
  global.Page = (d) => {
    def = d
  }
  const store = require(path.join(MP, 'engine/store.js'))
  // 造两篇台本，让「台本数量」不是 0（截图能看出这块渲染是否正常）
  ;['第一集 归期', '第二集 旧账'].forEach((t) => store.save(store.create(t, '林晚：你好')))
  require(path.join(MP, 'pages/settings/settings.js'))
  const inst = Object.create(def)
  inst.data = JSON.parse(JSON.stringify(def.data))
  inst.setData = function (patch) {
    if (patch && typeof patch === 'object') Object.assign(this.data, patch)
  }
  inst.onLoad({})
  inst.onShow()
  return inst
}

/**
 * 双机遥控（主机端）。
 * 两种状态都要能截：
 *   node tools/render_page.js remote            # 未配置中继（引导态）
 *   node tools/render_page.js remote --paired   # 已配置、已开启、遥控机在线
 */
function buildRemote() {
  makeHarness({})
  global.getApp = () => ({
    globalData: { prefs: {} },
    getTheme() {
      return has('--dark') ? 'dark' : 'light'
    }
  })
  let def = null
  global.Page = (d) => {
    def = d
  }
  const remoteEngine = require(path.join(MP, 'engine/remote.js'))
  // 预览时手工点亮「已配置 + 已连接」，否则永远只能看到引导态
  if (has('--paired')) {
    remoteEngine.__preview = true
    remoteEngine.setRoom('K7M2Q9XY')
  }
  require(path.join(MP, 'pages/remote/remote.js'))
  const inst = Object.create(def)
  inst.data = JSON.parse(JSON.stringify(def.data))
  inst.setData = function (patch) {
    if (patch && typeof patch === 'object') Object.assign(this.data, patch)
  }
  inst.onLoad({})
  inst.onShow()
  if (has('--paired')) {
    // 直接渲染「已连接」的样子：引擎在 node 里连不上真实中继，这里只作视觉核对
    inst.setData({
      configured: true,
      on: true,
      roomChars: 'K7M2Q9XY'.split(''),
      remoteUrl: 'https://rc.example.com',
      statusText: '遥控机在线',
      statusKind: 'ok',
      rtt: 46
    })
  }
  return inst
}

function buildIndex() {
  const h = makeHarness({ notch: has('--notch') })
  const prefsEngine = require(path.join(MP, 'engine/prefs.js'))
  const appMock = {
    globalData: { prefs: prefsEngine.load(), currentScript: null },
    updatePrefs(p) {
      this.globalData.prefs = prefsEngine.patch(p)
    },
    // 预览深色模式：node tools/render_page.js index --dark
    getTheme() {
      return has('--dark') ? 'dark' : 'light'
    },
    setTheme() {
      return has('--dark') ? 'dark' : 'light'
    },
    toggleTheme() {
      return has('--dark') ? 'dark' : 'light'
    }
  }
  global.getApp = () => appMock
  let def = null
  global.Page = (d) => {
    def = d
  }
  const store = require(path.join(MP, 'engine/store.js'))
  if (!has('--empty')) {
    const f = store.createFolder('短剧《归期》拆分')
    let first = null
    ;['第一集 归期', '第二集 旧账', '第三集 门缝'].forEach((t, i) => {
      const s = store.create(t, SAMPLE)
      s.folderId = f.id
      s.createdAt = Date.now() + i
      store.save(s)
      if (i === 0) first = s
    })
    ;['口播 · 新品开场', '婚礼致辞（备用）'].forEach((t) => {
      const s = store.create(t, SAMPLE)
      store.save(s)
    })
    // 给焦点卡造一段续播进度：否则深色卡上的 38% 与进度条永远不出现，
    // 「截图复核」就会漏掉这块最容易排版出错的区域。
    if (first) {
      store.updatePosition(first.id, 0.38)
      first.updatedAt = Date.now() + 60000
      store.save(first)
    }
  }
  delete require.cache[require.resolve(path.join(MP, 'pages/index/index.js'))]
  require(path.join(MP, 'pages/index/index.js'))
  const inst = Object.create(def)
  inst.data = JSON.parse(JSON.stringify(def.data))
  inst.setData = function (patch) {
    if (patch && typeof patch === 'object') Object.assign(this.data, patch)
  }
  if (typeof inst.onLoad === 'function') inst.onLoad({})
  inst.onShow()
  // 搜索态截图（2026-12-13）：
  //   node tools/render_page.js index --search=归期    # 命中（含文件夹整组放行）
  //   node tools/render_page.js index --noresult       # 无结果态
  const qArg = (ARGS.find((a) => a.indexOf('--search=') === 0) || '').split('=')[1]
  const q = has('--noresult') ? '不存在的关键词' : qArg
  if (q) {
    inst.data.search = q
    inst._query = q
    inst._terms = require(path.join(MP, 'engine/search.js')).termsOf(q)
    inst.loadList()
  }
  return inst
}

function buildEdit() {
  const h = makeHarness({})
  const prefsEngine = require(path.join(MP, 'engine/prefs.js'))
  const appMock = {
    globalData: { prefs: prefsEngine.load(), currentScript: null },
    updatePrefs(p) {
      this.globalData.prefs = prefsEngine.patch(p)
    },
    getTheme() {
      return has('--dark') ? 'dark' : 'light'
    },
    setTheme() {
      return has('--dark') ? 'dark' : 'light'
    },
    toggleTheme() {
      return has('--dark') ? 'dark' : 'light'
    }
  }
  global.getApp = () => appMock
  let def = null
  global.Page = (d) => {
    def = d
  }
  const store = require(path.join(MP, 'engine/store.js'))
  // 关掉新手引导浮层，否则正文区被「准备台词 → 开始提词」的引导卡盖住，看不到真实界面
  if (!has('--guide')) h.wx.setStorageSync('baoge_guide_edit', 1)
  // 造一篇有角色、有场次的稿子，编辑页的角色/统计区才有内容可看
  const s = store.create('短剧《归期》第一集', SAMPLE)
  store.save(s)
  delete require.cache[require.resolve(path.join(MP, 'pages/edit/edit.js'))]
  require(path.join(MP, 'pages/edit/edit.js'))
  const inst = Object.create(def)
  inst.data = JSON.parse(JSON.stringify(def.data))
  inst.setData = function (patch) {
    if (patch && typeof patch === 'object') Object.assign(this.data, patch)
  }
  inst.onLoad({ id: s.id })
  if (typeof inst.onShow === 'function') inst.onShow()
  return inst
}

/* ==========================================================================
 * 六、主流程
 * ======================================================================== */

const pageDir = path.join(MP, 'pages', PAGE)
const page =
  PAGE === 'index'
    ? buildIndex()
    : PAGE === 'settings'
      ? buildSettings()
      : PAGE === 'edit'
        ? buildEdit()
        : PAGE === 'remote'
          ? buildRemote()
          : buildTeleprompter()
// 托盘默认是收起的，加 --palette 让它展开，方便核对配色面板
if (PAGE === 'teleprompter' && has('--palette')) page.data.colorPicker = 'all'
// 首页回顶浮钮是「滚动后才出现」的，静态渲染看不到 —— 用 --top 手动点亮，便于截图复核
if (PAGE === 'index' && has('--top')) page.data.showTopBtn = true
// 文件夹改名弹窗：给一个 30 字长名，用来核对输入框是否把文件名截掉（-rename）
if (PAGE === 'index' && has('--rename')) {
  page.data.folderRenameVisible = true
  page.data.folderRenameId = 'demo'
  page.data.folderRenameName = '好运袁甘哥真人新账号横屏短剧第一季全部脚本合集最终定稿版本一'
}
// 提词页的抽屉明暗是 onShow 里同步的，静态渲染不会触发，这里直接点亮
if (PAGE === 'teleprompter' && has('--dark')) page.data.uiDark = true
// 预览页数据来自导入后的运行时参数，静态渲染拿不到 → 造一份，才能核对顶栏/列表/原文的排版
// 排练态：抽屉打开 + 已选「我演林晚」+ 全隐遮挡，用来核对遮挡占位与排练三格
if (PAGE === 'teleprompter' && has('--rehearsal')) {
  page.data.settings = Object.assign({}, page.data.settings, { myRole: '林晚', concealLevel: 2 })
  page.data.myRoleLabel = '林晚'
  page.data.concealLabel = '全隐'
  page.data.roleFilterText = '2人'
  page.data.voiceEnabled = true
  page.data.voiceSensLabel = '中'
  page.data.voiceSilenceLabel = '0.8s'
  page.data.rolePickList = [
    { name: '林晚', color: '#FFD166', on: true },
    { name: '陈默', color: '#7FD1FF', on: true },
    { name: '王二', color: '#FF9F7F', on: false }
  ]
  // 真实遮挡效果：林晚的行只留占位（body 清空、全文进 rest）
  page.data.lines = (page.data.lines || []).map((l) => {
    if (l.rawRole !== '林晚') return l
    const full = (l.body || '') + (l.rest || '')
    // --conceal1 看「首字提示」档，默认看「全隐」档。
    // 与页面逻辑同源：只有整句首行露两字，折出来的续行全隐
    if (!has('--conceal1')) return Object.assign({}, l, { body: '', rest: full })
    return l.isStart
      ? Object.assign({}, l, { body: full.slice(0, 2), rest: full.slice(2) })
      : Object.assign({}, l, { body: '', rest: full })
  })
}
if (PAGE === 'teleprompter' && has('--rolepick')) page.data.rolePickOpen = true
if (PAGE === 'teleprompter' && has('--card')) {
  page.data.cardLine = { role: '林晚', body: '那就先发，缺的明天补上，别让人家等。', color: '#FFD166' }
  page.data.cardFontSize = 40
}

// 速度滑块「像素标尺」态：speedUnit='px'、值拉到 125，用来肉眼核对拇指是否到顶
if (PAGE === 'teleprompter' && has('--px')) {
  const tl = require(path.join(MP, 'engine/timeline.js'))
  const steps = tl.LEGACY_SPEED_STEPS
  const idx = steps.length - 1
  page.data.settings.speedUnit = 'px'
  page.data.settings.speed = 125
  page.data.speedText = '125'
  page.data.speedUnitText = '像素'
  page.data.pctSpeed = Math.round((idx / (steps.length - 1)) * 1000) / 10
}

if (PAGE === 'preview') {
  page.data = Object.assign(page.data, {
    name: '短剧《归期》第一季.docx',
    kind: 'docx',
    charCount: 8421,
    plainCount: 10,
    multiCount: 10,
    wukongCount: 10,
    canSplit: true,
    segments: [
      { name: '第1集 归期', lineCount: 86, preview: '第一场 办公室 日 林晚：小陈，这份报表今天必须发出去，客户那边已经催了两遍。', last: '陈默：姐，那我先回去改，明早给你。' },
      { name: '第2集 旧账', lineCount: 92, preview: '第二场 走廊 夜 陈默：姐，财务还差一组数，我盯了一上午了。', last: '林晚：不用，你留着，明天再说。' },
      { name: '第3集 门缝', lineCount: 78, preview: '第三场 门缝 王二：我什么都没听见，我就是路过。', last: '王二：那我先走了啊。' }
    ],
    text: '第一场 办公室 日\n林晚：小陈，这份报表今天必须发出去，客户那边已经催了两遍。\n陈默：姐，财务还差一组数，我盯了一上午了。\n林晚：那就先发，缺的明天补上，别让人家等。\n\n第二场 走廊 夜\n王二：（站在门边）我什么都没听见。'
  })
}

const wxml = fs.readFileSync(path.join(pageDir, PAGE + '.wxml'), 'utf8')
const wxss = fs.readFileSync(path.join(pageDir, PAGE + '.wxss'), 'utf8')

const W = VIEW_W
const H = 812
const appCss = fs.readFileSync(path.join(MP, 'app.wxss'), 'utf8')
const body = render(wxml, page.data)
  // 小程序里 /assets/xxx.png 是「包内绝对路径」，浏览器会解析成 file:///assets/...
  // 预览时必须改写成真实磁盘路径，否则所有贴纸都是破图。
  .replace(/src="\/assets\//g, 'src="file://' + path.join(MP, 'assets') + '/')

// 视口宽度写进 body 自定义属性，截图脚本按它设 viewport，两边才不会打架
const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<style>
${wxssToCss(appCss, W)}
${wxssToCss(wxss, W)}
html,body{margin:0;padding:0;background:${
  (PAGE === 'index' || PAGE === 'edit' || PAGE === 'remote') ? '#F2F2F7' : PAGE === 'settings' ? '#000000' : '#000'
};-webkit-font-smoothing:antialiased;width:${W}px;}
body{font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;${
  PAGE === 'index' ? '' : ''
}}
img{max-width:100%;}
  img[data-mode="aspectFit"]{object-fit:contain;}
/*
 * 关键保真：真机上 view/text/scroll-view 全被 app.wxss 设成 border-box，
 * 但预览里它们变成了 div/span，那条选择器就匹配不上了。
 * 少了这一行，带 padding 的卡片会按 content-box 多算出 padding 的宽度，
 * 50% 的两列装不下就各自独占一行 —— 之前「平板右侧大片空白」就是这个假象。
 */
div,span,a,input,textarea{box-sizing:border-box;}
/*
 * placeholder 的颜色：小程序里由 placeholder-class 控制，浏览器里这个类不生效，
 * 默认色在深色主题下几乎看不见。统一给一个「浅色 3.4:1 / 深色 3.5:1」的中灰，
 * 只用来核对「提示字占不占位置、会不会被裁」，不追求与各页面完全同色。
 */
input::placeholder,textarea::placeholder{color:#8A8A8E;}
</style></head>
<body>${body}</body></html>`

const speedArg2 = ARGS.find((a) => a.indexOf('--speed=') === 0)
const outFile = `/tmp/page_${PAGE}${has('--menu') ? '_menu' : ''}${has('--px') ? '_px' : ''}${has('--rehearsal') ? '_rh' : ''}${has('--rolepick') ? '_pick' : ''}${has('--card') ? '_card' : ''}${has('--conceal1') ? '_c1' : ''}${has('--empty') ? '_empty' : ''}${has('--dark') ? '_dark' : ''}${has('--top') ? '_top' : ''}${has('--rename') ? '_rename' : ''}${
  has('--playing') ? '_playing' : ''
}${has('--notch') ? '_notch' : ''}${has('--paired') ? '_paired' : ''}${VIEW_W !== 375 ? '_w' + VIEW_W : ''}${
  speedArg2 ? '_sp' + speedArg2.split('=')[1] : ''
}.html`
fs.writeFileSync(outFile, html, 'utf8')

// 关键自检：模板里若一行台词都没渲染出来，这里立刻报出来
const rendered = (html.match(/class="tp-body[ "]/g) || []).length
console.log(`写出 ${outFile}`)
console.log(`data.lines = ${(page.data.lines || []).length}，模板渲染出的 .tp-body 节点 = ${rendered}`)
if (PAGE === 'teleprompter' && (page.data.lines || []).length > 0 && rendered === 0) {
  console.error('❌ 数据有台词，模板却没渲染出任何 .tp-body —— 模板绑定有问题')
  process.exit(1)
}
