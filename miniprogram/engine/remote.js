/**
 * 蓝牙遥控 · 占位骨架（2026-11-23）
 * ============================================================================
 * ⚠️ 当前状态：**接口已定稿，硬件未接入**。
 *    `ENABLED = false` 时所有连接类方法直接以 `E_NOT_READY` 失败，
 *    不会申请任何系统权限、不会扫描、不会有任何后台耗电。
 *    等遥控器样机到位，把 ENABLED 改成 true 就能跑（驱动代码已按官方 API 写好）。
 *
 * ── 为什么是「自定义 BLE 外设」，而不是买一支现成的翻页笔？ ─────────────────
 * 调研结论（详细见 reports/蓝牙遥控_计划表_20261123.md）：
 *
 *   1) 市面上的翻页笔 / 自拍杆 / 蓝牙遥控器，几乎都工作在 **HID 键盘模式**，
 *      靠发送「音量键 / 媒体键 / 方向键」来工作；APP 之所以能用，是因为
 *      Android / iOS 允许 APP 监听物理键盘事件（Android 走 KeyEvent，
 *      iOS 走外接键盘 API）。
 *   2) **微信小程序没有任何接口能收到系统键盘事件，也收不到音量键。**
 *      所以「买一支九块九的翻页笔直接用」在小程序里是死路 ——
 *      同类产品「黑狐提词」的小程序端也明确写着不支持蓝牙遥控，只有 App 端支持。
 *   3) 小程序能做的是 **BLE 中心设备（central）**：扫描、连接、订阅 notify。
 *      因此必须配一台 **自定义 GATT 外设**（nRF52 / ESP32 / CH582 都行），
 *      遥控器把按键写进一条 notify 特征值，小程序订阅后解码。
 *
 * ── 协议约定 v0（宝哥提词器遥控器规格）────────────────────────────────────
 *   设备名           BaoGe-RC-XXXX（后四位为随机码，便于多台同类设备区分）
 *   Service UUID     6E400001-B5A3-F393-E0A9-E50E24DCCA9E   （Nordic UART 风格）
 *   Notify 特征值    6E400003-B5A3-F393-E0A9-E50E24DCCA9E   遥控器 → 手机，1 字节
 *   Write  特征值    6E400002-B5A3-F393-E0A9-E50E24DCCA9E   手机 → 遥控器（震动回执）
 *
 *   按键码（1 字节，高位保留）：见下方 KEYS。
 *   长按不额外发码：由小程序按「同一个码在 400ms 内重复到达」自行识别连发。
 *
 * ── 为什么单独一个模块，而不是塞进 teleprompter.js ──────────────────────────
 *   蓝牙的生命周期比页面长（页面切走还要保持连接，否则每次进页面要重连 2~3 秒）。
 *   放在 engine 里，页面只订阅按键，不关心连接细节；将来做「双机遥控」
 *   （另一台手机通过 WebSocket 发同样的按键码）也接同一个 onKey 回调。
 *
 * ── 后期改造入口（2026-11-26 上锁，按这个顺序改）────────────────────────────
 * 当前功能被 `config.REMOTE_LOCKED` 封存：入口不给进、linkStart 直接拒绝、
 * 不申请权限、不发包。代码与协议全部保留，重新开放只需改配置，不改代码。
 *
 *   ① 必须：`config.REMOTE_LOCKED = false`      解锁入口与链路
 *   ② 选通道（二选一，填了才真的能连）
 *        · `REMOTE_CLOUD = {env, service, publicUrl}`  云托管通道
 *          真正免备案的前提是**两端都是小程序**（走 connectContainer 私有链路）。
 *          浏览器遥控网页走它的公网域名，官方明确「仅限接口测试，勿用于生产」，
 *          且 2025-11 起默认域名有 24h 有效期 —— 要给浏览器用就得绑已备案域名。
 *        · `REMOTE_RELAY = 'wss://…/ws'`               自建通道
 *          域名必须 ICP 备案，并加进小程序「socket 合法域名」。
 *   ③ 蓝牙硬件（可选，作为第二条通道并存）
 *        · 把下方 `ENABLED` 改 true，再补 scan / connect 的主体实现；
 *        · `decodeKey()` 与页面订阅的 `onKey()` **都不用改** ——
 *          硬件遥控器和双机遥控发的是同一套 KEYS 码。
 *
 *   ⚠️ 改造时不要动这四样，它们是「通道无关」的契约：
 *      KEYS 码表 / decodeKey 签名 / onKey 回调 / ROOM_LEN。
 *      动了就要连带改提词页和测试，等于把好不容易拆开的层次又粘回去。
 */
'use strict'

const config = require('../config.js')

/**
 * 总开关。
 * false = 占位状态：不碰蓝牙、不申请权限、不耗电。
 * 拿到样机、跑通 GATT 之后改成 true。
 */
const ENABLED = false

/** 按键码 → 语义。改协议时只改这里，页面侧不用动。 */
const KEYS = {
  PLAY_PAUSE: 0x01,
  SPEED_UP: 0x02,
  SPEED_DOWN: 0x03,
  BACK: 0x04,
  FORWARD: 0x05,
  TOP: 0x06,
  NEXT_SCRIPT: 0x07,
  /** 镜像开关：拍镜像玻璃时用，和提词页菜单里的「镜像」是同一个开关 */
  MIRROR: 0x08,
  /** 遥控器侧松手/心跳，用于判断「连发结束」，页面不需要处理 */
  IDLE: 0x00
}

/** 反查表：用对象常量预先建好，解码热路径上不做字符串判断 */
const KEY_NAME = (() => {
  const m = {}
  Object.keys(KEYS).forEach((k) => {
    m[KEYS[k]] = k
  })
  return m
})()

const SERVICE_UUID = '6E400001-B5A3-F393-E0A9-E50E24DCCA9E'
const NOTIFY_UUID = '6E400003-B5A3-F393-E0A9-E50E24DCCA9E'
const WRITE_UUID = '6E400002-B5A3-F393-E0A9-E50E24DCCA9E'

/** 状态：idle | scanning | connecting | connected | error */
let _state = 'idle'
let _deviceId = ''
let _deviceName = ''
let _listeners = []
let _lastCode = -1
let _lastAt = 0
/** 同一个码在这个间隔内重复到达，判定为「长按连发」 */
const REPEAT_MS = 400

function _err(code, message) {
  const e = new Error(message || code)
  e.code = code
  return e
}

function _setState(next) {
  if (_state === next) return
  _state = next
  _emit({ type: 'state', state: _state, deviceName: _deviceName })
}

function _emit(evt) {
  // 复制一份再遍历：回调里调用 offKey 时不会打乱遍历
  _listeners.slice().forEach((cb) => {
    try {
      cb(evt)
    } catch (e) {
      /* 单个订阅者抛错不能影响其他订阅者，更不能中断蓝牙回调 */
    }
  })
}

/* ==========================================================================
 * 解码：ArrayBuffer → { code, name, repeat }
 * --------------------------------------------------------------------------
 * 这是模块里唯一「现在就有用」的部分 —— 不依赖蓝牙，可以直接单测。
 * 遥控器发来的永远是 1 字节；多余字节忽略（将来扩展电量/陀螺仪时向前兼容）。
 * ======================================================================== */
function decodeKey(buffer) {
  if (!buffer) return null
  let byte = null
  if (typeof buffer === 'number') byte = buffer & 0xff
  else if (typeof ArrayBuffer !== 'undefined' && buffer instanceof ArrayBuffer) {
    if (buffer.byteLength < 1) return null
    byte = new Uint8Array(buffer)[0]
  } else if (Array.isArray(buffer)) {
    if (!buffer.length) return null
    byte = buffer[0] & 0xff
  }
  if (byte === null) return null
  if (byte === KEYS.IDLE) return null

  const name = KEY_NAME[byte]
  if (!name) return null

  const now = Date.now()
  // 连发判定：同一个键在 REPEAT_MS 内再来，就是长按
  const repeat = byte === _lastCode && now - _lastAt < REPEAT_MS
  _lastCode = byte
  _lastAt = now
  return { code: byte, name, repeat }
}

/* ==========================================================================
 * 对外 API
 * ======================================================================== */

/** 遥控能力是否可用（占位阶段恒为 false，页面据此决定要不要显示入口） */
function isAvailable() {
  // BLE 硬件通路 or 双机遥控中继，任意一条能用就算「遥控可用」
  return ENABLED || isRelayConfigured()
}

function getState() {
  return {
    status: _state,
    deviceId: _deviceId,
    deviceName: _deviceName,
    enabled: ENABLED,
    link: getLink()
  }
}

/**
 * 订阅按键。
 * 回调参数：{ type:'key', name:'PLAY_PAUSE', code:1, repeat:false }
 *          { type:'state', state:'connected', deviceName:'BaoGe-RC-8F21' }
 * 返回取消订阅函数（比 offKey 更好用：不会误删别人的回调）。
 */
function onKey(cb) {
  if (typeof cb !== 'function') return () => {}
  _listeners.push(cb)
  return () => offKey(cb)
}

function offKey(cb) {
  _listeners = _listeners.filter((x) => x !== cb)
}

/** 扫描附近遥控器。占位阶段直接失败，不触碰 wx 蓝牙接口 */
function scan() {
  if (!ENABLED) return Promise.reject(_err('E_NOT_READY', '遥控功能尚未接入'))
  return _scan()
}

function stopScan() {
  if (!ENABLED) return Promise.resolve()
  return _call('stopBluetoothDevicesDiscovery')
}

function connect(deviceId) {
  if (!ENABLED) return Promise.reject(_err('E_NOT_READY', '遥控功能尚未接入'))
  if (!deviceId) return Promise.reject(_err('E_BAD_ARG', '缺少 deviceId'))
  return _connect(deviceId)
}

function disconnect() {
  if (!ENABLED) return Promise.resolve()
  if (!_deviceId) {
    _setState('idle')
    return Promise.resolve()
  }
  const id = _deviceId
  _deviceId = ''
  _deviceName = ''
  return _call('closeBLEConnection', { deviceId: id })
    .catch(() => {})
    .then(() => _setState('idle'))
}

/* ==========================================================================
 * 下面的驱动代码只有在 ENABLED=true 时才会被执行。
 * 按微信官方 BLE 流程（openBluetoothAdapter → discovery → connect →
 * getBLEDeviceServices → getBLEDeviceCharacteristics →
 * notifyBLECharacteristicValueChange → onBLECharacteristicValueChange）编写。
 * ⚠️ 尚未在真机验证 —— 样机到位后第一件事就是跑一遍这条链路。
 * ======================================================================== */

function _call(api, opt) {
  return new Promise((resolve, reject) => {
    if (typeof wx === 'undefined' || typeof wx[api] !== 'function') {
      reject(_err('E_NO_API', '当前环境不支持 ' + api))
      return
    }
    wx[api](
      Object.assign({}, opt, {
        success: resolve,
        fail: (res) => reject(_err((res && res.errCode) || 'E_BLE', (res && res.errMsg) || api + ' 失败'))
      })
    )
  })
}

function _scan() {
  _setState('scanning')
  return _call('openBluetoothAdapter', { mode: 'central' })
    .catch((e) => {
      // 10001 = 手机蓝牙没开。这不是错误，是要提示用户去开
      _setState('error')
      throw e.code === 10001 ? _err('E_BT_OFF', '手机蓝牙未开启') : e
    })
    .then(() => {
      wx.onBluetoothDeviceFound((res) => {
        ;(res.devices || []).forEach((d) => {
          const name = d.name || d.localName || ''
          if (name.indexOf('BaoGe-RC') !== 0) return
          _emit({ type: 'device', deviceId: d.deviceId, name })
        })
      })
      return _call('startBluetoothDevicesDiscovery', {
        allowDuplicatesKey: false,
        // 只找我们的服务，能显著减少扫描时的系统开销
        services: [SERVICE_UUID]
      })
    })
}

function _connect(deviceId) {
  _setState('connecting')
  const fail = (e) => {
    _setState('error')
    throw e
  }
  return (
    _call('createBLEConnection', { deviceId, timeout: 8000 })
      // iOS 上刚连上立刻取服务经常拿到空列表，官方建议稍等
      .then(() => new Promise((r) => setTimeout(r, 300)))
      .then(() => _call('getBLEDeviceServices', { deviceId }))
      .then((res) => {
        const hit = (res.services || []).filter((s) => s.uuid.toUpperCase().indexOf(SERVICE_UUID) >= 0)[0]
        if (!hit) throw _err('E_NO_SERVICE', '设备里没有遥控服务，可能不是我们的遥控器')
        return _call('getBLEDeviceCharacteristics', { deviceId, serviceId: hit.uuid })
      })
      .then((res) => {
        const list = res.characteristics || []
        const notify = list.filter((c) => c.uuid.toUpperCase().indexOf(NOTIFY_UUID) >= 0)[0]
        if (!notify) throw _err('E_NO_CHARACTERISTIC', '缺少按键通知特征值')
        return _call('notifyBLECharacteristicValueChange', {
          deviceId,
          serviceId: notify.serviceId,
          characteristicId: notify.uuid,
          state: true
        }).then(() => notify)
      })
      .then((notify) => {
        _deviceId = deviceId
        _deviceName = ''
        wx.onBLECharacteristicValueChange((res) => {
          if (!res || res.characteristicId !== notify.uuid) return
          const key = decodeKey(res.value)
          if (key) _emit(Object.assign({ type: 'key' }, key))
        })
        _setState('connected')
      })
      .catch(fail)
  )
}

/* ==========================================================================
 * 方案 B：双机遥控（WebSocket 中继）
 * --------------------------------------------------------------------------
 * 和上面的 BLE 是两条独立的传输层，共用同一套按键语义与 onKey 回调。
 * 主机（提词手机）只收不发；遥控机是另一个浏览器页面，不经过小程序。
 *
 * 为什么不用「同一 Wi-Fi 直连」：小程序不能当 HTTP 服务端，
 * 两台手机之间没有可用的点对点通道，必须有中继。
 * ======================================================================== */

/** 房间号字符集与中继服务器保持一致（去掉 I/O/0/1） */
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const ROOM_LEN = 8
const STORE_ROOM = 'baoge_rc_room'
const STORE_ON = 'baoge_rc_on'

let _relayUrl = (config && config.REMOTE_RELAY) || ''
/** 云托管配置（免域名、免备案的那条通道）。env 为空表示不用 */
const _cloudCfg = (config && config.REMOTE_CLOUD) || {}
let _cloudInited = false
/** 连接序号：云托管的 connect 是异步的，迟到的结果不能覆盖新连接 */
let _openSeq = 0
let _link = { room: '', status: 'idle', peers: 0, rtt: 0, lastError: '' }
let _sock = null
/** 用户是否希望保持连接（关掉入口后不再自动重连） */
let _wanted = false
let _retry = 0
let _retryTimer = null
let _pingTimer = null
let _pingAt = 0
/** 最近一次收到任何消息的时间（心跳按「静默时长」发，不按固定节奏） */
let _lastMsgAt = 0

/** 是否配了云托管通道（env + service 都有才算） */
function isCloudConfigured() {
  return !!(_cloudCfg && _cloudCfg.env && _cloudCfg.service)
}

/**
 * 入口是否处于锁住状态（见 config.REMOTE_LOCKED）。
 *
 * 「锁住」和「没配置」是两件事，必须分开：
 *   · 没配置 = 通道地址空着，用户点了会看到「未配置」；
 *   · 锁住   = 开发者主动封存功能，界面上连入口都不该给。
 * 所以这里不并入 isRelayConfigured()，否则「填了地址但锁着」会变成
 * 「未配置」，语义就错了，测试也测不出区别。
 */
function isLocked() {
  return config && config.REMOTE_LOCKED !== false
}

/**
 * 有没有可用通道：自建中继或云托管，任一配好就能用。
 * 云托管优先 —— 它免域名免备案，是正式版的默认通道。
 * 注意：此函数只看「配没配」，不看锁 —— 门禁由调用方用 isLocked() 判。
 */
function isRelayConfigured() {
  return isCloudConfigured() || !!_relayUrl
}

/**
 * 遥控机该打开的网页地址。
 * 云托管有公网域名就直接用它；自建中继由 wss 地址推导
 * （wss → https、去掉 /ws）—— 页面不用再自己解析协议。
 */
function getRemoteUrl() {
  if (isCloudConfigured() && _cloudCfg.publicUrl) {
    return String(_cloudCfg.publicUrl).replace(/\/+$/, '')
  }
  if (!_relayUrl) return ''
  return _relayUrl
    .replace(/^wss:/i, 'https:')
    .replace(/^ws:/i, 'http:')
    .replace(/\/ws\/?$/i, '/')
    .replace(/\/+$/, '')
}

/** 8 位房间号。不用 0/O/1/I，口述和手输都不会错 */
function genRoom() {
  let out = ''
  for (let i = 0; i < ROOM_LEN; i++) {
    out += ROOM_ALPHABET.charAt(Math.floor(Math.random() * ROOM_ALPHABET.length))
  }
  return out
}

function normalizeRoom(raw) {
  const s = String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
  return s.length >= 4 && s.length <= 8 ? s : ''
}

function getRoom() {
  try {
    return normalizeRoom(wx.getStorageSync(STORE_ROOM) || '')
  } catch (e) {
    return ''
  }
}

/** 取配对码；没有就生成一个并存下来（换机器/清缓存才会变） */
function ensureRoom() {
  let r = getRoom()
  if (r) return r
  r = genRoom()
  setRoom(r)
  return r
}

function setRoom(raw) {
  const r = normalizeRoom(raw)
  if (!r) return ''
  try {
    wx.setStorageSync(STORE_ROOM, r)
  } catch (e) {
    /* 存不下也能用，只是下次要重新输入 */
  }
  if (_link.room !== r) {
    _link.room = r
    _emit({ type: 'link', link: getLink() })
  }
  return r
}

function isLinkOn() {
  try {
    return !!wx.getStorageSync(STORE_ON)
  } catch (e) {
    return false
  }
}

function getLink() {
  return {
    configured: isRelayConfigured(),
    wanted: _wanted,
    room: _link.room || getRoom(),
    status: _link.status,
    peers: _link.peers,
    rtt: _link.rtt,
    lastError: _link.lastError
  }
}

function _setLink(patch) {
  let changed = false
  Object.keys(patch).forEach((k) => {
    if (_link[k] !== patch[k]) {
      _link[k] = patch[k]
      changed = true
    }
  })
  if (changed) _emit({ type: 'link', link: getLink() })
}

/**
 * 开始/恢复连接。
 * 页面 onShow 调它（从后台回来 socket 多半已死，要重连），不用重复判断状态。
 */
function linkStart(room) {
  // 锁住时直接拒绝：即便 config 里填了中继地址也不许连。
  // 这是「封存」的兜底 —— 入口已经拦了一道，这里再拦一道，
  // 免得以后哪个页面手滑调了 linkStart 就把功能偷偷打开。
  if (isLocked()) {
    _setLink({ status: 'locked', lastError: 'E_LOCKED' })
    return Promise.reject(_err('E_LOCKED', '遥控功能未开放'))
  }
  if (!isRelayConfigured()) {
    _setLink({ status: 'unconfigured', lastError: 'E_NOT_CONFIGURED' })
    return Promise.reject(_err('E_NOT_CONFIGURED', '未配置中继地址'))
  }
  if (room) setRoom(room)
  _wanted = true
  try {
    wx.setStorageSync(STORE_ON, 1)
  } catch (e) {}
  _open()
  return Promise.resolve(getLink())
}

function linkStop() {
  _wanted = false
  try {
    wx.setStorageSync(STORE_ON, 0)
  } catch (e) {}
  clearTimeout(_retryTimer)
  _retryTimer = null
  _stopPing()
  _closeSocket()
  _retry = 0
  _setLink({ status: 'idle', peers: 0, rtt: 0 })
}

function _closeSocket() {
  const s = _sock
  _sock = null
  if (!s) return
  try {
    s.close({})
  } catch (e) {
    /* 已经关了 */
  }
}

function _open() {
  if (!isRelayConfigured() || !_wanted) return
  if (_sock) return // 已有一条在跑，别叠连
  const room = ensureRoom()
  if (!room) return

  _setLink({ room, status: _retry ? 'reconnecting' : 'connecting', lastError: '' })

  // 云托管优先：走微信私有协议，不需要配置域名、不需要备案
  if (isCloudConfigured()) {
    _openCloud(room)
    return
  }

  let task = null
  try {
    task = wx.connectSocket({
      url: _relayUrl + '?room=' + room + '&role=host',
      // 首帧握手超时交给微信自己判，这里只管重连
      timeout: 8000
    })
  } catch (e) {
    _setLink({ status: 'error', lastError: 'E_OPEN_FAIL' })
    _scheduleRetry()
    return
  }
  if (!task) return
  _sock = task
  _bindTask(task)
}

/**
 * 云托管通道：wx.cloud.connectContainer 返回的是**同一个 SocketTask**，
 * 所以握手、消息解析、重连退避与自建中继完全共用 _bindTask，不维护两套协议。
 *
 * 路径写成 `/ws/房间/角色` 而不是 query：connectContainer 的 path 参数
 * 在部分基础库上不透传 `?` 之后的内容，路径段最稳（服务端两种都收）。
 */
function _openCloud(room) {
  if (typeof wx === 'undefined' || !wx.cloud || typeof wx.cloud.connectContainer !== 'function') {
    // 基础库 < 2.21.1 或没开云能力：明确报错，不要静默卡在「连接中」
    _setLink({ status: 'error', lastError: 'E_NO_CLOUD_WS' })
    _scheduleRetry()
    return
  }
  if (!_cloudInited) {
    try {
      wx.cloud.init({ env: _cloudCfg.env, traceUser: false })
      _cloudInited = true
    } catch (e) {
      /* init 失败会在 connectContainer 处暴露，这里不重复报 */
    }
  }
  const seq = ++_openSeq
  Promise.resolve(
    wx.cloud.connectContainer({
      config: { env: _cloudCfg.env },
      service: _cloudCfg.service,
      path: '/ws/' + room + '/host'
    })
  )
    .then((res) => {
      const task = res && (res.socketTask || res)
      // 迟到的连接：期间用户关了开关、或已发起新连接 → 丢掉，别顶掉新的
      if (seq !== _openSeq || !_wanted || !task) {
        try {
          if (task && task.close) task.close({})
        } catch (e) {}
        return
      }
      _sock = task
      _bindTask(task)
    })
    .catch(() => {
      if (seq !== _openSeq || !_wanted) return
      _setLink({ status: 'error', lastError: 'E_CLOUD_OPEN' })
      _scheduleRetry()
    })
}

/** 给一条 SocketTask 挂上全部回调（自建中继 / 云托管共用） */
function _bindTask(task) {
  task.onOpen(() => {
    _retry = 0
    _setLink({ status: 'waiting', lastError: '' })
    _startPing()
  })

  task.onMessage((res) => {
    _lastMsgAt = Date.now()
    let m = null
    try {
      m = JSON.parse(res && res.data)
    } catch (e) {
      return
    }
    if (!m) return
    if (m.t === 'welcome') {
      _setLink({ status: _link.peers > 0 ? 'connected' : 'waiting' })
      return
    }
    if (m.t === 'peer') {
      // 遥控机上下线：主机侧只需要知道「现在有没有人握着遥控」
      const peers = m.online ? Math.min(3, _link.peers + 1) : Math.max(0, _link.peers - 1)
      _setLink({ peers, status: peers > 0 ? 'connected' : 'waiting' })
      return
    }
    if (m.t === 'pong') {
      if (_pingAt) _setLink({ rtt: Date.now() - _pingAt })
      return
    }
    if (m.t === 'key') {
      const key = decodeKey(m.k)
      if (key) _emit(Object.assign({ type: 'key' }, key))
      return
    }
    if (m.t === 'seek') {
      // 遥控机拖拽/点进度：交给页面用 _seekPx 落位，和手势拖动同一条路径
      _emit({ type: 'seek', p: m.p, d: m.d })
      return
    }
    if (m.t === 'err') {
      _setLink({ lastError: m.code || 'E_SERVER' })
      // 房间被另一台主机占了：不该无限重连，会把对面挤掉
      if (m.code === 'E_HOST_TAKEN') {
        _wanted = false
        _closeSocket()
        _setLink({ status: 'conflict' })
      }
    }
  })

  task.onClose(() => {
    _sock = null
    _stopPing()
    if (!_wanted) return
    _setLink({ status: 'reconnecting', peers: 0 })
    _scheduleRetry()
  })

  task.onError(() => {
    // onClose 会跟着来，这里只记录，避免重复排重连
    _setLink({ lastError: 'E_SOCKET' })
  })
}

/** 退避：0.6s 起翻倍，封顶 8s。手机切后台再回来时能快速恢复，不再拖电量 */
function _scheduleRetry() {
  if (!_wanted) return
  if (_retryTimer) return
  _retry++
  const wait = Math.min(8000, 600 * Math.pow(1.8, Math.min(_retry - 1, 6)))
  _retryTimer = setTimeout(() => {
    _retryTimer = null
    _open()
  }, wait)
}

/** 主机能否往外推画面：socket 活着且有遥控机在看，否则白发、白耗流量 */
function isLinkReady() {
  return !!_sock && _link.status === 'connected' && _link.peers > 0
}

/**
 * 推一帧画面状态给遥控机。
 * 只发「当前视线附近 ±7 行」的纯文本，不发整篇：整篇几万字会让
 * 低端机每 200ms 序列化一次，直接卡死；而且遥控机也看不了那么多。
 */
function sendState(st) {
  if (!st || !_sock) return false
  return _send({ t: 'state', s: st.s, p: st.p, f: st.f, w: st.w })
}

function _send(obj) {
  if (!_sock) return false
  try {
    _sock.send({ data: JSON.stringify(obj) })
    return true
  } catch (e) {
    return false
  }
}

/** 心跳：中继 25s 会 ping 我们，这里自己也发，顺带算 RTT 给用户看 */
/**
 * 心跳：只在**静默 30 秒**时补一次。
 *
 * 服务端每 25 秒发协议层 ping（WebSocket 控制帧，微信会自动回 pong），
 * 客户端再固定 8 秒发一遍应用层 ping 纯属双份心跳 —— 一次提词 20 分钟
 * 就是 150 次多余的唤醒，对手机续航没有意义。真正需要保活的只有
 * 「双方都不说话」的间隙（NAT 超时），30 秒一次足够。
 */
function _startPing() {
  _stopPing()
  _lastMsgAt = Date.now()
  _pingTimer = setInterval(() => {
    if (!_sock) return
    if (Date.now() - _lastMsgAt < 30000) return
    _pingAt = Date.now()
    _send({ t: 'ping' })
  }, 10000)
}

function _stopPing() {
  clearInterval(_pingTimer)
  _pingTimer = null
  _pingAt = 0
}

module.exports = {
  KEYS,
  SERVICE_UUID,
  NOTIFY_UUID,
  WRITE_UUID,
  isAvailable,
  getState,
  scan,
  stopScan,
  connect,
  disconnect,
  onKey,
  offKey,
  decodeKey,
  /* 双机遥控（方案 B） */
  ROOM_LEN,
  isLocked,
  isRelayConfigured,
  isCloudConfigured,
  getRemoteUrl,
  genRoom,
  normalizeRoom,
  getRoom,
  setRoom,
  ensureRoom,
  isLinkOn,
  getLink,
  linkStart,
  linkStop,
  isLinkReady,
  sendState
}
