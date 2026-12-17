/**
 * 硬广台词稿拆分回归（2026-12-18）
 * ============================================================================
 * 真实稿件：12w2真人新账号硬广30条_台词.docx（356 段、0 表格）
 *   30 节 = 真人新账号短剧硬广01-河南~15-河南 + 真人新账号漫剧硬广01-河南~15-河南
 *
 * 旧问题：标题不命中任何已有规则 → 整篇被当成 1 集，标题被摘要成乱串。
 * 修复：TAG_HEAD_PATTERNS 增加投流/硬广锚点模式；looksLikeTagTitle 加句读过滤；
 *       titleLineKind 识别标签标题，让 autoName 保留原文。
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
function docXml(file) {
  const buf = execFileSync('unzip', ['-p', path.join(FIX, file), 'word/document.xml'], {
    maxBuffer: 32 * 1024 * 1024
  })
  return buf.toString('utf8')
}

console.log('═══ 1. 标签式标题识别（硬广/短剧/漫剧 + 原悟空产线） ═══')
{
  const yes = [
    '真人新账号短剧硬广01-河南',
    '真人新账号漫剧硬广15-河南',
    '真人新账号-短剧-硬广01-河南（成片）',
    '短剧硬广02-河南-删除',
    '真人新账号_硬广1-湖北',
    '硬广 01-河南',
    '硬广01',
    '真人新账号短剧硬广01-河南（成片）',
    '真人新账号短剧硬广01-河南（成片）（终版）', // 多状态括号
    '短剧硬广01–河南', // Word 自动转换的 en dash
    '真人新账号-短剧-硬广15—河南（成片）', // em dash + 多段前缀
    '【横屏1】好运袁甘哥21-htn',
    '好运袁甘哥-真人新账号-真人-脚本2-htn',
    '好运袁甘哥 lzh-1-山东',
    '好运袁甘哥20-ZFY'
  ]
  yes.forEach((t) => ok('认得标题：' + t, util.looksLikeTagTitle(t) === true))

  const no = [
    '老公：妈，你这花养得真好，我那盆绿萝买回来俩月就黄了。', // 台词
    '老公（画外）：', // 空台词
    '今天看这个硬广01', // 无标点台词，含锚点词但不该切
    '这个短剧10分钟就看完了', // 数字紧贴中文
    '硬广01河南', // 数字紧贴中文、无分隔符
    '我下了班回来啊，只有一个地方想待着，就是这沙发。', // 第29节独白
    '划半天也没挑着，越挑越精神。', // 独白
    '人物：张姐、袁甘哥　｜　场景：客厅',
    '【近景-客厅】张姐在沙发上翻找，把靠垫掀得满天飞。',
    '这条短剧我追了三天，结尾那句“我会回来的”印象很深。'
  ]
  no.forEach((t) => ok('不误判：' + t.slice(0, 18), util.looksLikeTagTitle(t) === false))
}

console.log('\n═══ 2. 真实台词稿（无表格）：30 节、356 行零丢失 ═══')
let segs = []
{
  const xml = docXml('ad30_plain.docx')
  const blocks = util.extractDocxBlocks(xml)
  ok('这份稿确实没有表格（走段落拆分）', blocks.filter((b) => b.type === 'table').length === 0)
  const r = util.splitScripts(blocks)
  segs = r.segments
  ok('拆出 30 节（原来只有 1 节）', r.segments.length === 30, String(r.segments.length))
  ok('无空段', r.segments.every((s) => s.lineCount > 0))
  ok('第 1 节名 = 真人新账号短剧硬广01-河南', r.segments[0].name === '真人新账号短剧硬广01-河南', r.segments[0].name)
  ok('第 15 节名 = 真人新账号短剧硬广15-河南', r.segments[14].name === '真人新账号短剧硬广15-河南', r.segments[14].name)
  ok('第 16 节名 = 真人新账号漫剧硬广01-河南', r.segments[15].name === '真人新账号漫剧硬广01-河南', r.segments[15].name)
  ok('第 30 节名 = 真人新账号漫剧硬广15-河南', r.segments[29].name === '真人新账号漫剧硬广15-河南', r.segments[29].name)
  ok('30 个标题互不重复', new Set(r.segments.map((s) => s.name)).size === 30)
  ok('每节首行就是自己的标题', r.segments.every((s) => s.lines[0] === s.name))
  ok('合计 356 行（原文一行不少）', r.segments.reduce((n, s) => n + s.lines.filter(Boolean).length, 0) === 356)
  ok('没有「第N集」兜底名', !r.segments.some((s) => /^第\d+集$/.test(s.name)))
  ok('标题不再被摘要成乱串（不含「老公妈」）', !r.segments.some((s) => /老公妈/.test(s.name)))

  const s1 = r.segments[0]
  ok('第 1 节首句台词正确', s1.lines[1] === '老公：妈，你这花养得真好，我那盆绿萝买回来俩月就黄了。', s1.lines[1])
  ok('第 1 节末句正确（看路）', s1.lines[s1.lines.length - 1] === '老公妈妈：看路！别踩了那盆。', s1.lines.slice(-1)[0])

  const s15 = r.segments.find((s) => s.name === '真人新账号短剧硬广15-河南')
  ok('带（画外）后缀的角色行保留', s15.lines.some((l) => l.indexOf('老公（画外）：') === 0))
  ok('空台词行「老公（画外）：」原样保留（零丢字）', s15.lines.includes('老公（画外）：'))

  const s29 = r.segments.find((s) => s.name === '真人新账号漫剧硬广14-河南')
  ok('第 29 节（漫剧14）纯独白完整归入', s29.lines.length === 11 && s29.lines[1].indexOf('我下了班回来啊') === 0)
  const s30 = r.segments.find((s) => s.name === '真人新账号漫剧硬广15-河南')
  ok('第 30 节（漫剧15）纯独白完整归入', s30.lines.length === 11 && s30.lines[10].indexOf('睡前看两集') >= 0, s30.lines.slice(-1)[0])
}

console.log('\n═══ 3. 其它入口同样 30 篇（纯文字智能拆分 / 按标题拆 / autoName） ═══')
{
  const text = fs.readFileSync(path.join(__dirname, 'tests/fixtures/ad30_plain.txt'), 'utf8')
  ok('extractSeriesName 对双系列稿返回空（不截胡）', !util.extractSeriesName(text.split('\n')))
  const sp = util.smartSplitScripts(text)
  ok('smartSplitScripts 拆出 30 篇（extractSeriesName 未截胡）', sp.length === 30, String(sp.length))
  ok('smartSplitScripts 标题原样', sp.length === 30 && sp[0].title === '真人新账号短剧硬广01-河南' && sp[29].title === '真人新账号漫剧硬广15-河南')
  const b = util.splitImportBlocks(text, 'headings')
  ok('splitImportBlocks(headings) 拆出 30 篇', b.length === 30, String(b.length))
  ok('按标题拆首尾标题正确', b.length === 30 && b[0].title === '真人新账号短剧硬广01-河南' && b[29].title === '真人新账号漫剧硬广15-河南')
  ok('autoName 保留首行标题原文', util.autoName('真人新账号短剧硬广01-河南\n老公：你好') === '真人新账号短剧硬广01-河南')
}

console.log('\n═══ 4. 防误切（无标点台词夹在真标题之间） ═══')
{
  const txt = [
    '真人新账号短剧硬广01-河南',
    '老公：今天看这个硬广01',
    '今天看这个硬广01',
    '这个短剧10分钟就看完了',
    '真人新账号漫剧硬广02-河南',
    '老婆：好'
  ].join('\n')
  const b = util.splitImportBlocks(txt, 'headings')
  ok('只切 2 篇（假标题不被切）', b.length === 2, String(b.length))
  ok('假标题留在第 1 篇正文里', b.length === 2 && b[0].content.indexOf('今天看这个硬广01') >= 0 && b[0].content.indexOf('这个短剧10分钟就看完了') >= 0)
}

console.log('\n═══ 5. 多系列重复集号：epOrder 保序，提词台不交叉 ═══')
{
  const text = fs.readFileSync(path.join(__dirname, 'tests/fixtures/ad30_plain.txt'), 'utf8')
  const sp = util.smartSplitScripts(text)
  const docOrder = sp.map((p) => p.title).join('|')

  // 重复集号 + epOrder：即使入参是倒序（模拟 store.list 按 updatedAt 倒序），也还原文档顺序
  const withOrder = sp.map((p, i) => ({ id: 's' + (i + 1), title: p.title, epOrder: i + 1 })).reverse()
  ok('重复集号 + epOrder：按导入顺序恢复 短剧01…15→漫剧01…15', util.sortByEpisode(withOrder).map((s) => s.title).join('|') === docOrder)

  // 旧数据无 epOrder：重复集号不做交叉排序（原样返回）
  const legacy = sp.map((p, i) => ({ id: 'l' + (i + 1), title: p.title }))
  ok('重复集号无 epOrder：原样返回，不交叉成 短剧01→漫剧01', util.sortByEpisode(legacy).map((s) => s.id).join(',') === legacy.map((s) => s.id).join(','))

  // 混合库（旧台本无 epOrder + 新导入批次有 epOrder）：新批次按文档顺序排在前面，旧台本原序跟随
  const mixed = [
    { id: 'old1', title: '旧稿1' },
    ...sp.map((p, i) => ({ id: 'n' + (i + 1), title: p.title, epOrder: i + 1 })),
    { id: 'old2', title: '旧稿2' }
  ]
  const mixedOut = util.sortByEpisode(mixed)
  ok('混合库：新批次 30 篇按文档顺序连续排在最前', mixedOut.slice(0, 30).map((s) => s.title).join('|') === docOrder)
  ok('混合库：旧台本保持入参相对顺序排在后面', mixedOut.slice(30).map((s) => s.id).join(',') === 'old1,old2')

  // 无重复时旧行为不回归
  const single = [
    { id: 'a', title: '第3集 重逢' },
    { id: 'b', title: '第1集 初见' },
    { id: 'c', title: '第2集 争执' }
  ]
  ok('集号不重复时仍按 1→2→3 排序', util.sortByEpisode(single).map((s) => s.id).join('') === 'bca')

  // 端到端：导入落盘写 epOrder → store.list()（updatedAt 降序）→ sortByEpisode 恢复文档顺序
  const mem = {}
  global.wx = {
    getStorageSync: (k) => mem[k],
    setStorageSync: (k, v) => { mem[k] = v },
    removeStorageSync: (k) => { delete mem[k] }
  }
  const store = require('./miniprogram/engine/store.js')
  const importSave = require('./miniprogram/utils/importSave.js')
  const r = importSave.commitSplitSmart(text, 'smart')
  ok('真实稿落盘 30 篇', r.count === 30, String(r.count))
  const saved = store.list()
  ok('落盘每篇都带 epOrder（1..30，且互不重复）', saved.every((s) => Number.isFinite(s.epOrder)) && new Set(saved.map((s) => s.epOrder)).size === 30)
  ok('提词台 sortByEpisode(store.list()) 严格等于文档 1→30 顺序', util.sortByEpisode(saved).map((s) => s.title).join('|') === docOrder)
  const nxt = util.getNextEpisodeScript(saved, saved.find((s) => s.title === '真人新账号短剧硬广15-河南').id)
  ok('短剧15 的下一集是 漫剧01（不跳到短剧01）', !!(nxt && nxt.title === '真人新账号漫剧硬广01-河南'), nxt && nxt.title)
}

console.log('\n────────────────────────────')
console.log(`结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exit(1)
