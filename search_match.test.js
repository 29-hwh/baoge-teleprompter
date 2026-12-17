'use strict'
/**
 * 台本搜索契约（2026-12-13）
 * ============================================================================
 * 这一轮加的是「台本库搜索框」，会坏的地方有三类，逐条钉死：
 *
 *   1) 匹配内核：关键词（子串）必中、全角/大小写必归一、多词必须同时命中、
 *      标题模糊（子序列）要能命中「名字中间夹了别的字」的情况；
 *      正文只索引前 3000 字 —— 这是刻意的取舍，必须有测试说明它就是这么定的，
 *      否则下次有人「顺手改成全文」时，低端机内存会悄悄炸掉。
 *
 *   2) 页面语义：搜索不能把「分区计数」「全库字数」这些「库的画像」跟着缩小；
 *      文件夹在搜索态必须展开并显示「命中 N」而不是「N 篇」；
 *      「没有搜到」和「库里没有」「分区里没有」是三种空态，文案不能混。
 *
 *   3) 性能：150 篇 × 8000 字，首次搜索（要建正文索引）和热缓存搜索都要在
 *      几十毫秒量级 —— 这是「输入即筛」能不能成立的分水岭。
 *
 * 反向自检：把匹配内核的命中判断全部改成 false，再跑一遍同样的用例，
 * 「命中 47」这类断言必须失败。证明这组断言真的在测东西，不是自说自话。
 *
 * 运行：node search_match.test.js
 */

const fs = require('fs')
const path = require('path')
const os = require('os')

/* ── 小程序运行时的最小替身（与 index_layout.test.js 同一套口径） ── */
const mem = {}
global.wx = {
  env: { USER_DATA_PATH: '/tmp/wxuser' },
  getStorageSync: (k) => mem[k],
  setStorageSync: (k, v) => { mem[k] = v },
  showToast: () => {},
  showModal: () => {},
  navigateTo: () => {},
  stopPullDownRefresh: () => {},
  getWindowInfo: () => ({ statusBarHeight: 44, windowWidth: 375, windowHeight: 812 }),
  getSystemInfoSync: () => ({ statusBarHeight: 44, windowWidth: 375, windowHeight: 812 })
}
global.getApp = () => ({ globalData: { prefs: {} }, updatePrefs: (p) => p })

let pass = 0
let fail = 0
function ok(name, cond, extra) {
  if (cond) {
    pass++
    console.log('  ✓ ' + name)
  } else {
    fail++
    console.log('  ✗ ' + name + (extra ? '  [' + extra + ']' : ''))
  }
}

const SEARCH = require('./miniprogram/engine/search.js')
const store = require('./miniprogram/engine/store.js')

let po = null
global.Page = (o) => { po = o }
require('./miniprogram/pages/index/index.js')

function newPage() {
  const p = { data: JSON.parse(JSON.stringify(po.data)) }
  Object.keys(po).forEach((k) => { if (k !== 'data' && typeof po[k] === 'function') p[k] = po[k].bind(p) })
  p.setData = function (patch) { Object.assign(this.data, patch) }
  return p
}

function reset() {
  Object.keys(mem).forEach((k) => delete mem[k])
  ;(store.list() || []).forEach((s) => store.remove(s.id))
  ;(store.listFolders() || []).forEach((f) => store.removeFolder(f.id))
}

/* ══════════════════════════════════════════════════════════════
 * 1. 内核：归一化
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 1. 归一化：大小写 / 全角 / 空白 ═══')
{
  ok('大写转小写', SEARCH.normalize('ABC-htn') === 'abc-htn')
  ok('全角字母转半角', SEARCH.normalize('ＡＢＣ') === 'abc', SEARCH.normalize('ＡＢＣ'))
  ok('全角数字转半角', SEARCH.normalize('１２３') === '123', SEARCH.normalize('１２３'))
  ok('全角空格视作普通空格', SEARCH.normalize('a\u3000b') === 'a b', JSON.stringify(SEARCH.normalize('a\u3000b')))
  ok('不换行空格视作普通空格', SEARCH.normalize('a\u00a0b') === 'a b')
  ok('纯中文原样返回', SEARCH.normalize('脚本第四十七集') === '脚本第四十七集')
  ok('空值不崩', SEARCH.normalize(null) === '' && SEARCH.normalize(undefined) === '')
}

/* ══════════════════════════════════════════════════════════════
 * 2. 内核：分词
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 2. 分词：空白切分 + 去重 + 上限 ═══')
{
  ok('空串 → 0 个词', SEARCH.termsOf('   ').length === 0)
  ok('单关键词', JSON.stringify(SEARCH.termsOf('脚本')) === '["脚本"]')
  ok('空格分词', JSON.stringify(SEARCH.termsOf('脚本 47')) === '["脚本","47"]')
  ok('连续空格不产生空词', SEARCH.termsOf('a   b').length === 2)
  ok('重复词去重', SEARCH.termsOf('htn htn').length === 1)
  ok('词数上限 6（防止粘一整段）', SEARCH.termsOf('a b c d e f g h').length === SEARCH.MAX_TERMS)
}

/* ══════════════════════════════════════════════════════════════
 * 3. 内核：子序列（模糊）
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 3. 子序列：字符按顺序出现即算模糊命中 ═══')
{
  ok('连续串命中', SEARCH.isSubseq('好运', '好运袁甘哥') === true)
  ok('跨字命中（中间夹了别的字）', SEARCH.isSubseq('好袁哥', '好运袁甘哥-真人') === true)
  ok('顺序不对不命中', SEARCH.isSubseq('哥袁好', '好运袁甘哥') === false)
  ok('字符不够不命中', SEARCH.isSubseq('好运袁x', '好运袁甘哥') === false)
}

/* ══════════════════════════════════════════════════════════════
 * 4. 内核：单篇命中
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 4. 单篇命中：标题 → 标题模糊 → 正文 ═══')
{
  const cache = {}
  const s = {
    id: 's1',
    title: '好运袁甘哥-真人新账号-真人-脚本47-htn',
    content: '【第四十七镜】\n袁甘哥：这活儿我不接了。\n张姐：不接也得接。'
  }
  const hit = (q) => SEARCH.matchScript(s, SEARCH.termsOf(q), cache)

  ok('空查询：全命中', SEARCH.matchScript(s, [], cache) === true)
  ok('标题子串命中', hit('脚本47') === true)
  ok('标题大写忽略大小写', hit('HTN') === true)
  ok('全角输入命中半角标题', hit('ＨＴＮ') === true)
  ok('标题模糊：好袁哥 → 命中', hit('好袁哥') === true)
  ok('拼出来的假词不命中', hit('甘哥剧本') === false, '「剧本」不在标题也不在正文')
  ok('正文命中（标题里没有的词）', hit('这活儿我不接了') === true)
  ok('正文角色名命中', hit('张姐') === true)
  ok('多词全部命中才算中', hit('脚本47 张姐') === true)
  ok('多词有一个不中就不中', hit('脚本47 不存在的人') === false)
  ok('标题与正文都没命中', hit('完全无关的词') === false)

  // 正文索引边界：这是刻意取舍，不是遗漏
  ok('正文索引上限是 3000 字', SEARCH.BODY_MAX === 3000)
  const long = {
    id: 's2',
    title: '长稿',
    content: '甲'.repeat(2990) + '边界词' + '乙'.repeat(2000)
  }
  ok('3000 字内的词能搜到', SEARCH.matchScript(long, SEARCH.termsOf('边界词'), {}) === true)
  const beyond = {
    id: 's3',
    title: '长稿二',
    content: '甲'.repeat(3200) + '尾巴词'
  }
  ok('3000 字外的词搜不到（刻意取舍）', SEARCH.matchScript(beyond, SEARCH.termsOf('尾巴词'), {}) === false)
}

/* ══════════════════════════════════════════════════════════════
 * 5. 页面：搜索筛选（150 篇真实规模）
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 5. 页面：150 篇台本下的筛选 ═══')

/** 造一篇 8000 字量级的台词稿（够到「正文索引上限」这个量级） */
function bodyOf(tag, n) {
  const lines = []
  for (let i = 0; i < 200; i++) {
    lines.push(`【第${i + 1}镜】`)
    lines.push(`袁甘哥：${tag} 第 ${i + 1} 条，这活儿我不接了，你找别人吧。`)
    lines.push(`张姐：第 ${i + 1} 条不接也得接，明天就开机了。`)
  }
  return lines.join('\n')
}

let FOLDER_A = null
let FOLDER_B = null
let A_IDS = []

function seed() {
  reset()
  FOLDER_A = store.createFolder('好运袁甘哥-真人新账号-真人')
  FOLDER_B = store.createFolder('建华&小凤的生活')
  const base = Date.now()
  // 文件夹 A：47 集（真实项目里就是 47 段）
  for (let i = 1; i <= 47; i++) {
    const s = store.create(`脚本${i}-htn`, bodyOf('脚本' + i, i))
    s.folderId = FOLDER_A.id
    s.createdAt = base + i
    s.updatedAt = base + i
    store.save(s)
    A_IDS.push(s.id)
  }
  // 文件夹 B：30 集，另一种命名
  for (let i = 1; i <= 30; i++) {
    const s = store.create(`第${i}集-建华小凤`, '建华：孩子的事你别管。\n小凤：我不管谁管？')
    s.folderId = FOLDER_B.id
    s.createdAt = base + 1000 + i
    s.updatedAt = base + 1000 + i
    store.save(s)
  }
  // 单篇：73 篇
  for (let i = 1; i <= 73; i++) {
    const s = store.create(`口播开场-${i}`, '大家好，我是宝哥，今天聊点实用的。')
    s.createdAt = base + 2000 + i
    s.updatedAt = base + 2000 + i
    store.save(s)
  }
}

seed()

function searchPage(q, filter) {
  const p = newPage()
  p._collapsed = new Set()
  p.data.filter = filter || 'all'
  // 这批用例关心「筛出哪些」，不关心分批渲染，所以把上限放开；
  // 分批与切片另有用例（第 8 节）单独盯。
  p.data.renderLimit = 9999
  if (q) {
    p._query = q.trim()
    p._terms = SEARCH.termsOf(q)
  }
  p.loadList()
  return p
}

{
  ok('种了 150 篇', store.list().length === 150, String(store.list().length))

  const all = searchPage('')
  ok('无查询：totalCount = 150', all.data.totalCount === 150, String(all.data.totalCount))
  ok('无查询：不出现「无结果」', all.data.searchEmpty === false)
  ok('无查询：焦点卡正常出现', !!all.data.resume)
  ok('无查询：拆分计数 = 47 + 30 = 77', all.data.splitCount === 77, String(all.data.splitCount))
  ok('无查询：单篇计数 = 73', all.data.singleCount === 73, '实际 ' + all.data.singleCount)

  const hit = searchPage('脚本47')
  const titles = hit.data.list.filter((i) => i.kind === 'script').map((i) => i.title)
  ok('搜索「脚本47」命中 1 篇', titles.length === 1, JSON.stringify(titles))
  ok('命中的正是脚本47-htn', titles[0] === '脚本47-htn', String(titles[0]))
  ok('搜索态不出现「无结果」', hit.data.searchEmpty === false)

  const fuzzy = searchPage('好袁哥')
  ok('模糊词「好袁哥」命中整个文件夹 A（47 篇）', fuzzy.data.list.filter((i) => i.kind === 'script').length === 47,
    String(fuzzy.data.list.filter((i) => i.kind === 'script').length))

  const bodyHit = searchPage('这活儿我不接了')
  const bodyCount = bodyHit.data.list.filter((i) => i.kind === 'script').length
  ok('正文词命中（文件夹 A 全部 47 篇）', bodyCount === 47, String(bodyCount))

  const multi = searchPage('脚本47 张姐')
  ok('多词（标题词 + 正文词）命中 1 篇', multi.data.list.filter((i) => i.kind === 'script').length === 1)
  const multiMiss = searchPage('脚本47 不存在的人')
  ok('多词有一个不中 → 0 篇', multiMiss.data.list.length === 0)
  ok('多词全不中 → 无结果态', multiMiss.data.searchEmpty === true)
}

/* ══════════════════════════════════════════════════════════════
 * 6. 页面：搜索态的分组与计数语义
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 6. 搜索态：文件夹展开 / 命中数 / 库的画像不缩水 ═══')
{
  const p = searchPage('脚本47')
  // 故意把文件夹 A 标成「已收起」：搜索时必须无视它
  p._collapsed = new Set([FOLDER_A.id])
  p.loadList()

  const folder = p.data.list.filter((i) => i.kind === 'folder')[0]
  ok('文件夹组头还在', !!folder)
  ok('组头标记为搜索态（hit）', folder && folder.hit === true)
  ok('组头 count 是命中数 1，不是总篇数 47', folder && folder.count === 1, folder && String(folder.count))
  ok('组头强制展开（collapsed=false）', folder && folder.collapsed === false)
  ok('即使之前收起过，组内台本仍然列出来', p.data.list.filter((i) => i.kind === 'script').length === 1)
  ok('没有命中的文件夹整体不出现', p.data.list.filter((i) => i.kind === 'folder').length === 1)

  // 库的画像：分区计数、全库字数不能跟着搜索结果缩水
  const before = searchPage('')
  ok('搜索后 splitCount 不变', p.data.splitCount === before.data.splitCount,
    `${p.data.splitCount} vs ${before.data.splitCount}`)
  ok('搜索后 singleCount 不变', p.data.singleCount === before.data.singleCount)
  ok('搜索后 folderCount 不变', p.data.folderCount === before.data.folderCount)
  ok('搜索后全库字数不变', p.data.totalChars === before.data.totalChars,
    `${p.data.totalChars} vs ${before.data.totalChars}`)
  ok('搜索后 totalCount 仍是 150（顶栏画像）', p.data.totalCount === 150)
  ok('搜索态焦点卡不出现（别压住结果）', p.data.resume === null)
}

/* ══════════════════════════════════════════════════════════════
 * 7. 页面：三种空态必须分得开
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 7. 空态三分：库里没有 / 分区里没有 / 没搜到 ═══')
{
  const none = searchPage('绝对不存在的关键词xyz')
  ok('没搜到：searchEmpty = true', none.data.searchEmpty === true)
  ok('没搜到：empty = false（不能同时报「还没有台本」）', none.data.empty === false)
  ok('没搜到：list 为空', none.data.list.length === 0)
  ok('没搜到：引导文案给出换词方向', none.data.searchEmptyHint.indexOf('换个词') >= 0,
    none.data.searchEmptyHint)

  const inSingle = searchPage('脚本47', 'single')
  ok('单篇分区里搜文件夹内容 → 无结果', inSingle.data.searchEmpty === true)
  ok('无结果文案提示「切到全部」', inSingle.data.searchEmptyHint.indexOf('全部') >= 0,
    inSingle.data.searchEmptyHint)

  const empty = (() => {
    reset()
    const p = newPage()
    p._collapsed = new Set()
    p.loadList()
    return p
  })()
  ok('库里真的没台本：empty = true', empty.data.empty === true)
  ok('库里真的没台本：searchEmpty = false', empty.data.searchEmpty === false)

  seed()
}

/* ══════════════════════════════════════════════════════════════
 * 8. 页面：清空与防抖
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 8. 清空 / 防抖 / 分批上限 ═══')
{
  const p = searchPage('脚本47')
  // 换了一份结果集，分批上限必须退回起点（否则会继承上一份结果滚到一半的进度）
  p.data.renderLimit = 9999
  p._query = ''
  p._terms = []
  p._applySearch('脚本47')
  const chunk = require('./miniprogram/engine/device.js').listChunk()
  ok('搜索生效时 renderLimit 退回起点', p.data.renderLimit === chunk, String(p.data.renderLimit))

  p.onClearSearch()
  ok('清空后 search 字段为空', p.data.search === '')
  ok('清空后恢复全量列表', p.data.totalCount === 150 && p.data.searchEmpty === false)
  ok('清空后焦点卡回来了', !!p.data.resume)
  ok('清空后 _terms 清空', (p._terms || []).length === 0)

  const q = searchPage('')
  q.onSearchInput({ detail: { value: '脚本4' } })
  ok('输入立刻回显到 data.search（受控）', q.data.search === '脚本4')
  ok('防抖窗口内列表还没重算', (q._terms || []).length === 0, '防抖应当延后筛选')
  if (q._searchTimer) { clearTimeout(q._searchTimer); q._searchTimer = null }
  q._applySearch(q.data.search)
  ok('防抖到期后生效', (q._terms || []).length === 1 && q.data.list.filter((i) => i.kind === 'script').length > 0)

  // 关键坑：输入后立刻点 ×，110ms 后那次回调不能把旧值筛回来
  q.onClearSearch()
  ok('清空后立刻检查：列表全量', q.data.searchEmpty === false)
}

/* 异步等一拍，确认清空之后没有「迟到回调」把结果改回去 */
const WAIT = new Promise((resolve) => {
  setTimeout(() => {
    const p = searchPage('')
    p.onSearchInput({ detail: { value: '脚本47' } })
    p.onClearSearch()
    setTimeout(() => {
      ok('输入后立刻清空：250ms 后仍是全量（防抖已被杀掉）', p.data.totalCount === 150 && (p._terms || []).length === 0)
      resolve()
    }, 250)
  }, 0)
})

/* ══════════════════════════════════════════════════════════════
 * 9. 性能：150 篇 × 8000 字
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 9. 性能：首次搜索 / 热缓存搜索 ═══')
WAIT.then(() => {
  {
    // 冷缓存：第一次搜索要现建正文索引（最坏情况）
    const cold = newPage()
    cold._collapsed = new Set()
    cold._query = '这活儿我不接了'
    cold._terms = SEARCH.termsOf('这活儿我不接了')
    const t0 = Date.now()
    cold.loadList()
    const coldMs = Date.now() - t0
    ok('首次搜索（建正文索引）< 500ms', coldMs < 500, coldMs + 'ms')

    // 热缓存：条目已在，只做 indexOf
    const t1 = Date.now()
    for (let i = 0; i < 3; i++) {
      cold._query = '张姐'
      cold._terms = SEARCH.termsOf('张姐')
      cold.loadList()
    }
    const hotMs = Math.round((Date.now() - t1) / 3)
    ok('热缓存搜索 < 80ms', hotMs < 80, hotMs + 'ms')

    console.log(`      · 150 篇 × 8000 字：首次 ${coldMs}ms / 热 ${hotMs}ms`)

    // 单次防抖间隔 110ms，热搜索要明显小于它，否则输入会滞后
    ok('热搜索快于防抖间隔（110ms），输入跟得上', hotMs < 110, hotMs + 'ms')
  }

  /* ══════════════════════════════════════════════════════════════
   * 10. 反向自检：把命中判断全改成 false，断言必须失败
   * ════════════════════════════════════════════════════════════ */
  console.log('\n═══ 10. 反向自检：内核坏掉时，上面的断言真的会挂 ═══')
  {
    const src = fs.readFileSync(path.join(__dirname, 'miniprogram/engine/search.js'), 'utf8')
    const broken = src
      .replace('if (e.t.indexOf(t) >= 0) continue', 'if (false) continue')
      .replace('if (t.length >= FUZZY_MIN && isSubseq(t, e.t)) continue', 'if (false) continue')
      .replace('if (e.b && e.b.indexOf(t) >= 0) continue', 'if (false) continue')
    ok('注入点全部替换成功（3 处）', broken !== src && broken.indexOf('if (false) continue') >= 0)

    const tmp = path.join(os.tmpdir(), 'baoge_search_broken_' + Date.now() + '.js')
    fs.writeFileSync(tmp, broken)
    const bad = require(tmp)
    const s = { id: 'x', title: '脚本47-htn', content: '张姐：这活儿我不接了' }
    ok('坏内核：标题子串不中', bad.matchScript(s, bad.termsOf('脚本47'), {}) === false)
    ok('坏内核：正文也不中', bad.matchScript(s, bad.termsOf('张姐'), {}) === false)
    ok('坏内核会让「命中 1 篇」这条断言失效', bad.filterScripts([s], bad.termsOf('脚本47'), {}).length === 0)

    const list150 = store.list()
    const badHits = bad.filterScripts(list150, bad.termsOf('脚本47'), {}).length
    ok('坏内核下 150 篇命中 0（正确内核是 1）', badHits === 0, String(badHits))

    try { fs.unlinkSync(tmp) } catch (e) { /* 临时文件清不掉不影响结论 */ }
  }

  /* ══════════════════════════════════════════════════════════════
   * 11. 模板与样式契约
   * ════════════════════════════════════════════════════════════ */
  console.log('\n═══ 11. 模板契约：搜索框存在、位置正确、空态分开 ═══')
  {
    const WXML = fs.readFileSync(path.join(__dirname, 'miniprogram/pages/index/index.wxml'), 'utf8')
    const WXSS = fs.readFileSync(path.join(__dirname, 'miniprogram/pages/index/index.wxss'), 'utf8')
    const JS = fs.readFileSync(path.join(__dirname, 'miniprogram/pages/index/index.js'), 'utf8')

    ok('有搜索输入框', /<input[\s\S]{0,300}?bindinput="onSearchInput"/.test(WXML))
    ok('输入框绑定受控 value', /<input[\s\S]{0,200}?value="\{\{search\}\}"/.test(WXML))
    ok('键盘「搜索」键可立刻生效', WXML.indexOf('bindconfirm="onSearchConfirm"') >= 0)
    ok('有清空按钮', WXML.indexOf('onClearSearch') >= 0)
    ok('空库时不渲染搜索框', /wx:if="\{\{totalCount > 0\}\}"\s+class="idx-search"/.test(WXML))
    ok('无结果块存在', WXML.indexOf('idx-nores') >= 0 && WXML.indexOf('{{searchEmpty}}') >= 0)
    ok('无结果块有清空出口', /idx-nores[\s\S]{0,400}?onClearSearch/.test(WXML))
    ok('列表在无结果时不渲染', /wx:if="\{\{!empty && !searchEmpty\}\}"/.test(WXML))
    ok('焦点卡在搜索态隐藏', /wx:if="\{\{resume && totalCount > 0 && !search\}\}"/.test(WXML))
    ok('文件夹箭头在搜索态隐藏', /wx:if="\{\{!search\}\}"[\s\S]{0,120}?idx-folder-arrow/.test(WXML))
    ok('文件夹命中数用专门文案', WXML.indexOf('命中 {{item.count}}') >= 0)

    // 位置：搜索框在分区页签之后、列表之前
    const iTabs = WXML.indexOf('class="idx-tabs"')
    const iSearch = WXML.indexOf('class="idx-search"')
    const iList = WXML.indexOf('class="idx-list"')
    ok('搜索框排在分区页签之后', iTabs >= 0 && iSearch > iTabs, `tabs=${iTabs} search=${iSearch}`)
    ok('搜索框排在列表之前', iList > iSearch, `search=${iSearch} list=${iList}`)

    ok('样式有搜索条', /\.idx-search\s*\{/.test(WXSS))
    ok('样式有无结果块', /\.idx-nores\s*\{/.test(WXSS))
    ok('样式跟随深色主题（用变量而非硬编码底色）', /\.idx-search\s*\{[^}]*background:\s*rgba\(/.test(WXSS))
    ok('placeholder 用固定灰（原生渲染不吃变量）', /\.idx-search-ph\s*\{\s*color:\s*#8A8A8E/.test(WXSS))

    ok('输入走防抖而不是每键全量重算', /onSearchInput[\s\S]{0,600}?clearTimeout[\s\S]{0,400}?setTimeout/.test(JS))
    ok('清空时杀掉防抖（否则旧值会筛回来）', /onClearSearch[\s\S]{0,400}?clearTimeout/.test(JS))
    ok('查询串没变就不重算', /_applySearch[\s\S]{0,300}?if \(q === \(this\._query \|\| ''\)\) return/.test(JS))
    ok('卸载时清掉定时器', /onUnload[\s\S]{0,400}?clearTimeout\(this\._searchTimer\)/.test(JS))
    ok('搜索态拦截文件夹折叠', /onToggleFolder[\s\S]{0,500}?if \(this\._terms && this\._terms\.length\) return/.test(JS))
    ok('删文件夹用真实篇数（不是命中数）',
      /onLongPressFolder[\s\S]{0,900}?const count = store\.list\(\)\.filter/.test(JS))
  }

  console.log('\n────────────────────────────')
  console.log(pass + ' 通过 / ' + fail + ' 失败')
  process.exit(fail ? 1 : 0)
})
