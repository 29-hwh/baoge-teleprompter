/**
 * 双机遥控 · 中继服务
 * ============================================================================
 * 干什么：把遥控手机发来的 1 字节按键码，转发给挂着同一房间号的提词手机。
 * 不干什么：不存台本、不存用户、不落盘日志、不做历史回放。
 *
 * 启动：
 *   node server.js                 # 默认 0.0.0.0:8787
 *   PORT=9000 node server.js
 *
 * 两个入口：
 *   GET  /            遥控网页（另一台手机打开）
 *   WS   /ws?room=ABC123&role=host|remote
 *   GET  /healthz     存活探测（只回计数，不含房间号）
 *
 * 反向代理要求（小程序只认 wss，且必须走 443）：
 *   Nginx / Caddy 需开启 WebSocket 升级头，示例见 README.md。
 */
'use strict'

const http = require('http')
const fs = require('fs')
const path = require('path')
const { WebSocketServer } = require('ws')
const core = require('./relay-core.js')

const PORT = Number(process.env.PORT) || 8787
const HOST = process.env.HOST || '0.0.0.0'
const PUBLIC_DIR = path.join(__dirname, 'public')
/** 心跳：25 秒没 pong 就判定掉线。手机切后台经常不发 close 帧，只能靠这个清 */
const HEARTBEAT_MS = 25000
/** 房间空闲回收：6 小时没人动过就删（主机断线后房间不该永久占着） */
const SWEEP_MS = 10 * 60 * 1000
const IDLE_LIMIT_MS = 6 * 3600 * 1000

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
}

const registry = core.createRegistry()

/* ==========================================================================
 * 静态资源
 * ======================================================================== */
function serveStatic(req, res) {
  const url = (req.url || '/').split('?')[0]
  let rel = url === '/' ? '/rc.html' : url
  // 防目录穿越：解析后必须仍在 public 目录内
  const full = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''))
  if (!full.startsWith(PUBLIC_DIR)) {
    res.writeHead(403)
    res.end('forbidden')
    return
  }
  fs.readFile(full, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      // 遥控页不需要任何外部资源，顺手把权限收死
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    })
    res.end(buf)
  })
}

const server = http.createServer((req, res) => {
  if (req.url && req.url.indexOf('/healthz') === 0) {
    const s = registry.stats()
    // uptime / rss / cpuMs 是给运维看的：容器只有 128MB 内存时，
    // 「房间数没涨但 RSS 一直涨」是唯一的泄漏信号。
    // cpuMs 是启动至今的累计 CPU 时间，配合 uptime 可算平均占用。
    const mu = process.memoryUsage()
    const cu = process.cpuUsage()
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(
      JSON.stringify({
        ok: true,
        ...s,
        uptime: Math.round(process.uptime()),
        rssMb: Math.round(mu.rss / 1048576),
        heapMb: Math.round(mu.heapUsed / 1048576),
        cpuMs: Math.round((cu.user + cu.system) / 1000)
      })
    )
    return
  }
  serveStatic(req, res)
})

/* ==========================================================================
 * WebSocket
 * ======================================================================== */
// 8KB：最大的包是带台词窗口的 state（实测 1.2–2KB），超过这个量级一定是异常流量
const wss = new WebSocketServer({ noServer: true, maxPayload: 8192 })

server.on('upgrade', (req, socket, head) => {
  const u = new URL(req.url || '/', 'http://localhost')
  // 两种路径都收：/ws?room=&role=（浏览器/自建）与 /ws/ROOM/host（云托管）
  const join = core.parseJoin(u.pathname, u.searchParams)
  if (u.pathname !== '/ws' && !/^\/ws\/[A-Za-z0-9]{4,8}\/(host|remote)\/?$/.test(u.pathname)) {
    socket.destroy()
    return
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.__room = join.room
    ws.__role = join.role
    ws.__id = Math.random().toString(36).slice(2, 10)
    wss.emit('connection', ws, req)
  })
})

/** 房间 → 连接对象，避免每次广播都遍历整张表 */
const clients = new Map() // id -> ws

function send(ws, obj) {
  if (!ws || ws.readyState !== 1) return
  try {
    ws.send(JSON.stringify(obj))
  } catch (e) {
    /* 发不出去说明连接已废，交给 close 处理 */
  }
}

wss.on('connection', (ws) => {
  if (!ws.__room || !ws.__role) {
    send(ws, { t: 'err', code: 'E_BAD_ROOM' })
    ws.close(1008, 'bad room')
    return
  }

  const joined = registry.join(ws.__room, ws.__role, ws.__id)
  if (!joined.ok) {
    send(ws, { t: 'err', code: joined.code })
    ws.close(1008, joined.code)
    return
  }

  clients.set(ws.__id, ws)
  ws.__alive = true
  ws.on('pong', () => {
    ws.__alive = true
  })

  send(ws, { t: 'welcome', room: joined.room, role: joined.role })
  // 通知房里其他人：来了一个
  joined.targets.forEach((id) => send(clients.get(id), { t: 'peer', role: ws.__role, online: true }))

  ws.on('message', (data, isBinary) => {
    if (isBinary) return // 协议只有文本 JSON
    const parsed = core.parseMessage(data.toString())
    if (!parsed.ok) {
      send(ws, { t: 'err', code: parsed.code })
      return
    }
    if (parsed.control === 'ping') {
      send(ws, { t: 'pong' })
      return
    }
    if (parsed.kind === 'key') {
      const routed = registry.route(ws.__room, ws.__id, parsed.key)
      if (!routed.ok) {
        // E_NO_HOST 是正常的：遥控机先连上、主机还没进来
        if (routed.code !== 'E_DUPLICATE' && routed.code !== 'E_NO_HOST') {
          send(ws, { t: 'err', code: routed.code })
        }
        return
      }
      routed.targets.forEach((id) => send(clients.get(id), { t: 'key', k: parsed.key }))
      return
    }

    // 画面镜像：主机 → 所有遥控机（高频，200ms 一次，失败就丢一帧，不重发）
    if (parsed.kind === 'state') {
      const out = registry.relayState(ws.__room, ws.__id, parsed.state)
      if (!out.ok) return // E_NO_REMOTE 很常见：还没人连，静默丢
      out.targets.forEach((id) =>
        send(clients.get(id), { t: 'state', s: out.state.s, p: out.state.p, f: out.state.f, w: out.state.w })
      )
      return
    }

    // 遥控机拖拽/点进度：→ 主机
    if (parsed.kind === 'seek') {
      const out = registry.relaySeek(ws.__room, ws.__id, parsed.seek)
      if (!out.ok) {
        if (out.code !== 'E_NO_HOST') send(ws, { t: 'err', code: out.code })
        return
      }
      out.targets.forEach((id) => send(clients.get(id), { t: 'seek', p: out.seek.p, d: out.seek.d }))
    }
  })

  ws.on('close', () => {
    clients.delete(ws.__id)
    const left = registry.leave(ws.__room, ws.__id)
    left.targets.forEach((id) => send(clients.get(id), { t: 'peer', role: ws.__role, online: false }))
  })

  ws.on('error', () => {
    /* 连接错误已由 close 兜底，不打印内容，避免日志里出现房间号 */
  })
})

/* 心跳：清掉不发 close 帧的死连接（手机锁屏、切后台最常见） */
const beat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.__alive === false) {
      ws.terminate()
      return
    }
    ws.__alive = false
    try {
      ws.ping()
    } catch (e) {
      ws.terminate()
    }
  })
}, HEARTBEAT_MS)

/* 房间回收：只删空房间，不动在线连接 */
const sweat = setInterval(() => {
  registry.sweep(IDLE_LIMIT_MS)
}, SWEEP_MS)

server.listen(PORT, HOST, () => {
  // 只打印启动信息，不打印任何房间号/按键内容
  console.log(`[relay] listening on http://${HOST}:${PORT}  (ws: /ws?room=XXXX&role=host|remote)`)
})

function shutdown() {
  clearInterval(beat)
  clearInterval(sweat)
  wss.clients.forEach((ws) => ws.close(1001, 'server shutdown'))
  server.close(() => process.exit(0))
  // 兜底：3 秒还没退干净就强退，避免容器停不下来
  setTimeout(() => process.exit(0), 3000)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

module.exports = { server, wss }
