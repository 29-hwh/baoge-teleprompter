/**
 * 带画幅标记（【横】）的硬广台词稿拆分回归（2026-12-18）
 * ============================================================================
 * 真实稿件：12w2宝哥1218拍摄20条_台词.docx（235 行、0 表格）
 *   20 节标题统一带前缀【横】，例如「【横】真人新账号短剧硬广06-河南」
 *   短剧硬广06 / 漫剧硬广06~09、11~15（真人新账号）/ 好运袁甘哥短剧硬广01~10
 *
 * 问题：TAG_HEAD_PATTERNS 全部从行首匹配，前缀【横】让 20 条标题全不命中
 *       → 整篇 235 行被当成 1 集导入。
 * 修复：looksLikeTagTitle 匹配前剥掉镜头方向前缀 ORIENT_PREFIX_RE
 *       （【横】【竖】【横屏】【竖屏】【横版】【竖版】【横屏1】…），标题原文仍保留。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const util = require('./miniprogram/utils/util.js')

let pass = 0
let fail = 0
const ok = (name, cond, detail) => {
  if (cond) {
    pass++
    console.log('  ✓ ' + name)
  } else {
    fail++
    console.log('  ✗ ' + name + (detail === undefined ? '' : '  → ' + detail))
  }
}

const FIX = path.join(__dirname, 'tests/fixtures')
const plain = fs.readFileSync(path.join(FIX, 'ad20_orient_plain.txt'), 'utf8')
const srcLines = plain.split('\n')
const docOrder = srcLines.filter((t) => /^【横】/.test(t))

console.log('═══ 1. 方向前缀标题识别 ═══')
{
  ok('真实稿 20 条带【横】标题全部识别', docOrder.length === 20 && docOrder.every((t) => util.looksLikeTagTitle(t)), String(docOrder.length))
  const variants = [
    '【竖】好运袁甘哥短剧硬广01-河南',
    '【横屏】真人新账号漫剧硬广15-河南',
    '【竖屏】短剧硬广03-河南',
    '【横版】真人新账号-短剧-硬广02-河南（成片）',
    '【竖版】硬广01',
    '【横屏2】好运袁甘哥21-htn',
    '【横】 真人新账号短剧硬广06-河南',
    '[横]真人新账号短剧硬广06-河南'
  ]
  variants.forEach((t) => ok('变体命中：' + t, util.looksLikeTagTitle(t)))
  const no = [
    '【横】今天看这个硬广01',
    '【横】这个短剧10分钟就看完了',
    '【横】硬广01河南',
    '【横】老公：这衣服晾一下午了',
    '【横】真人新账号短剧硬广06-河南 这集好看',
    '【横】'
  ]
  no.forEach((t) => ok('不误判：' + t, !util.looksLikeTagTitle(t)))
}

console.log('\n═══ 2. 真实 docx：splitScripts 拆出 20 集、235 行零丢失 ═══')
{
  const xml = execFileSync('unzip', ['-p', path.join(FIX, 'ad20_orient_plain.docx'), 'word/document.xml'], { maxBuffer: 32 * 1024 * 1024 }).toString('utf8')
  const blocks = util.extractDocxBlocks(xml)
  ok('docx 解析为段落块且无表格', blocks.length > 0 && blocks.every((b) => b.type === 'paragraph'))
  const res = util.splitScripts(blocks)
  ok('ok=true 且按标题拆出 20 集', res.ok && res.segments.length === 20, res.message)
  ok('20 集标题 = 20 条原文标题且互不重复', res.segments.map((s) => s.name).join('|') === docOrder.join('|'))
  ok('每集首行就是自己的标题', res.segments.every((s) => s.lines[0] === s.name))
  const flat = res.segments.flatMap((s) => s.lines)
  ok('合计 235 行且逐行与原文一致（零丢失/零改写）', flat.length === srcLines.length && flat.every((l, i) => l === srcLines[i].trim()), `${flat.length}/${srcLines.length}`)
  ok('不再出现「真人新账号短剧硬广06河南老公这衣服晾」这类摘要乱串', !res.segments.some((s) => /老公这衣服/.test(s.name)))
  ok('独白段（无「角色：」前缀）完整保留在第 9 集（漫剧14，11 行）', res.segments[8].name === '【横】真人新账号漫剧硬广14-河南' && res.segments[8].lines.length === 11 && res.segments[8].lines[1] === '我下了班回来啊，只有一个地方想待着，就是这沙发。')
  ok('漫剧15（第 10 集）独白末段完整', res.segments[9].name === '【横】真人新账号漫剧硬广15-河南' && res.segments[9].lines[1] === '年纪大了，这躺下啊，眼睛一闭反倒精神了。')
}

console.log('\n═══ 3. 其它入口 ═══')
{
  const sp = util.smartSplitScripts(plain)
  ok('smartSplitScripts 拆出 20 篇且标题原文', sp.length === 20 && sp.every((p, i) => p.title === docOrder[i]))
  const ib = util.splitImportBlocks(plain, 'headings')
  ok('splitImportBlocks(headings) 拆出 20 篇', ib.length === 20 && ib.every((p, i) => p.title === docOrder[i]))
  ok('autoName 取标题原文（保留【横】）', util.autoName(plain) === '【横】真人新账号短剧硬广06-河南', util.autoName(plain))
  ok('extractSeriesName 不被【横】误导（返回空）', util.extractSeriesName(srcLines) === '', util.extractSeriesName(srcLines))
}

console.log('\n═══ 4. 重复集号排序与落盘 ═══')
{
  const mem = {}
  global.wx = {
    getStorageSync: (k) => mem[k],
    setStorageSync: (k, v) => { mem[k] = v },
    removeStorageSync: (k) => { delete mem[k] }
  }
  const store = require('./miniprogram/engine/store.js')
  const importSave = require('./miniprogram/utils/importSave.js')
  const res = util.splitScripts(plain.split('\n').map((t) => ({ type: 'paragraph', text: t })))
  const r = importSave.commitSplitFromSegments(res.segments, '12w2宝哥1218拍摄20条_台词.docx')
  ok('落盘 20 篇到同一文件夹', r.count === 20 && !!r.folderId, JSON.stringify({ count: r.count }))
  const saved = store.list()
  ok('每篇都带 epOrder 1..20', saved.length === 20 && new Set(saved.map((s) => s.epOrder)).size === 20)
  ok('sortByEpisode(store.list()) 严格等于文档物理顺序', util.sortByEpisode(saved).map((s) => s.title).join('|') === docOrder.join('|'))
  const first = saved.find((s) => s.title === '【横】真人新账号短剧硬广06-河南')
  const nxt = util.getNextEpisodeScript(saved, saved.find((s) => s.title === '【横】真人新账号漫剧硬广15-河南').id)
  ok('漫剧15 的下一集是 好运袁甘哥短剧硬广01（不跳回漫剧06/短剧06）', !!(nxt && nxt.title === '【横】好运袁甘哥短剧硬广01-河南'), nxt && nxt.title)
  ok('短剧06（第1篇）无上一集，下一集为 漫剧06', util.getNextEpisodeScript(saved, first.id).title === '【横】真人新账号漫剧硬广06-河南')
}

console.log('\n────────────────────────────')
console.log(`结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exit(1)
