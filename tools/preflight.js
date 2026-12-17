#!/usr/bin/env node
/**
 * 发布前体检（2026-11-26）
 * ============================================================================
 * 为什么单独一个脚本：`*.test.js` 测的是业务逻辑，`page_lint`/`wxml_lint` 查的是
 * 模板层面的静默失效 —— 但真正让「小程序打不开」的往往是另一类问题：
 *
 *   · 页面四件套缺一个文件（微信不报错，直接白屏）
 *   · JS 语法错误（编译期就挂）
 *   · WXML 表达式写错（`{{a.}}` 这种，模板编译失败）
 *   · 明文 http 资源（开发版能跑，正式版直接 403）
 *   · 主包超过 2MB（上传时才发现被拒）
 *
 * 2026-11-26 的 `<br>` 事故说明：**"所有测试都过了"不等于"能打开"。**
 * 这个脚本只做「上线能不能过」这一件事，逻辑正确性交给测试。
 *
 * 用法：node tools/preflight.js
 * 有阻断项 → exit 1；只有警告 → exit 0
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const ROOT = path.join(__dirname, '..')
const MP = path.join(ROOT, 'miniprogram')

let block = 0
let warn = 0
const hits = { block: [], warn: [] }

function ok(title, detail) {
  console.log(`  ✓ ${title}${detail ? '  ' + detail : ''}`)
}
function bad(title, items, isBlock) {
  const arr = isBlock ? hits.block : hits.warn
  arr.push({ title, items })
  if (isBlock) block++
  else warn++
  console.log(`  ${isBlock ? '✗' : '⚠'} ${title}`)
  items.slice(0, 8).forEach((x) => console.log(`      ${x}`))
  if (items.length > 8) console.log(`      …还有 ${items.length - 8} 条`)
}

function walk(dir, out, re) {
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n)
    const st = fs.statSync(p)
    if (st.isDirectory()) walk(p, out, re)
    else if (!re || re.test(n)) out.push(p)
  }
  return out
}
const rel = (p) => path.relative(ROOT, p)
const read = (p) => fs.readFileSync(p, 'utf8')

/* ────────────────────── 1. 页面四件套 ────────────────────── */
console.log('\n═══ 1. 页面完整性 ═══')
const appJsonPath = path.join(MP, 'app.json')
let app = null
try {
  app = JSON.parse(read(appJsonPath))
} catch (e) {
  bad('app.json 无法解析', [e.message], true)
}
if (app) {
  const missing = []
  ;(app.pages || []).forEach((p) => {
    ;['.js', '.wxml', '.wxss', '.json'].forEach((ext) => {
      const f = path.join(MP, p + ext)
      if (!fs.existsSync(f)) missing.push(`${p}${ext}`)
    })
  })
  if (missing.length) bad('页面四件套有缺文件（会白屏）', missing, true)
  else ok(`${app.pages.length} 个页面四件套齐全`)

  const noSlash = (app.pages || []).filter((p) => p.startsWith('/') || p.endsWith('/'))
  if (noSlash.length) bad('app.json 页面路径格式不对（不能带首尾斜杠）', noSlash, true)
  else ok('app.json 页面路径格式正确')

  // 分包：主包里不能出现分包目录
  const subs = (app.subPackages || []).map((s) => s.root)
  if (subs.length) ok(`有 ${subs.length} 个分包`, subs.join(', '))
  else ok('单包结构（无分包配置）')
}

/* ────────────────────── 2. 语法 ────────────────────── */
console.log('\n═══ 2. 语法 ═══')
const jsFiles = walk(MP, [], /\.js$/)
const jsBad = []
jsFiles.forEach((f) => {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' })
  } catch (e) {
    jsBad.push(`${rel(f)} — ${String(e.stderr || e.message).split('\n').slice(0, 2).join(' ')}`)
  }
})
if (jsBad.length) bad('JS 语法错误（编译期就挂）', jsBad, true)
else ok(`${jsFiles.length} 个 JS 语法通过`)

const jsonFiles = walk(MP, [], /\.json$/)
const jsonBad = []
jsonFiles.forEach((f) => {
  try {
    JSON.parse(read(f))
  } catch (e) {
    jsonBad.push(`${rel(f)} — ${e.message}`)
  }
})
if (jsonBad.length) bad('JSON 无法解析', jsonBad, true)
else ok(`${jsonFiles.length} 个 JSON 可解析`)

/* ────────────────────── 3. WXML 表达式 ────────────────────── */
console.log('\n═══ 3. WXML 表达式语法 ═══')
const wxmlFiles = walk(MP, [], /\.wxml$/)
const exprBad = []
let exprCount = 0
wxmlFiles.forEach((f) => {
  const src = read(f).replace(/<!--[\s\S]*?-->/g, '')
  const re = /\{\{([\s\S]*?)\}\}/g
  let m
  while ((m = re.exec(src))) {
    const expr = m[1].trim()
    if (!expr) continue
    exprCount++
    try {
      // 只查语法，不执行：未定义变量不会报错，写错符号才会
      new Function(`return (${expr})`)
    } catch (e) {
      const line = src.slice(0, m.index).split('\n').length
      exprBad.push(`${rel(f)}:${line}  {{${expr.slice(0, 40)}}} — ${e.message}`)
    }
  }
})
if (exprBad.length) bad('WXML 表达式语法错误（模板编译失败）', exprBad, true)
else ok(`${wxmlFiles.length} 个模板、${exprCount} 处表达式语法通过`)

/* ────────────────────── 4. 依赖可达 ────────────────────── */
console.log('\n═══ 4. 依赖可达 ═══')
const reqBad = []
jsFiles.forEach((f) => {
  const src = read(f)
  const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g
  let m
  while ((m = re.exec(src))) {
    const t = m[1]
    if (!t.startsWith('.')) continue
    const p = path.resolve(path.dirname(f), t)
    if (!fs.existsSync(p) && !fs.existsSync(p + '.js') && !fs.existsSync(p + '.json')) {
      reqBad.push(`${rel(f)} → ${t}`)
    }
  }
})
const impBad = []
walk(MP, [], /\.wxss$/).forEach((f) => {
  const re = /@import\s+['"]([^'"]+)['"]/g
  let m
  const src = read(f)
  while ((m = re.exec(src))) {
    if (!fs.existsSync(path.resolve(path.dirname(f), m[1]))) impBad.push(`${rel(f)} → ${m[1]}`)
  }
})
if (reqBad.length || impBad.length) bad('require / @import 有断链', reqBad.concat(impBad), true)
else ok('require 与 @import 全部可达')

/* ────────────────────── 5. 明文 http（正式版会被拦） ────────────────────── */
console.log('\n═══ 5. 网络与安全 ═══')
const httpBad = []
jsFiles.concat(wxmlFiles).forEach((f) => {
  const src = read(f)
  src.split('\n').forEach((line, i) => {
    // 注释里的文档链接不算；只关心真的会发请求的字符串
    const code = line.replace(/\/\/.*$/, '').replace(/<!--[\s\S]*?-->/g, '')
    if (/['"`]http:\/\//i.test(code) && !/127\.0\.0\.1|localhost|192\.168\./.test(code)) {
      httpBad.push(`${rel(f)}:${i + 1}  ${line.trim().slice(0, 70)}`)
    }
  })
})
if (httpBad.length) bad('明文 http 地址（正式版请求会被拒）', httpBad, true)
else ok('没有明文 http 外链')

const dbg = []
jsFiles.forEach((f) => {
  const src = read(f)
  if (/(^|[^\w.$])debugger\b/.test(src)) dbg.push(rel(f))
})
if (dbg.length) bad('残留 debugger（会真的断住）', dbg, true)
else ok('没有 debugger 残留')

const logCount = jsFiles.reduce(
  (n, f) => n + (read(f).match(/(^|[^\w.])console\.(log|debug)\(/g) || []).length,
  0
)
if (logCount > 0) ok(`console.log 共 ${logCount} 处（小程序不拦，仅提示）`)
else ok('没有 console.log 残留')

/* ────────────────────── 6. 隐私相关 API 声明 ────────────────────── */
console.log('\n═══ 6. 权限与隐私声明 ═══')
const NEED_DECL = {
  'wx.getLocation': 'requiredPrivateInfos',
  'wx.chooseLocation': 'requiredPrivateInfos',
  'wx.onLocationChange': 'requiredPrivateInfos',
  'wx.chooseAddress': 'requiredPrivateInfos',
  'wx.choosePoi': 'requiredPrivateInfos'
}
const decl = app && app.requiredPrivateInfos ? app.requiredPrivateInfos : []
const used = Object.keys(NEED_DECL).filter((api) =>
  jsFiles.some((f) => new RegExp(api.replace('.', '\\.') + '\\s*\\(').test(read(f)))
)
if (used.length) {
  const undeclared = used.filter((api) => decl.indexOf(api.split('.')[1]) < 0)
  if (undeclared.length) bad('用了需声明的隐私接口但 app.json 没写', undeclared, true)
  else ok('隐私接口已声明', used.join(', '))
} else {
  ok('没有用到需声明的隐私接口（无需额外配置）')
}

/* ────────────────────── 7. 包体积 ────────────────────── */
console.log('\n═══ 7. 包体积 ═══')
function sizeOf(dir) {
  let n = 0
  const walkSize = (d) => {
    for (const x of fs.readdirSync(d)) {
      const p = path.join(d, x)
      const st = fs.statSync(p)
      if (st.isDirectory()) walkSize(p)
      else n += st.size
    }
  }
  walkSize(dir)
  return n
}
const total = sizeOf(MP)
const kb = Math.round(total / 1024)
const subRoots = (app && app.subPackages ? app.subPackages : []).map((s) => path.join(MP, s.root))
let subSize = 0
subRoots.forEach((r) => {
  if (fs.existsSync(r)) subSize += sizeOf(r)
})
const mainKb = Math.round((total - subSize) / 1024)
if (mainKb > 2048) bad(`主包 ${mainKb}KB 超过 2MB 上限`, ['微信会拒绝上传，需要分包或删资源'], true)
else ok(`主包 ${mainKb}KB（上限 2048KB）`, `总 ${kb}KB`)
if (kb > 20 * 1024) bad(`总包 ${kb}KB 超过 20MB`, [], true)
else ok(`总包 ${kb}KB（上限 20480KB）`)

/* ────────────────────── 8. 未引用的图片（只警告） ────────────────────── */
console.log('\n═══ 8. 资源引用 ═══')
const imgFiles = walk(MP, [], /\.(png|jpg|jpeg|gif|svg|webp)$/i)
const allText = jsFiles.concat(wxmlFiles).concat(walk(MP, [], /\.(wxss|json)$/)).map(read).join('\n')
const unused = imgFiles.filter((f) => allText.indexOf(path.basename(f)) < 0)
if (unused.length) bad('可能未被引用的图片（只会影响体积）', unused.map(rel), false)
else ok(`${imgFiles.length} 个图片资源都有引用`)

/* ────────────────────── 汇总 ────────────────────── */
console.log('\n' + '─'.repeat(60))
if (block) {
  console.log(`❌ 阻断项 ${block} 类，警告 ${warn} 类 —— 先修完再发版`)
  hits.block.forEach((h) => {
    console.log(`\n  【${h.title}】`)
    h.items.forEach((x) => console.log(`   · ${x}`))
  })
  process.exit(1)
}
console.log(`✅ 发布前体检通过${warn ? `（${warn} 类警告，不阻断）` : '，无阻断项'} `)
