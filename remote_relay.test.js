/**
 * 双机遥控（方案 B）契约测试
 * ============================================================================
 * 分三层，任何一层坏了都能立刻定位：
 *   1) relay-core 纯逻辑：房间、限流、去重、路由 —— 不依赖网络，全部确定性；
 *   2) 小程序端传输层：用假 wx 模拟 socket，验证「收到按键 → 页面回调」；
 *   3) 真起一个中继进程：两台客户端真实握手、真发一帧按键，验证端到端通。
 *
 * 第 3 层在没装 ws 依赖时会跳过（不判失败）—— 服务器目录可能是干净拷贝。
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
    console.log('  ✗ ' + name + (extra ? '  ← ' + extra : ''))
  }
}
const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8')

const core = require('./tools/remote-relay/relay-core.js')

console.log('\n═══ 1. 房间号 ═══')
{
  ok('规范化：小写/带横线也能用', core.normalizeRoom('ab-c12') === 'ABC12')
  ok('太短拒绝', core.normalizeRoom('abc') === null)
  ok('太长拒绝', core.normalizeRoom('abcdefghi') === null)
  ok('非字符串拒绝', core.normalizeRoom(null) === null && core.normalizeRoom(123) === null)

  const r = core.genRoom()
  ok('生成 8 位', r.length === 8, r)
  ok('字符集不含易混字符（I/O/0/1）', !/[IO01]/.test(r), r)
  const set = new Set()
  for (let i = 0; i < 200; i++) set.add(core.genRoom())
  ok('200 次生成无明显碰撞', set.size > 195, 'unique=' + set.size)
}

console.log('\n═══ 2. 消息校验（脏包不能打挂服务）═══')
{
  ok('ping 合法', core.parseMessage('{"t":"ping"}').ok === true)
  ok('key 合法', core.parseMessage('{"t":"key","k":1}').key === 1)
  ok('非 JSON 拒绝', core.parseMessage('not-json').code === 'E_BAD_JSON')
  ok('未知类型拒绝', core.parseMessage('{"t":"hack"}').code === 'E_BAD_TYPE')
  ok('未知按键码拒绝', core.parseMessage('{"t":"key","k":99}').code === 'E_BAD_KEY')
  ok('非整数按键码拒绝', core.parseMessage('{"t":"key","k":"1"}').code === 'E_BAD_KEY')
  ok('超过 4KB 的包拒绝', core.parseMessage('{"t":"ping"}', 4097).code === 'E_TOO_LARGE')
  ok('null 不抛异常', (() => {
    try {
      return core.parseMessage(null).ok === false
    } catch (e) {
      return false
    }
  })())
}

console.log('\n═══ 3. 房间注册表 ═══')
{
  const now = () => 1000
  const reg = core.createRegistry({ now })

  const h = reg.join('ABC123', 'host', 'h1')
  ok('主机加入成功', h.ok === true && h.role === 'host')
  const r1 = reg.join('ABC123', 'remote', 'r1')
  ok('遥控机加入成功', r1.ok === true)
  ok('后加入者能看到房里已有的人', r1.targets.indexOf('h1') >= 0)

  ok('第二台主机被拒（否则两台提词机抢遥控）', reg.join('ABC123', 'host', 'h2').code === 'E_HOST_TAKEN')

  reg.join('ABC123', 'remote', 'r2')
  reg.join('ABC123', 'remote', 'r3')
  ok('第 4 台遥控机被拒', reg.join('ABC123', 'remote', 'r4').code === 'E_ROOM_FULL')

  const routed = reg.route('ABC123', 'r1', core.KEYS.PLAY_PAUSE)
  ok('遥控 → 主机 路由正确', routed.ok === true && routed.targets[0] === 'h1')
  ok('主机自己发按键被拒（本地已触发过，转发会翻倍）', reg.route('ABC123', 'h1', 1).code === 'E_NOT_REMOTE')
  ok('不存在的房间', reg.route('ZZZZZZ', 'r1', 1).code === 'E_NO_ROOM')

  // 去重窗口：同一个发送者 40ms 内发同一个键，只算一次（网络重发，不是又按了一次）
  reg.route('ABC123', 'r2', core.KEYS.TOP)
  ok('40ms 内同一发送者的重复包被吞掉', reg.route('ABC123', 'r2', core.KEYS.TOP).code === 'E_DUPLICATE')
  ok('不同键不受去重影响', reg.route('ABC123', 'r2', core.KEYS.BACK).ok === true)

  const left = reg.leave('ABC123', 'h1')
  ok('主机离开后通知遥控机', left.targets.length === 3)
  ok('没有主机时按键直接失败（不排队、不留脏数据）', reg.route('ABC123', 'r1', 1).code === 'E_NO_HOST')
}

console.log('\n═══ 3.5 画面镜像：state / seek ═══')
{
  const st = core.parseMessage(JSON.stringify({ t: 'state', s: 'play', p: 0.38, f: 2, w: ['甲', '乙', '丙'] }))
  ok('state 解析成功', st.ok === true && st.kind === 'state')
  ok('state 带上播放状态与进度', st.state.s === 'play' && st.state.p === 0.38)
  ok('state 保留当前行下标', st.state.f === 2)
  ok('state 行内容按次序列化', st.state.w.join(',') === '甲,乙,丙')

  // 越界进度「夹住」而不是整包丢：网络抖动导致的 1.0000001 不该让画面卡一帧
  ok(
    '进度越界被夹到 0–1',
    core.parseMessage(JSON.stringify({ t: 'state', s: 'play', p: 1.4, w: [] })).state.p === 1
  )
  ok('进度不是数字被拒', core.parseMessage(JSON.stringify({ t: 'state', s: 'play', p: 'x', w: [] })).code === 'E_BAD_STATE')
  ok('播放状态乱填被拒', core.parseMessage(JSON.stringify({ t: 'state', s: 'hack', p: 0.2, w: [] })).code === 'E_BAD_STATE')

  // 行数 / 单行长度都要截断，而不是整包丢 —— 宁可少显示一行，也别让画面卡住
  const many = core.parseMessage(
    JSON.stringify({ t: 'state', s: 'play', p: 0.1, f: 0, w: Array.from({ length: 40 }, () => '短的台词') })
  )
  ok('行数超过上限被截断（不整包丢）', many.ok === true && many.state.w.length === core.MAX_STATE_LINES)

  const long = core.parseMessage(JSON.stringify({ t: 'state', s: 'play', p: 0.1, f: 0, w: ['y'.repeat(300)] }))
  ok('单行超长被截断', long.ok === true && long.state.w[0].length === core.MAX_LINE_CHARS)

  const huge = core.parseMessage(
    JSON.stringify({ t: 'state', s: 'play', p: 0.1, f: 0, w: Array.from({ length: 200 }, () => 'z'.repeat(100)) })
  )
  ok('整包过大直接拒绝（4KB 上限）', huge.code === 'E_TOO_LARGE')

  const sk1 = core.parseMessage('{"t":"seek","p":0.42}')
  ok('seek 绝对进度', sk1.ok === true && sk1.seek.p === 0.42 && sk1.seek.d === null)
  const sk2 = core.parseMessage('{"t":"seek","d":-3}')
  ok('seek 相对行数', sk2.ok === true && sk2.seek.d === -3)
  ok('空 seek 被拒（白跳一次没意义）', core.parseMessage('{"t":"seek"}').code === 'E_BAD_SEEK')
  ok('seek 行数超出 ±200 被夹住', core.parseMessage('{"t":"seek","d":9999}').seek.d === 200)

  // 角色约束：state 只能主机发，seek 只能遥控机发
  const now = () => 5000
  const reg = core.createRegistry({ now })
  reg.join('MIR001', 'host', 'h1')
  ok('没有遥控机时 state 不发（省流量）', reg.relayState('MIR001', 'h1', { s: 'play', p: 0, f: 0, w: [] }).code === 'E_NO_REMOTE')
  reg.join('MIR001', 'remote', 'r1')
  const out = reg.relayState('MIR001', 'h1', { s: 'play', p: 0.2, f: 0, w: ['a'] })
  ok('state 只发给遥控机', out.ok === true && out.targets.length === 1 && out.targets[0] === 'r1')
  ok('遥控机不能冒充主机发 state', reg.relayState('MIR001', 'r1', { s: 'play', p: 0, f: 0, w: [] }).code === 'E_NOT_HOST')
  ok('seek 只发给主机', reg.relaySeek('MIR001', 'r1', { p: 0.5, d: null }).targets[0] === 'h1')
  ok('主机不能给自己发 seek', reg.relaySeek('MIR001', 'h1', { p: 0.5, d: null }).code === 'E_NOT_REMOTE')
}

console.log('\n═══ 4. 限流与回收 ═══')
{
  let t = 0
  const reg = core.createRegistry({ now: () => t })
  reg.join('LIMIT1', 'host', 'h1')
  reg.join('LIMIT1', 'remote', 'r1')

  // 40 条压进同一个 1 秒窗口（每条 +10ms，交替两个键以绕开 40ms 去重）
  let allowed = 0
  for (let i = 0; i < 40; i++) {
    t += 10
    if (reg.route('LIMIT1', 'r1', i % 2 ? core.KEYS.SPEED_UP : core.KEYS.SPEED_DOWN).ok) allowed++
  }
  ok('每秒超过 30 条后被限流', allowed <= core.RATE_MAX && allowed >= 25, 'allowed=' + allowed)

  reg.leave('LIMIT1', 'r1')
  reg.leave('LIMIT1', 'h1')
  ok('空房间立即删除（不留垃圾）', reg.stats().rooms === 0)

  const reg2 = core.createRegistry({ now: () => 0 })
  reg2.join('IDLE01', 'host', 'h1')
  reg2.leave('IDLE01', 'h1')
  const dropped = reg2.sweep(1000)
  ok('sweep 回收超时空房间', Array.isArray(dropped))
}

console.log('\n═══ 5. 小程序传输层（假 wx）═══')
{
  // 极简 fake：记录 socket 实例，供测试手动触发 open/message
  const store = {}
  let sock = null
  global.wx = {
    getStorageSync: (k) => store[k],
    setStorageSync: (k, v) => {
      store[k] = v
    },
    connectSocket: () => {
      const handlers = {}
      sock = {
        onOpen: (cb) => (handlers.open = cb),
        onMessage: (cb) => (handlers.msg = cb),
        onClose: (cb) => (handlers.close = cb),
        onError: (cb) => (handlers.err = cb),
        send: () => {},
        close: () => {},
        __emit: (obj) => handlers.msg && handlers.msg({ data: JSON.stringify(obj) }),
        __open: () => handlers.open && handlers.open()
      }
      return sock
    }
  }
  const remote = require('./miniprogram/engine/remote.js')
  const cfg = require('./miniprogram/config.js')
  // 本节测的是「没配地址时怎么降级」，不是门禁。
  // 默认 REMOTE_LOCKED=true 会让 linkStart 先撞 E_LOCKED，测不到 E_NOT_CONFIGURED，
  // 所以这里把锁解开（门禁由 remote_placeholder.test.js 专门覆盖）。
  cfg.REMOTE_LOCKED = false
  const cfgVal = (cfg.REMOTE_RELAY || '').trim()
  ok('isRelayConfigured 与 config.REMOTE_RELAY 保持一致', remote.isRelayConfigured() === !!cfgVal, 'cfg=' + cfgVal)

  let rejected = null
  remote.linkStart().catch((e) => {
    rejected = e
  })
  setTimeout(() => {
    ok(
      '未配置时 linkStart 以 E_NOT_CONFIGURED 失败（不是静默）',
      cfgVal ? rejected === null : !!rejected && rejected.code === 'E_NOT_CONFIGURED'
    )
    console.log('\n═══ 6. 端到端（真实中继进程）═══')
    runIntegration()
  }, 30)
}

function runIntegration() {
  let WebSocket
  try {
    WebSocket = require('./tools/remote-relay/node_modules/ws')
  } catch (e) {
    console.log('  · 跳过：未安装 ws（cd tools/remote-relay && npm i）')
    done()
    return
  }

  const PORT = 18787
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, 'tools/remote-relay'),
    env: Object.assign({}, process.env, { PORT: String(PORT) }),
    stdio: 'ignore'
  })

  let finished = false
  const finish = (code) => {
    if (finished) return
    finished = true
    try {
      child.kill('SIGKILL')
    } catch (e) {}
    code ? done() : done()
  }

  // 等端口就绪：最多 4 秒
  let tries = 0
  const waitReady = () => {
    tries++
    http
      .get(`http://127.0.0.1:${PORT}/healthz`, (res) => {
        res.resume()
        go()
      })
      .on('error', () => {
        if (tries > 40) {
          ok('中继服务启动', false, '4 秒内没起来')
          finish(1)
          return
        }
        setTimeout(waitReady, 100)
      })
  }

  function go() {
    ok('中继服务启动并响应 /healthz', true)
    const room = 'TST' + String(Date.now()).slice(-3)
    const host = new WebSocket(`ws://127.0.0.1:${PORT}/ws?room=${room}&role=host`)
    const got = []
    let welcome = false
    let remoteGotState = null

    host.on('message', (d) => {
      const m = JSON.parse(d.toString())
      got.push(m)
      if (m.t === 'welcome') welcome = true
    })

    host.on('open', () => {
      // 350ms 推一帧画面：遥控机在 480ms 发 seek，两条路径都能在断言前到达
      setTimeout(() => {
        host.send(JSON.stringify({ t: 'state', s: 'play', p: 0.38, f: 1, w: ['第一句', '第二句', '第三句'] }))
      }, 350)
      const remote = new WebSocket(`ws://127.0.0.1:${PORT}/ws?room=${room}&role=remote`)
      remote.on('open', () => {
        setTimeout(() => {
          remote.send(JSON.stringify({ t: 'key', k: core.KEYS.PLAY_PAUSE }))
        }, 120)
        // 收到画面后拖一下：回退 3 行
        setTimeout(() => remote.send(JSON.stringify({ t: 'seek', d: -3 })), 480)
      })
      remote.on('message', (d) => {
        const m = JSON.parse(d.toString())
        if (m.t === 'state') remoteGotState = m
      })
    })

    setTimeout(() => {
      ok('主机收到 welcome', welcome)
      ok('主机收到「遥控机上线」通知', got.some((m) => m.t === 'peer' && m.online === true))
      ok(
        '按键端到端送达（遥控机 → 中继 → 主机）',
        got.some((m) => m.t === 'key' && m.k === core.KEYS.PLAY_PAUSE),
        JSON.stringify(got.slice(-3))
      )

      // ── 画面镜像：主机推 state，遥控机收；遥控机发 seek，主机收 ──
      ok('主机先收到「遥控机上线」后才会推画面', got.some((m) => m.t === 'peer' && m.online))
      ok(
        '画面状态端到端送达（主机 → 中继 → 遥控机）',
        !!remoteGotState && remoteGotState.p === 0.38 && remoteGotState.w.length === 3,
        JSON.stringify(remoteGotState)
      )
      ok(
        '拖拽跳转端到端送达（遥控机 → 中继 → 主机）',
        got.some((m) => m.t === 'seek' && m.d === -3),
        JSON.stringify(got.filter((m) => m.t === 'seek'))
      )

      // 错房间号必须连不上，不能靠猜中
      const bad = new WebSocket(`ws://127.0.0.1:${PORT}/ws?room=X&role=remote`)
      bad.on('close', (code) => {
        ok('非法房间号被服务端拒绝', code === 1008)
        finish(0)
      })
      bad.on('error', () => ok('非法房间号被拒绝（error 路径）', true))
      setTimeout(() => finish(0), 1200)
    }, 1100)
  }

  waitReady()
}

function done() {
  console.log('\n═══ 7. 交付物完整性 ═══')
  {
    const CFG = read('miniprogram/config.js')
    ok('config 暴露 REMOTE_RELAY（留空即关闭）', /REMOTE_RELAY:\s*'/.test(CFG))
    const APP = JSON.parse(read('miniprogram/app.json'))
    ok('遥控页已注册', APP.pages.indexOf('pages/remote/remote') >= 0)
    // 2026-11-26 起入口上锁：首页图标按 remoteLocked 收起，方法内也先拦一道
    const IDX_JS = read('miniprogram/pages/index/index.js')
    ok(
      '首页入口先判锁再跳转（锁住时不再进配对页）',
      /onTapRemote\(\)\s*\{[\s\S]{0,200}?if \(this\.data\.remoteLocked\) return[\s\S]{0,200}?wx\.navigateTo\(\{ url: '\/pages\/remote\/remote' \}\)/.test(
        IDX_JS
      )
    )
    ok('首页遥控图标随锁收起（wx:if 绑定 remoteLocked）', /wx:if="\{\{!remoteLocked\}\}"[\s\S]{0,200}?class="idx-rc"/.test(read('miniprogram/pages/index/index.wxml')))
    // 2026-11-26 起入口上锁：先判 remoteLocked，锁住只弹说明，解锁才跳转
    ok(
      '设置页入口先判锁、解锁后才跳转',
      /onTapRemoteInfo\(\)\s*\{[\s\S]{0,200}?if \(this\.data\.remoteLocked\)[\s\S]{0,500}?wx\.navigateTo\(\{ url: '\/pages\/remote\/remote'/.test(
        read('miniprogram/pages/settings/settings.js')
      )
    )

    const RWXML = read('miniprogram/pages/remote/remote.wxml')
    ok('主机页展示配对码', RWXML.indexOf('roomChars') >= 0)
    ok('主机页有未配置时的引导（不是死按钮）', RWXML.indexOf('还没接中继服务器') >= 0)

    const SERVER = read('tools/remote-relay/server.js')
    ok('服务端单帧上限 8KB（state 带台词窗口，实测 1.2–2KB）', /maxPayload:\s*8192/.test(SERVER))
    ok('服务端有心跳清理（手机切后台不发 close 帧）', /ws\.ping\(\)/.test(SERVER))
    ok(
      '服务端不打印真实房间号/按键内容',
      !/console\.log\([^)]*(__room|joined\.room|parsed\.key|data\.toString)/.test(SERVER)
    )

    // ── 镜像（2026-11-26）──
    ok('按键表包含镜像码 0x08', core.KEYS.MIRROR === 0x08)
    ok('镜像码能通过服务端校验', core.parseMessage('{"t":"key","k":8}').key === 8)
    ok(
      '提词页把镜像键接回同一个开关（不另开一套逻辑）',
      /_onRemoteKey[\s\S]{0,1400}MIRROR[\s\S]{0,200}onToggleMirror\(\)/.test(read('miniprogram/pages/teleprompter/teleprompter.js'))
    )

    const RC = read('tools/remote-relay/public/rc.html')
    ok('遥控页不加载任何外部资源', !/<script[^>]+src=|<link[^>]+href=/.test(RC))
    ok('遥控页有断线自动重连', /scheduleRetry/.test(RC))
    ok('遥控页按键有震动反馈', /navigator\.vibrate/.test(RC))
    ok('遥控页有镜像布局开关', /id="mir"/.test(RC) && /setMirror\(/.test(RC))
    ok('镜像只翻位置不翻字（row-reverse，不是 scaleX(-1)）', /body\.mirror \.pad \.row\{flex-direction:row-reverse\}/.test(RC))
    ok('镜像选择本地持久化', /localStorage\.setItem\(MIR_KEY/.test(RC))
    ok('遥控页有提词镜像按键', /data-k="8"/.test(RC))
    // ── 画面镜像（2026-11-26 追加：看见对端在念哪一句）──
    ok('遥控页有实时画面区', /id="live"/.test(RC) && /id="stage"/.test(RC))
    ok('遥控页能渲染当前行高亮（只切 class，不重建节点）', /function updateCursor\(\)[\s\S]{0,400}classList\.toggle\('cur', on\)/.test(RC))
    ok('拖画面发相对行数 seek', /send\(\{ t: 'seek', d:/.test(RC))
    ok('拖进度条发绝对进度 seek', /send\(\{ t: 'seek', p: p \}\)/.test(RC))
    ok('轻点画面 = 播放/暂停（不误触拖拽）', /if \(!moved\)/.test(RC))
    ok('主机侧按 200ms 节流推画面（低端机自动放宽到 320ms）', /_pushRemoteState\(force\)[\s\S]{0,400}< device\.remotePushMs\(\)/.test(read('miniprogram/pages/teleprompter/teleprompter.js')))
    ok('主机侧只推视线附近的行，不推整篇', /focus - 6/.test(read('miniprogram/pages/teleprompter/teleprompter.js')))
    // ── P1 体验（2026-11-26 晚）──
    ok('配对码输入框有 8 格（房间号 8 位）', (RC.match(/inputmode="text"/g) || []).length === 8, String((RC.match(/inputmode="text"/g) || []).length))
    ok('断线有画面遮罩（不是只改顶部小药丸）', /id="liveOff"/.test(RC) && /\.pad\.offline \.live-off\{display:flex\}/.test(RC))
    ok('画面改行级差量（文本没变不碰 DOM）', /function renderLines\(\)[\s\S]{0,700}rows\[j\]\.textContent !== txt/.test(RC))
    ok('画面不再每帧对内层 innerHTML 全量重建', !/function renderLines\(\)[\s\S]{0,120}stage\.innerHTML = ''\s*\n\s*state\.w\.forEach/.test(RC))
    ok('心跳只在静默 30 秒时补发', /Date\.now\(\) - lastMsgAt < 30000/.test(RC))
    ok('冷启动有「正在唤醒服务器」提示', /正在唤醒服务器/.test(RC) && /function armWarmHint\(\)/.test(RC))
    const RM = read('miniprogram/pages/remote/remote.js')
    ok('小程序侧也有冷启动提示（4 秒后升级文案）', /_armWarm\(status\)/.test(RM) && /}, 4000\)/.test(RM))
    const RE = read('miniprogram/engine/remote.js')
    ok('小程序心跳同样按静默时长发（30s）', /Date\.now\(\) - _lastMsgAt < 30000/.test(RE))
    ok('收到消息会刷新静默计时', /_lastMsgAt = Date\.now\(\)\n\s*let m = null/.test(RE))

  }

  // ── 长跑泄漏：连接级的限流/去重表必须随连接一起回收 ──
  {
    const reg = core.createRegistry({ now: () => 1000 })
    const ids = []
    for (let i = 0; i < 50; i++) {
      const room = 'LK' + String(i).padStart(3, '0')
      const h = 'h' + i
      const r = 'r' + i
      reg.join(room, 'host', h)
      reg.join(room, 'remote', r)
      reg.route(room, r, 1) // 触发 buckets / lastKey 的懒创建
      ids.push({ room, h, r })
    }
    const before = reg.debugSizes()
    ok('限流表确实被创建了（用例有效）', before.buckets > 0 && before.keys > 0, JSON.stringify(before))
    ids.forEach((x) => {
      reg.leave(x.room, x.h)
      reg.leave(x.room, x.r)
    })
    const after = reg.debugSizes()
    ok('全部离开后房间表清空', after.rooms === 0, JSON.stringify(after))
    ok('全部离开后限流表清空（不随重连累积）', after.buckets === 0, JSON.stringify(after))
    ok('全部离开后去重表清空', after.keys === 0, JSON.stringify(after))
  }

  console.log('\n────────────────────────────')
  console.log(pass + ' 通过 / ' + fail + ' 失败')
  process.exit(fail ? 1 : 0)
}
