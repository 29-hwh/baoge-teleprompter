/**
 * 台本搜索内核（2026-12-13）
 * ---------------------------------------------------------------------------
 * 只回答一个问题：这一批台本里，哪几篇命中查询串？
 * 不碰 setData、不碰 DOM —— 渲染策略留给页面，方便单测与复用。
 *
 * 四个取舍（都是被「台本过百 + 低端机」逼出来的）
 *
 *   1) 正文只索引前 BODY_MAX 字。
 *      台本再长，前 3000 字也足够判断「这篇里有没有这个角色 / 这句词」；
 *      整篇建索引在 500 篇 × 万字时是十几 MB 的堆，低端机直接闪退。
 *      标题不受这个限制，永远全文参与匹配。
 *
 *   2) 大小写 / 全角 / 不换行空格在索引侧统一归一。
 *      纯中文稿走 toLowerCase 快路径（V8 对无 ASCII 大写的串直接返回原引用，
 *      不复制内存），只有真遇到大写字母或全角字符才逐字符重写。
 *
 *   3) 子序列（模糊）只对标题启用。
 *      标题 ≤40 字，扫一遍可忽略；正文做子序列既慢又全是噪声 ——
 *      任意三个字散落在万字稿里几乎必然命中，等于没筛。
 *
 *   4) 正文索引按需建（懒建）。
 *      标题已经命中的台本，绝不去碰正文；只在标题没中时才建一次并缓存。
 *      平时不搜的用户一分额外内存都不占。
 */

/** 正文参与匹配的最大字数（见取舍 1） */
const BODY_MAX = 3000

/** 子序列（模糊）匹配的最短词长：2 字噪声太大，3 字起才叫「模糊」 */
const FUZZY_MIN = 3

/** 一次查询最多拆几个词：防止有人把一整段话粘进搜索框 */
const MAX_TERMS = 6

/** 需要逐字符归一的字符：ASCII 大写 / 全角区 / 全角空格 / 不换行空格 */
const NEED_FOLD = /[A-Z\uFF01-\uFF5E\u3000\u00A0]/

/**
 * 归一到「可比较」的形态：小写 + 半角。
 * 只做这两件事，不压空白 —— 空白在分词阶段已经处理，正文里的空白不影响 indexOf。
 */
function normalize(s) {
  const t = typeof s === 'string' ? s : String(s == null ? '' : s)
  if (!NEED_FOLD.test(t)) return t.toLowerCase()
  let out = ''
  for (let i = 0; i < t.length; i++) {
    let c = t.charCodeAt(i)
    if (c >= 0xff01 && c <= 0xff5e) c -= 0xfee0
    else if (c === 0x3000 || c === 0x00a0) c = 0x20
    // 注意：全角折叠与转小写必须是两个独立判断。
    // 写成 else if 的话，全角「Ａ」折成 0x41 之后就被跳过，大小写归一失效 ——
    // 输入法开着全角时搜「ＨＴＮ」会搜不到「htn」。
    if (c >= 0x41 && c <= 0x5a) c += 32
    out += String.fromCharCode(c)
  }
  return out
}

/**
 * 查询串 → 词数组（已归一、去重、上限 MAX_TERMS）。
 * 空白分隔，多词之间取「与」：全部命中才算命中（见 matchScript）。
 */
function termsOf(q) {
  const s = normalize(q).trim()
  if (!s) return []
  const parts = s.split(/\s+/)
  const out = []
  const seen = {}
  for (let i = 0; i < parts.length && out.length < MAX_TERMS; i++) {
    const p = parts[i]
    if (!p || seen[p]) continue
    seen[p] = 1
    out.push(p)
  }
  return out
}

/** needle 的字符是否按顺序出现在 hay 里（允许中间夹别的字） */
function isSubseq(needle, hay) {
  let i = 0
  for (let j = 0; j < hay.length && i < needle.length; j++) {
    if (hay.charCodeAt(j) === needle.charCodeAt(i)) i++
  }
  return i === needle.length
}

/**
 * 取（或建）某篇台本的检索条目。
 * 键里带 updatedAt + 正文长度：改过内容一定失效，没改必然命中。
 */
function entryOf(s, cache) {
  const content = s.content || ''
  const key = (s.updatedAt || 0) + '|' + content.length
  let e = cache[s.id]
  if (!e || e.k !== key) {
    e = { k: key, t: normalize(s.title || ''), b: null }
    cache[s.id] = e
  }
  return e
}

/**
 * 纯文本命中（用于文件夹名）。
 *
 * 台本名与正文之外，文件夹名也得参与匹配：用户搜「好运袁甘哥」，
 * 要的是那一整组 47 集，而不是「标题里恰好带这几个字」的零星几篇。
 * 命中组名的处理在页面侧（整组放行），这里只负责判断这个名字中不中。
 */
function matchText(text, terms) {
  if (!terms || !terms.length) return true
  const h = normalize(text || '')
  for (let i = 0; i < terms.length; i++) {
    const t = terms[i]
    if (h.indexOf(t) >= 0) continue
    if (t.length >= FUZZY_MIN && isSubseq(t, h)) continue
    return false
  }
  return true
}

/**
 * 单篇是否命中。
 * 顺序有讲究：标题子串 → 标题子序列 → 正文子串。
 * 越靠前越便宜，也越「像用户想找的东西」。
 */
function matchScript(s, terms, cache) {
  if (!terms || !terms.length) return true
  const e = entryOf(s, cache)
  for (let i = 0; i < terms.length; i++) {
    const t = terms[i]
    if (e.t.indexOf(t) >= 0) continue
    if (t.length >= FUZZY_MIN && isSubseq(t, e.t)) continue
    // 走到这里才碰正文：标题没中的台本，建一次正文索引并缓存
    if (e.b === null) e.b = normalize((s.content || '').slice(0, BODY_MAX))
    if (e.b && e.b.indexOf(t) >= 0) continue
    return false
  }
  return true
}

/**
 * 批量过滤。
 * cache 由调用方持有并复用（跨次搜索命中），条目键是台本 id ——
 * 删掉的台本会留下取不到的残留，所以调用方要定期整体重建（页面里 600 条阈值）。
 */
function filterScripts(list, terms, cache) {
  if (!terms || !terms.length) return list
  const out = []
  for (let i = 0; i < list.length; i++) {
    if (matchScript(list[i], terms, cache)) out.push(list[i])
  }
  return out
}

module.exports = {
  BODY_MAX,
  FUZZY_MIN,
  MAX_TERMS,
  normalize,
  termsOf,
  isSubseq,
  matchText,
  matchScript,
  filterScripts
}
