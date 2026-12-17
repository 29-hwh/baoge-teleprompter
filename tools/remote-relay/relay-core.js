/**
 * 双机遥控 · 中继核心（纯逻辑，无依赖）
 * ============================================================================
 * 单独抽出来的原因：房间、限流、路由这些规则**必须能单测**。
 * 塞在 server.js 里就得起服务才能测，慢且脆。
 *
 * 设计原则
 *   1) 服务器不保存任何台本内容，只转发 1 字节按键码 —— 台账上没有隐私；
 *   2) 不做持久化：进程重启，房间全丢，主机重新连一下即可；
 *   3) 房间号就是唯一凭证。主机生成、遥控机输入，服务端不认识用户。
 */
'use strict'

/**
 * 去掉了 I / O / 0 / 1 —— 投影、手写、口述时最容易认错的四个字符。
 * 32 个字符，8 位 = 32^8 ≈ 1.1 万亿种组合。
 * （2026-11-26 从 6 位提到 8 位：服务端没有按 IP 限制「猜房」次数，
 *  6 位的空间在长期被扫的情况下不够安心，8 位几乎不可能撞上。）
 */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const ROOM_MIN = 4
const ROOM_MAX = 8
const DEFAULT_ROOM_LEN = 8

/** 一个房间最多允许几台遥控机（多人协作时有上限，防止被刷） */
const MAX_REMOTES = 3
/**
 * 单条消息最大字节数。
 * 按键包只有几十字节，但「画面镜像」的 state 包会带当前 ±7 行的台词窗口，
 * 实测 1.2–2KB，所以上限放到 4KB；再大就一定是有人在乱发。
 */
const MAX_MSG_BYTES = 4096
/** state 里最多允许带多少行（镜像窗口） */
const MAX_STATE_LINES = 24
/** 单行文本最多多少字符（超了截断，不整包丢弃） */
const MAX_LINE_CHARS = 120
/** 限流：每个连接每秒最多 30 条。正常手速 < 10 条/秒，30 是防脚本的 */
const RATE_WINDOW_MS = 1000
const RATE_MAX = 30
/** 同一个键在服务端也做一次去重窗口，避免网络抖动导致的重复包 */
const KEY_DEDUPE_MS = 40

/** 合法的按键码（与 miniprogram/engine/remote.js 的 KEYS 保持一致） */
const KEYS = {
  PLAY_PAUSE: 0x01,
  SPEED_UP: 0x02,
  SPEED_DOWN: 0x03,
  BACK: 0x04,
  FORWARD: 0x05,
  TOP: 0x06,
  NEXT_SCRIPT: 0x07,
  /** 镜像：拍镜像玻璃时，人站在玻璃另一侧念稿，画面要反过来才对 */
  MIRROR: 0x08
}
const KEY_SET = new Set(Object.keys(KEYS).map((k) => KEYS[k]))

/** 房间号规范化：大写、只留字母数字。失败返回 null */
function normalizeRoom(raw) {
  if (typeof raw !== 'string') return null
  const s = raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
  if (s.length < ROOM_MIN || s.length > ROOM_MAX) return null
  return s
}

/** 生成房间号。用 crypto 有就用，没有退回 Math.random（只影响可预测性，不影响功能） */
function genRoom(len) {
  const n = len || DEFAULT_ROOM_LEN
  let out = ''
  let rnd = null
  try {
    rnd = require('crypto').randomBytes(n)
  } catch (e) {
    rnd = null
  }
  for (let i = 0; i < n; i++) {
    const v = rnd ? rnd[i] : Math.floor(Math.random() * 256)
    out += ALPHABET[v % ALPHABET.length]
  }
  return out
}

/**
 * 解析「加入房间」的目标。两种写法都支持：
 *   /ws?room=ABC123&role=host      自建反代 / 遥控网页用
 *   /ws/ABC123/host                微信云托管 connectContainer 用
 *
 * 为什么要有第二种：connectContainer({path}) 在部分基础库上不透传 `?` 之后的内容，
 * 路径段最稳；服务端两种都认，客户端就不用赌基础库版本。
 *
 * @param {string} pathname
 * @param {object|URLSearchParams} params
 * @returns {{room: string|null, role: 'host'|'remote'|null}}
 */
function parseJoin(pathname, params) {
  const path = String(pathname || '')
  const m = path.match(/^\/ws\/([A-Za-z0-9]{4,8})\/(host|remote)\/?$/)
  if (m) return { room: normalizeRoom(m[1]), role: m[2] }

  const get = (k) => {
    if (!params) return ''
    if (typeof params.get === 'function') return params.get(k) || ''
    return params[k] || ''
  }
  const role = get('role') === 'host' ? 'host' : get('role') === 'remote' ? 'remote' : null
  return { room: normalizeRoom(get('room')), role }
}

/**
 * 校验客户端消息。
 * 返回 { ok, key } 或 { ok:false, code }，永不抛异常 —— 服务端不能被一条脏包打挂。
 */
function clampNum(v, lo, hi) {
  const n = Number(v)
  if (!isFinite(n)) return null
  return Math.max(lo, Math.min(hi, n))
}

function parseMessage(raw, byteLength) {
  const size = typeof byteLength === 'number' ? byteLength : Buffer.byteLength(String(raw || ''), 'utf8')
  if (size > MAX_MSG_BYTES) return { ok: false, code: 'E_TOO_LARGE' }
  let msg = raw
  if (typeof raw === 'string' || Buffer.isBuffer(raw)) {
    try {
      msg = JSON.parse(raw.toString())
    } catch (e) {
      return { ok: false, code: 'E_BAD_JSON' }
    }
  }
  if (!msg || typeof msg !== 'object') return { ok: false, code: 'E_BAD_JSON' }
  if (msg.t === 'ping') return { ok: true, control: 'ping' }

  if (msg.t === 'key') {
    const k = msg.k
    if (!Number.isInteger(k) || !KEY_SET.has(k)) return { ok: false, code: 'E_BAD_KEY' }
    return { ok: true, kind: 'key', key: k }
  }

  /*
   * state：提词机 → 遥控机，用来「看见」对端在念哪一行。
   * 只收结构化字段，不收任意 HTML/富文本 —— 遥控页是自己渲染的，
   * 永远不会执行对端传来的东西。
   */
  if (msg.t === 'state') {
    const p = clampNum(msg.p, 0, 1)
    const st = msg.s
    if (p === null) return { ok: false, code: 'E_BAD_STATE' }
    if (['play', 'pause', 'stop'].indexOf(st) < 0) return { ok: false, code: 'E_BAD_STATE' }
    const w = Array.isArray(msg.w) ? msg.w.slice(0, MAX_STATE_LINES) : []
    const lines = w.map((x) => String(x == null ? '' : x).slice(0, MAX_LINE_CHARS))
    const f = Math.max(0, Math.min(lines.length - 1, Number.isFinite(msg.f) ? Math.round(msg.f) : 0))
    return { ok: true, kind: 'state', state: { s: st, p, f, w: lines } }
  }

  /*
   * seek：遥控机 → 提词机。
   * p = 绝对进度 0–1；d = 相对行数（拖拽用，正数往前）。
   * 两个都缺就拒绝，避免「收到一条空 seek，白跳一次」。
   */
  if (msg.t === 'seek') {
    const p = msg.p === undefined ? null : clampNum(msg.p, 0, 1)
    const d = msg.d === undefined ? null : clampNum(msg.d, -200, 200)
    if (p === null && d === null) return { ok: false, code: 'E_BAD_SEEK' }
    return { ok: true, kind: 'seek', seek: { p, d } }
  }

  return { ok: false, code: 'E_BAD_TYPE' }
}

/**
 * 房间注册表。只管「谁在哪个房间、这条消息该发给谁」，
 * 不碰 socket 本身 —— 所以可以直接在 node 里跑测试。
 */
function createRegistry(opts) {
  const o = opts || {}
  const clock = o.now || Date.now
  const rooms = new Map() // room -> { host:string|null, remotes:Set<string>, touchedAt:number }
  const buckets = new Map() // id -> { at, count }
  const lastKey = new Map() // `${id}` -> { k, at }

  function room(roomCode) {
    let r = rooms.get(roomCode)
    if (!r) {
      r = { host: null, remotes: new Set(), touchedAt: clock() }
      rooms.set(roomCode, r)
    }
    return r
  }

  /** 有人的房间列表（仅用于 /healthz 的计数，不暴露房间号） */
  function stats() {
    let hosts = 0
    let remotes = 0
    rooms.forEach((r) => {
      if (r.host) hosts++
      remotes += r.remotes.size
    })
    return { rooms: rooms.size, hosts, remotes }
  }

  /**
   * 加入房间。
   * role: 'host' | 'remote'
   * 返回 { ok, code?, targets? }，targets 是「需要收到 peer 事件」的其他连接 id。
   */
  function join(roomCode, role, id) {
    const code = normalizeRoom(roomCode)
    if (!code) return { ok: false, code: 'E_BAD_ROOM' }
    if (role !== 'host' && role !== 'remote') return { ok: false, code: 'E_BAD_ROLE' }
    const r = room(code)
    if (role === 'host') {
      // 同一房间只允许一台主机：否则两台提词机抢遥控，按键会乱
      if (r.host && r.host !== id) return { ok: false, code: 'E_HOST_TAKEN' }
      r.host = id
    } else {
      if (r.remotes.size >= MAX_REMOTES) return { ok: false, code: 'E_ROOM_FULL' }
      r.remotes.add(id)
    }
    r.touchedAt = clock()
    const targets = []
    if (r.host && r.host !== id) targets.push(r.host)
    r.remotes.forEach((x) => {
      if (x !== id) targets.push(x)
    })
    return { ok: true, room: code, targets, role }
  }

  /** 离开。返回还需要通知谁 */
  function leave(roomCode, id) {
    // 连接级的限流/去重状态必须跟着连接一起删。
    // 这两个 Map 以连接 id 为键，只在 route/_allow 里懒创建 —— 如果离开时不清理，
    // 进程跑几天就会攒下几万条永远用不到的记录（每次断线重连都换新 id）。
    buckets.delete(id)
    lastKey.delete(id)

    const code = normalizeRoom(roomCode)
    if (!code) return { targets: [] }
    const r = rooms.get(code)
    if (!r) return { targets: [] }
    if (r.host === id) r.host = null
    r.remotes.delete(id)
    r.touchedAt = clock()
    const targets = []
    if (r.host) targets.push(r.host)
    r.remotes.forEach((x) => targets.push(x))
    if (!r.host && r.remotes.size === 0) rooms.delete(code)
    return { targets }
  }

  /**
   * 路由一条按键。
   * 只允许 remote → host：主机自己发按键没有意义（等于本地重复触发一次）。
   */
  function route(roomCode, fromId, key) {
    const code = normalizeRoom(roomCode)
    if (!code) return { ok: false, code: 'E_BAD_ROOM' }
    const r = rooms.get(code)
    if (!r) return { ok: false, code: 'E_NO_ROOM' }
    if (!r.remotes.has(fromId)) return { ok: false, code: 'E_NOT_REMOTE' }
    if (!r.host) return { ok: false, code: 'E_NO_HOST' }
    if (!KEY_SET.has(key)) return { ok: false, code: 'E_BAD_KEY' }

    // 限流
    const now = clock()
    const b = buckets.get(fromId) || { at: now, count: 0 }
    if (now - b.at > RATE_WINDOW_MS) {
      b.at = now
      b.count = 0
    }
    b.count++
    buckets.set(fromId, b)
    if (b.count > RATE_MAX) return { ok: false, code: 'E_RATE' }

    // 去重：同一个键 40ms 内重复到达，直接吞掉（网络重发，不是用户又按了一次）
    const lk = lastKey.get(fromId)
    if (lk && lk.k === key && now - lk.at < KEY_DEDUPE_MS) return { ok: false, code: 'E_DUPLICATE' }
    lastKey.set(fromId, { k: key, at: now })

    r.touchedAt = now
    return { ok: true, targets: [r.host] }
  }

  /**
   * 画面状态：只允许主机发，广播给房里所有遥控机。
   * 主机每 200ms 最多发一次（由小程序侧节流），服务端再按连接限流兜一层。
   */
  function relayState(roomCode, fromId, state) {
    const code = normalizeRoom(roomCode)
    if (!code) return { ok: false, code: 'E_BAD_ROOM' }
    const r = rooms.get(code)
    if (!r || r.host !== fromId) return { ok: false, code: 'E_NOT_HOST' }
    if (!r.remotes.size) return { ok: false, code: 'E_NO_REMOTE' }
    if (!_allow(fromId)) return { ok: false, code: 'E_RATE' }
    r.touchedAt = clock()
    return { ok: true, targets: Array.from(r.remotes), state }
  }

  /** 遥控机拖拽/点进度：只允许遥控机发，发给主机 */
  function relaySeek(roomCode, fromId, seek) {
    const code = normalizeRoom(roomCode)
    if (!code) return { ok: false, code: 'E_BAD_ROOM' }
    const r = rooms.get(code)
    if (!r) return { ok: false, code: 'E_NO_ROOM' }
    if (!r.remotes.has(fromId)) return { ok: false, code: 'E_NOT_REMOTE' }
    if (!r.host) return { ok: false, code: 'E_NO_HOST' }
    if (!_allow(fromId)) return { ok: false, code: 'E_RATE' }
    r.touchedAt = clock()
    return { ok: true, targets: [r.host], seek }
  }

  /** 每连接的令牌桶（key / state / seek 共用，避免三个入口各刷一套） */
  function _allow(id) {
    const now = clock()
    const b = buckets.get(id) || { at: now, count: 0 }
    if (now - b.at > RATE_WINDOW_MS) {
      b.at = now
      b.count = 0
    }
    b.count++
    buckets.set(id, b)
    return b.count <= RATE_MAX
  }

  /** 回收空闲房间（进程长期运行必备，否则 Map 只增不减） */
  function sweep(idleMs) {
    const limit = typeof idleMs === 'number' ? idleMs : 6 * 3600 * 1000
    const now = clock()
    const dropped = []
    rooms.forEach((r, code) => {
      if (now - r.touchedAt > limit && !r.host && r.remotes.size === 0) {
        rooms.delete(code)
        dropped.push(code)
      }
    })
    return dropped
  }

  /** 内部表大小（给测试与 /healthz 观测用：只增不减就是泄漏） */
  function debugSizes() {
    return { rooms: rooms.size, buckets: buckets.size, keys: lastKey.size }
  }

  return { join, leave, route, relayState, relaySeek, stats, sweep, debugSizes, rooms }
}

module.exports = {
  ALPHABET,
  ROOM_MIN,
  ROOM_MAX,
  DEFAULT_ROOM_LEN,
  MAX_REMOTES,
  MAX_MSG_BYTES,
  MAX_STATE_LINES,
  MAX_LINE_CHARS,
  RATE_MAX,
  RATE_WINDOW_MS,
  KEY_DEDUPE_MS,
  KEYS,
  normalizeRoom,
  parseJoin,
  genRoom,
  parseMessage,
  createRegistry
}
