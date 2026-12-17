/**
 * 导入拆分与命名（2026-12-10）
 * ============================================================================
 * 宝哥拿两份真实稿子反馈三件事：
 *   ① 纯台词稿「只能整篇导入」；
 *   ② 表格稿 47 集全变成「第1集…第47集」，找不到「脚本2-htn」；
 *   ③ 改名时 30 字的名字显示不全。
 *
 * 根因都在「标题识别太窄」：只认「第N集/场/章」，而悟空产线的标题是
 *   【横屏1】好运袁甘哥21-htn
 *   好运袁甘哥-真人新账号-真人-脚本2-htn
 *   好运袁甘哥 lzh-1-山东
 *   好运袁甘哥9-ZFY
 *
 * 这个文件用两份真实 docx 钉住：47 段、名字逐字一致、内容零丢失、重名有兜底。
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
/** 从 docx 里取出 word/document.xml（docx 就是 zip，用系统的 unzip，零依赖） */
function docXml(file) {
  const buf = execFileSync('unzip', ['-p', path.join(FIX, file), 'word/document.xml'], {
    maxBuffer: 32 * 1024 * 1024
  })
  return buf.toString('utf8')
}

console.log('═══ 1. 标签式标题识别 ═══')
{
  const yes = [
    '【横屏1】好运袁甘哥21-htn',
    '【横屏14】好运袁甘哥8-ZFY',
    '好运袁甘哥-真人新账号-真人-脚本2-htn',
    '好运袁甘哥 lzh-1-山东',
    '好运袁甘哥20-ZFY'
  ]
  yes.forEach((t) => ok('认得标题：' + t, util.looksLikeTagTitle(t) === true))

  const no = [
    '张姐：可算回来了，饭都凉了，我再去热热。', // 台词行（有冒号）
    '【近景-客厅】张姐在沙发上翻找，把靠垫掀得满天飞。', // 画面行
    '1', // 镜号
    '镜号',
    '人物：张姐、袁甘哥　｜　场景：客厅', // 元数据
    '时间段：0:00-0:15',
    '这条短剧我追了三天，结尾那句“我会回来的”印象很深。'
  ]
  no.forEach((t) => ok('不误判：' + t.slice(0, 16), util.looksLikeTagTitle(t) === false))
}

console.log('\n═══ 2. 纯台词稿（无表格）：47 段，标题原样 ═══')
let plainSegs = []
{
  const blocks = util.extractDocxBlocks(docXml('wukong_47_plain.docx'))
  ok('这份稿确实没有表格（走段落拆分）', blocks.filter((b) => b.type === 'table').length === 0)
  const r = util.splitScripts(blocks)
  plainSegs = r.segments
  ok('拆出 47 段（原来只有 1 段）', r.segments.length === 47, String(r.segments.length))
  ok('没有空段', r.segments.every((s) => s.lineCount > 0))
  ok('第 1 段名 = 【横屏1】好运袁甘哥21-htn', r.segments[0].name === '【横屏1】好运袁甘哥21-htn', r.segments[0].name)
  ok(
    '第 7 段名 = 脚本1-htn（不再是洗掉符号的拼接名）',
    r.segments[6].name === '好运袁甘哥-真人新账号-真人-脚本1-htn',
    r.segments[6].name
  )
  ok(
    '第 8 段名 = 脚本2-htn',
    r.segments[7].name === '好运袁甘哥-真人新账号-真人-脚本2-htn',
    r.segments[7].name
  )
  ok('lzh 段名完整（含「-山东」）', r.segments.some((s) => s.name === '好运袁甘哥 lzh-3-山东'))
  ok('末段名 = 好运袁甘哥20-ZFY', r.segments[46].name === '好运袁甘哥20-ZFY', r.segments[46].name)

  const lines = r.segments.reduce((n, s) => n + s.lines.filter(Boolean).length, 0)
  ok('47 段合计 1177 行（一行不少）', lines === 1177, String(lines))
  ok('47 个名字互不重复', new Set(r.segments.map((s) => s.name)).size === 47)

  const s2 = r.segments.find((s) => s.name.indexOf('脚本2-htn') >= 0)
  ok('脚本2 的 22 镜在（末行「袁甘哥：知道啦。」）', s2 && s2.lines[s2.lines.length - 1] === '袁甘哥：知道啦。', s2 && s2.lines.slice(-1)[0])

  // 纯文字模式（原来是 53 段乱切）
  const sp = util.smartSplitScripts(util.blocksToText(blocks))
  ok('智能拆分（纯文字）也变成 47 篇', sp.length === 47, String(sp.length))
  ok('纯文字拆分不丢字', sp.some((p) => p.content.indexOf('知道啦') >= 0))
}

console.log('\n═══ 3. 表格稿：47 个表 → 名字取表格首行 ═══')
let tableSegs = []
{
  const blocks = util.extractDocxBlocks(docXml('wukong_47_tables.docx'))
  const tables = blocks.filter((b) => b.type === 'table')
  ok('识别出 47 个表格', tables.length === 47, String(tables.length))

  const r = util.splitScripts(blocks)
  tableSegs = r.segments
  ok('拆出 47 集', r.segments.length === 47, String(r.segments.length))
  ok('没有空集', r.segments.every((s) => s.lineCount > 0))

  const titles = tables.map((t) => String((t.rows[0] || [''])[0] || '').trim())
  const same = titles.every((t, i) => r.segments[i].name === t)
  ok('每一集的名字 = 该表首行原文', same, same ? '' : titles.find((t, i) => r.segments[i].name !== t))

  ok('不再是「第N集」', !r.segments.some((s) => /^第\d+集$/.test(s.name)))
  ok(
    '第 8 集 = 好运袁甘哥-真人新账号-真人-脚本2-htn',
    r.segments[7].name === '好运袁甘哥-真人新账号-真人-脚本2-htn',
    r.segments[7].name
  )

  const s2 = r.segments[7]
  ok('脚本2 是 22 个镜头的台词（23 行，含一格两人）', s2.lineCount === 23, String(s2.lineCount))
  ok('脚本2 末行 = 袁甘哥：知道啦。', s2.lines[s2.lines.length - 1] === '袁甘哥：知道啦。', s2.lines.slice(-1)[0])

  // 零丢失：逐表比对「台词列」的每一行是否都进了结果
  let dropped = 0
  tables.forEach((t, i) => {
    // 台词列与表头行都不写死：用拆分内核自己定位，避免把表头「台词」当成台词
    const st = util.locateTableStructure(t.rows, '')
    const rows = t.rows.slice((st.ok ? st.headerIdx : 0) + 1)
    const col = st.ok ? st.dialogueCol : 2
    const raw = []
    rows.forEach((row) => {
      String(row[col] || '')
        .split('\n')
        .forEach((x) => {
          const v = x.trim()
          if (v && !/^[（(]无(台词|对白)[）)]$/.test(v)) raw.push(v)
        })
    })
    const out = r.segments[i].lines
    // 源稿有一处把角色名写重了（「张姐：张姐：嗨呀…」，表36 镜19）。
    // 拆分器会归一成一次「张姐：」——这是修错，不是丢字，比对时同样归一。
    const normDup = (v) => v.replace(/^([^：:]{1,12})[：:]\s*\1[：:]/, '$1：')
    raw.forEach((line) => {
      if (out.indexOf(line) < 0 && out.indexOf(normDup(line)) < 0) dropped++
    })
  })
  ok('47 张表的台词行全部原样保留（0 行丢失）', dropped === 0, '丢失 ' + dropped + ' 行')
}

console.log('\n═══ 4. 重名兜底 ═══')
{
  const segs = [{ name: 'A' }, { name: 'A' }, { name: 'B' }, { name: 'A' }]
  util.dedupeSegmentNames(segs)
  ok('同名第 2 次 → A（2）', segs[1].name === 'A（2）', segs[1].name)
  ok('同名第 3 次 → A（3）', segs[3].name === 'A（3）', segs[3].name)
  ok('不同名不受影响', segs[2].name === 'B')
}

console.log('\n═══ 5. 老规则不被破坏 ═══')
{
  const src = ['第1集 归期', '林晚：你真的要走了吗', '第2集 旧账', '顾辞：公司调我去深圳'].join('\n')
  const parts = util.smartSplitScripts(src)
  ok('「第N集」仍然优先按集切', parts.length === 2, String(parts.length))
  ok('第 1 篇包含第 1 集正文', parts[0].content.indexOf('你真的要走了吗') >= 0)
}

console.log('\n═══ 6. 显示层（两行标题 / 三行文件夹名 / 自适应输入框）═══')
{
  const WXSS = fs.readFileSync(path.join(__dirname, 'miniprogram/pages/index/index.wxss'), 'utf8')
  const WXML = fs.readFileSync(path.join(__dirname, 'miniprogram/pages/index/index.wxml'), 'utf8')
  const card = (WXSS.match(/\.idx-card-title\s*\{[\s\S]*?\n\}/) || [''])[0]
  const folder = (WXSS.match(/\.idx-folder-name\s*\{[\s\S]*?\n\}/) || [''])[0]
  ok('卡片标题两行截断', /-webkit-line-clamp:\s*2/.test(card))
  ok('卡片标题不再 nowrap', !/white-space:\s*nowrap/.test(card))
  ok('卡片标题按词断行（不拆 htn）', /word-break:\s*normal/.test(card) && /overflow-wrap:\s*anywhere/.test(card))
  ok('文件夹名三行', /-webkit-line-clamp:\s*3/.test(folder))
  ok('改名用自适应 textarea', /<textarea[\s\S]{0,300}class="idx-dialog-input"/.test(WXML) && /auto-height="\{\{true\}\}"/.test(WXML))
  ok('改名有字数计数', /idx-dialog-count/.test(WXML) && /\/30/.test(WXML))

  const PV = fs.readFileSync(path.join(__dirname, 'miniprogram/pages/preview/preview.js'), 'utf8')
  const PVW = fs.readFileSync(path.join(__dirname, 'miniprogram/pages/preview/preview.wxml'), 'utf8')
  ok('拆分预览提供末行摘要', /last:\s*last/.test(PV))
  ok('预览模板渲染末行', /item\.last/.test(PVW))
}

console.log('\n────────────────────────────')
console.log(`结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exit(1)
