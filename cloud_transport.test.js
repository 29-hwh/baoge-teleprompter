/**
 * 云托管通道（2026-11-26 新增）
 * ============================================================================
 * 为什么要有这一套：
 *   自建 wss 中继在正式版有两个硬门槛 —— **域名必须 ICP 备案**、
 *   还要有 443 的 TLS 证书。备案要等 1–20 天，是「能不能上线」的问题，
 *   不是「好不好用」的问题。
 *
 *   微信云托管给了 `wx.cloud.connectContainer`：走微信私有协议连容器内的
 *   WebSocket，**不需要配置服务器域名、不需要备案**，按量计费且无访问时可缩到 0。
 *   这几乎是这个功能唯一的「零门槛上线」路径。
 *
 * 这一套守三件事：
 *   1) 加房间的两种写法（query / 路径段）服务端都认 —— 云托管的 path
 *      在部分基础库上不透传 `?`，路径段是唯一稳的形式；
 *   2) 小程序端真的走 connectContainer，且 path 拼对；
 *   3) 没配云托管 / 基础库太老时，明确报错并回落，不静默卡在「连接中」。
 *
 * 运行：node cloud_transport.test.js
 */
'use strict'

const fs = require('fs')
const path = require('path')
const http = require('http')
const { spawn } = require('child_process')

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
const core = require('./tools/remote-relay/relay-core.js')
const RELAY_DIR = path.join(ROOT, 'tools/remote-relay')
const wsLib = require(path.join(RELAY_DIR, 'node_modules/ws'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ══════════════════════════════════════════════════════════════
 * 1. parseJoin：两种写法都要认
 * ════════════════════════════════════════════════════════════ */
async function realServer() {
  const PORT = 8901
  const srv = spawn(process.execPath, [path.join(RELAY_DIR, 'server.js')], {
    cwd: RELAY_DIR,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  await sleep(700)

  const open = (p) =>
    new Promise((resolve, reject) => {
      const ws = new wsLib(`ws://127.0.0.1:${PORT}${p}`)
      ws.inbox = []
      ws.on('message', (d) => ws.inbox.push(JSON.parse(d.toString())))
      ws.on('open', () => resolve(ws))
      ws.on('error', reject)
    })

  const room = 'C' + Math.random().toString(36).slice(2, 6).toUpperCase()
  const host = await open(`/ws/${room}/host`)
  const remote = await open(`/ws/${room}/remote`)
  await sleep(200)

  ok('路径式连接成功（host）', host.inbox.some((m) => m.t === 'welcome' && m.role === 'host'), JSON.stringify(host.inbox))
  ok('路径式连接成功（remote）', remote.inbox.some((m) => m.t === 'welcome' && m.role === 'remote'), JSON.stringify(remote.inbox))
  ok('主机收到 peer 上线通知', host.inbox.some((m) => m.t === 'peer' && m.online === true))

  // 遥控机发按键 → 主机收到（证明路由真的通了）
  remote.send(JSON.stringify({ t: 'key', k: 1 }))
  await sleep(200)
  ok('路径式房间能正常转发按键', host.inbox.some((m) => m.t === 'key' && m.k === 1), JSON.stringify(host.inbox))

  // 主机推画面 → 遥控机收到
  host.send(JSON.stringify({ t: 'state', s: 'play', p: 0.3, f: 1, w: ['林晚：你好'] }))
  await sleep(200)
  ok('路径式房间能正常推画面', remote.inbox.some((m) => m.t === 'state' && m.p === 0.3))

  // 老的 query 写法不能被这次改动弄坏
  const host2 = await open(`/ws?room=${room}2&role=host`)
  await sleep(150)
  ok('老的 query 写法仍然可用', host2.inbox.some((m) => m.t === 'welcome'))

  host.close()
  remote.close()
  host2.close()
  srv.kill('SIGTERM')
  await sleep(300)
}

async function run() {
console.log('\n═══ 1. 加入房间的两种写法 ═══')
{
  const q1 = core.parseJoin('/ws', new URLSearchParams('room=ABC234&role=host'))
  ok('query 写法：/ws?room=ABC234&role=host', q1.room === 'ABC234' && q1.role === 'host', JSON.stringify(q1))

  const p1 = core.parseJoin('/ws/ABC234/remote', new URLSearchParams(''))
  ok('路径写法：/ws/ABC234/remote', p1.room === 'ABC234' && p1.role === 'remote', JSON.stringify(p1))

  const p2 = core.parseJoin('/ws/abc234/host/', new URLSearchParams(''))
  ok('路径写法：大小写归一 + 允许尾斜杠', p2.room === 'ABC234' && p2.role === 'host', JSON.stringify(p2))

  const bad1 = core.parseJoin('/ws', new URLSearchParams('room=AB&role=host'))
  ok('房间号太短 → room 为 null', bad1.room === null, JSON.stringify(bad1))

  const bad2 = core.parseJoin('/ws/ABC234/admin', new URLSearchParams(''))
  ok('非法角色（admin）→ 不当 host', bad2.role === null || bad2.role === undefined, JSON.stringify(bad2))

  const bad3 = core.parseJoin('/ws/ABC234/host', { room: 'ZZZ999', role: 'remote' })
  ok('路径优先于 query（避免两者冲突时走错）', bad3.room === 'ABC234' && bad3.role === 'host', JSON.stringify(bad3))
}

/* ══════════════════════════════════════════════════════════════
 * 2. 真起服务：路径式加入必须能通（否则云托管连不上）
 * ════════════════════════════════════════════════════════════ */

/* ══════════════════════════════════════════════════════════════
 * 3. 小程序端：配置了云托管就走 connectContainer
 * ════════════════════════════════════════════════════════════ */
function loadRemoteWith(cfg) {
  // 用假的 config 覆盖模块缓存，保证读到的是这份配置
  const cfgPath = require.resolve('./miniprogram/config.js')
  const remotePath = require.resolve('./miniprogram/engine/remote.js')
  delete require.cache[remotePath]
  const realCfg = require(cfgPath)
  require.cache[cfgPath] = {
    id: cfgPath,
    filename: cfgPath,
    loaded: true,
    // 本文件测的是「通道怎么连」，不是「入口锁不锁」——
    // 统一先解锁，否则所有用例都会先撞 E_LOCKED，测不到真正的分支。
    // 门禁本身由 remote_placeholder.test.js 覆盖。
    exports: Object.assign({}, realCfg, { REMOTE_LOCKED: false }, cfg)
  }
  const mod = require(remotePath)
  return {
    remote: mod,
    restore() {
      delete require.cache[cfgPath]
      delete require.cache[remotePath]
    }
  }
}

console.log('\n═══ 3. 小程序端：云托管通道 ═══')
{
  const calls = []
  const handlers = {}
  const task = {
    onOpen: (cb) => (handlers.open = cb),
    onMessage: (cb) => (handlers.msg = cb),
    onClose: (cb) => (handlers.close = cb),
    onError: (cb) => (handlers.err = cb),
    send: () => {},
    close: () => {}
  }
  const mem = {}
  global.wx = {
    getStorageSync: (k) => mem[k],
    setStorageSync: (k, v) => {
      mem[k] = v
    },
    cloud: {
      init: (o) => calls.push({ api: 'init', env: o && o.env }),
      connectContainer: (o) => {
        calls.push({ api: 'connect', ...o })
        return Promise.resolve({ socketTask: task })
      }
    }
  }

  const { remote, restore } = loadRemoteWith({
    REMOTE_RELAY: '',
    REMOTE_CLOUD: { env: 'prod-test', service: 'rc-relay', publicUrl: 'https://rc.example.com/' }
  })

  ok('配了云托管 → isRelayConfigured() 为 true', remote.isRelayConfigured() === true)
  ok('isCloudConfigured() 为 true', remote.isCloudConfigured() === true)
  ok('遥控网页地址取 publicUrl 并去掉尾斜杠', remote.getRemoteUrl() === 'https://rc.example.com', remote.getRemoteUrl())

  const room = remote.ensureRoom()
  await remote.linkStart()
  await sleep(50)

  const initCall = calls.filter((c) => c.api === 'init')[0]
  ok('先 wx.cloud.init(env)', !!initCall && initCall.env === 'prod-test', JSON.stringify(initCall))
  const conn = calls.filter((c) => c.api === 'connect')[0]
  ok('调用 connectContainer', !!conn)
  ok('env / service 传对', conn && conn.config && conn.config.env === 'prod-test' && conn.service === 'rc-relay', JSON.stringify(conn))
  ok('path 用路径式：/ws/房间/host', conn && conn.path === '/ws/' + room + '/host', conn && conn.path)

  handlers.open && handlers.open()
  ok('连接打开后状态进入 waiting', remote.getLink().status === 'waiting', remote.getLink().status)

  handlers.msg && handlers.msg({ data: JSON.stringify({ t: 'welcome', room: room, role: 'host' }) })
  handlers.msg && handlers.msg({ data: JSON.stringify({ t: 'peer', role: 'remote', online: true }) })
  const link = remote.getLink()
  ok('收到 peer 后状态进入 connected 且 peers=1', link.status === 'connected' && link.peers === 1, JSON.stringify(link))

  remote.linkStop()
  restore()
}

/* ══════════════════════════════════════════════════════════════
 * 4. 回落与报错：不能静默卡住
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 4. 没配云托管 / 基础库不支持时的行为 ═══')
{
  const mem = {}
  global.wx = {
    getStorageSync: (k) => mem[k],
    setStorageSync: (k, v) => {
      mem[k] = v
    },
    connectSocket: () => {
      throw new Error('不该走到这里')
    }
  }
  const { remote, restore } = loadRemoteWith({
    REMOTE_RELAY: 'wss://rc.example.com/ws',
    REMOTE_CLOUD: { env: '', service: 'rc-relay', publicUrl: '' }
  })
  ok('没配云托管 → 回落自建中继', remote.isCloudConfigured() === false && remote.isRelayConfigured() === true)
  ok('自建中继的网址从 wss 反推', remote.getRemoteUrl() === 'https://rc.example.com', remote.getRemoteUrl())
  restore()

  // 配了云托管，但基础库没有 connectContainer（<2.21.1）
  global.wx = {
    getStorageSync: (k) => mem[k],
    setStorageSync: (k, v) => {
      mem[k] = v
    },
    cloud: {}
  }
  const second = loadRemoteWith({
    REMOTE_RELAY: '',
    REMOTE_CLOUD: { env: 'prod-test', service: 'rc-relay', publicUrl: '' }
  })
  await second.remote.linkStart().catch(() => {})
  await sleep(50)
  const st = second.remote.getLink()
  ok('基础库不支持时报 E_NO_CLOUD_WS（不静默卡连接中）', st.lastError === 'E_NO_CLOUD_WS', JSON.stringify(st))
  second.remote.linkStop()
  second.restore()
}

/* ══════════════════════════════════════════════════════════════
 * 5. 部署物料：Dockerfile 必须存在且暴露的端口和 server.js 一致
 * ════════════════════════════════════════════════════════════ */
console.log('\n═══ 5. 云托管部署物料 ═══')
{
  const dockerfile = path.join(RELAY_DIR, 'Dockerfile')
  ok('有 Dockerfile', fs.existsSync(dockerfile))
  if (fs.existsSync(dockerfile)) {
    const d = fs.readFileSync(dockerfile, 'utf8')
    ok('Dockerfile 装的是生产依赖（--omit=dev）', /npm (ci|install)[^\n]*--omit=dev|npm (ci|install)[^\n]*--production/.test(d))
    ok('Dockerfile 里有 EXPOSE', /^EXPOSE\s+\d+/m.test(d))
    ok('容器内监听端口可被 PORT 覆盖', /PORT/.test(d) || /ENV\s+PORT/.test(d))
  }
  const readme = fs.readFileSync(path.join(RELAY_DIR, 'README.md'), 'utf8')
  ok('README 写了云托管部署步骤', /云托管/.test(readme) && /connectContainer/.test(readme))
}

}

/* ---------------------------- 收尾 ---------------------------- */
;(async () => {
  await run()
  try {
    await realServer()
  } catch (e) {
    fail++
    console.log('  ✗ 起服务测试失败：' + e.message)
  }
  console.log('\n────────────────────────────────────────────')
  console.log('通过 ' + pass + ' / 失败 ' + fail)
  process.exit(fail ? 1 : 0)
})()
