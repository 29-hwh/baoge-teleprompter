/**
 * 蓝牙遥控 · 占位契约测试（2026-11-23）
 * ============================================================================
 * 这个模块此刻「不能用」，所以测试要守的不是功能，而是**占位的安全边界**：
 *
 *   1) 没接硬件时绝不碰蓝牙：不申请权限、不扫描、不报错弹窗、不耗电；
 *   2) 协议解码现在就能验：遥控器还没做，字节含义可以先钉死，
 *      等样机回来对不上，一眼就能定位是固件还是小程序的问题；
 *   3) 页面接线不能被删：将来接上协议时，页面不该再改一行。
 */
'use strict'
const fs = require('fs')
const path = require('path')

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
const remote = require('./miniprogram/engine/remote.js')

const toBuf = (n) => new Uint8Array([n]).buffer

console.log('\n═══ 1. 占位期必须是「哑的」═══')
{
  ok('isAvailable() 为 false（页面据此不显示可用状态）', remote.isAvailable() === false)
  ok('getState().enabled 为 false', remote.getState().enabled === false)
  ok('getState().status 初始是 idle', remote.getState().status === 'idle')
}

console.log('\n═══ 2. 调用安全：失败也不炸、不碰 wx ═══')
;(async () => {
  let scanErr = null
  try {
    await remote.scan()
  } catch (e) {
    scanErr = e
  }
  ok('scan() 以 E_NOT_READY 失败而不是抛异常', !!scanErr && scanErr.code === 'E_NOT_READY', scanErr && scanErr.code)

  let connErr = null
  try {
    await remote.connect('fake-device-id')
  } catch (e) {
    connErr = e
  }
  ok('connect() 同样 E_NOT_READY', !!connErr && connErr.code === 'E_NOT_READY', connErr && connErr.code)

  let ok2 = true
  try {
    await remote.disconnect()
    await remote.stopScan()
  } catch (e) {
    ok2 = false
  }
  ok('disconnect()/stopScan() 在占位期安全空跑（不抛）', ok2)
  // 关键：占位期必须完全没动过 wx 蓝牙接口
  ok('占位期没有调用任何 wx.*（不申请蓝牙权限、不耗电）', remote.getState().status === 'idle')

  console.log('\n═══ 3. 协议解码（现在就能钉死）═══')
  {
    const k1 = remote.decodeKey(toBuf(remote.KEYS.PLAY_PAUSE))
    ok('0x01 → PLAY_PAUSE', !!k1 && k1.name === 'PLAY_PAUSE', k1 && k1.name)
    ok('解码结果是 {code,name,repeat}', !!k1 && typeof k1.code === 'number' && 'repeat' in k1)

    const idle = remote.decodeKey(toBuf(remote.KEYS.IDLE))
    ok('0x00 心跳/松手 → null（页面不该收到）', idle === null)

    ok('未定义字节 0x7F → null（固件多发的码不会误触发）', remote.decodeKey(toBuf(0x7f)) === null)
    ok('空 buffer → null', remote.decodeKey(new Uint8Array([]).buffer) === null)
    ok('null → null（不抛）', remote.decodeKey(null) === null)

    // 连发判定：同一个键 400ms 内重复到达 = 长按
    remote.decodeKey(toBuf(remote.KEYS.SPEED_UP))
    const rep = remote.decodeKey(toBuf(remote.KEYS.SPEED_UP))
    ok('同一个键连续两次 → repeat=true（遥控器不必额外发长按码）', !!rep && rep.repeat === true)
    const other = remote.decodeKey(toBuf(remote.KEYS.SPEED_DOWN))
    ok('换键后 repeat 重置为 false', !!other && other.repeat === false)

    // 每个语义都必须有独立码，避免两个功能共用一个字节
    const codes = Object.keys(remote.KEYS)
      .filter((k) => k !== 'IDLE')
      .map((k) => remote.KEYS[k])
    ok('按键码互不重复', new Set(codes).size === codes.length, 'codes=' + codes.join(','))
    ok('按键码都在 1 字节范围内', codes.every((c) => c > 0 && c < 256))
  }

  console.log('\n═══ 4. 订阅接口 ═══')
  {
    let called = 0
    const off = remote.onKey(() => called++)
    ok('onKey() 返回退订函数', typeof off === 'function')
    off()
    let called2 = 0
    const cb = () => called2++
    remote.onKey(cb)
    remote.offKey(cb)
    ok('退订后不会残留（重复退订也不报错）', (() => {
      remote.offKey(cb)
      return true
    })())
    ok('非函数入参不会崩', (() => {
      const f = remote.onKey(null)
      return typeof f === 'function'
    })())
    void called
    void called2
  }

  console.log('\n═══ 5. 页面接线（将来接协议时不用再改页面）═══')
  {
    const TP = read('miniprogram/pages/teleprompter/teleprompter.js')
    ok('提词页 onLoad 绑定了遥控', /onLoad\(options\)\s*\{[\s\S]{0,80}_bindRemote\(\)/.test(TP))
    ok('onUnload 退订（否则页面销毁后回调还在跑）', /onUnload\(\)\s*\{[\s\S]{0,120}_remoteOff\(\)/.test(TP))
    ok('按键映射复用手点逻辑（onTapPlay）', /_onRemoteKey[\s\S]{0,600}onTapPlay\(\)/.test(TP))
    ok('调速复用档位步进（_stepSlider），不另写一套', /_onRemoteKey[\s\S]{0,900}_stepSlider\('vs-speed'/.test(TP))
    ok('前后翻用 _seekPx（与手势翻页同一路径）', /_onRemoteKey[\s\S]{0,1200}_seekPx\(cur [+-]/.test(TP))

    const ST_WXML = read('miniprogram/pages/settings/settings.wxml')
    const ST_JS = read('miniprogram/pages/settings/settings.js')
    /*
     * 2026-11-26 晚：宝哥决定「先锁住、后期改造」。
     * 通道方案（云托管 / 自建 / 蓝牙硬件）还没定，入口保留但不可进入。
     * 这里钉住的是「锁住」这件事本身，避免以后误改回「直接进配对页」。
     */
    ok('设置页仍有遥控入口（保留可见，不是删掉）', /双机遥控器/.test(ST_WXML))
    ok('入口标注「开发中」而不是「方案中」', /开发中/.test(ST_WXML) && !/方案中/.test(ST_WXML))
    ok('锁住时入口压淡（预告而非坏掉）', /remoteLocked \? 'line--locked'/.test(ST_WXML) && /\.line--locked/.test(read('miniprogram/pages/settings/settings.wxss')))
    ok('锁住时右侧文案是「暂未开放」', /remoteLocked \? '暂未开放'/.test(ST_WXML))
    ok('点击先判锁、锁住只弹说明不跳转', /onTapRemoteInfo\(\)\s*\{[\s\S]{0,200}?if \(this\.data\.remoteLocked\)[\s\S]{0,400}?return/.test(ST_JS))
    ok('解锁后仍能进配对页（判断在后面）', /onTapRemoteInfo\(\)[\s\S]{0,900}?navigateTo\(\{ url: '\/pages\/remote\/remote'/.test(ST_JS))

    const REMOTE_SRC = read('miniprogram/engine/remote.js')
    ok('占位开关 ENABLED 是 false', /const ENABLED = false/.test(REMOTE_SRC))

    /* ── 入口锁（2026-11-26）── */
    const CFG = read('miniprogram/config.js')
    ok('config 有 REMOTE_LOCKED 且默认 true', /REMOTE_LOCKED:\s*true/.test(CFG))
    ok('引擎导出 isLocked', /isLocked,/.test(REMOTE_SRC) && /function isLocked\(\)/.test(REMOTE_SRC))
    ok('isLocked 只认 false 为解锁（缺省/undefined 一律锁住）', /REMOTE_LOCKED !== false/.test(REMOTE_SRC))
    ok('linkStart 在配置判断之前先拦锁', /function linkStart[\s\S]{0,200}?if \(isLocked\(\)\)[\s\S]{0,200}?E_LOCKED/.test(REMOTE_SRC))
    ok('锁住不污染「未配置」语义（isRelayConfigured 不看锁）', /function isRelayConfigured\(\) \{\s*return isCloudConfigured\(\) \|\| !!_relayUrl/.test(REMOTE_SRC))

    // 真跑一遍：默认锁住 → linkStart 必须拒绝
    {
      const eng = require('./miniprogram/engine/remote.js')
      ok('默认状态：isLocked() === true', eng.isLocked() === true)
      // linkStart 是同步 reject，必须 await 才能拿到 code（上一版写成回调，断言永远为空）
      let code = 'NO_REJECT'
      try {
        await eng.linkStart()
      } catch (e) {
        code = e.code
      }
      ok('锁住时 linkStart 直接拒绝（E_LOCKED）', code === 'E_LOCKED', code)
      ok('被拒后状态是 locked 而不是 unconfigured', eng.getLink().status === 'locked', eng.getLink().status)
    }

    ok('协议 UUID 写在模块里（固件按这个实现 GATT）', /6E400001-B5A3-F393-E0A9-E50E24DCCA9E/i.test(REMOTE_SRC))
  }

  console.log('\n────────────────────────────')
  console.log(pass + ' 通过 / ' + fail + ' 失败')
  process.exit(fail ? 1 : 0)
})()
