#!/usr/bin/env node
/**
 * 把本地 SVG 转成透明背景 PNG（给小程序 <image> 用）。
 *
 * 为什么不用 SVG 直出：
 *   小程序 <image> 对 svg 的支持一直不稳（低版本基础库、部分安卓会白屏），
 *   PNG 最稳且可控；这里用 Chrome 以 2.5 倍渲染，保证任何显示尺寸都不糊。
 *
 * 用法：node tools/svg2png.js <svg> <out.png> [倍率]
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const [svgPath, outPath, scaleIn = 2.5] = process.argv.slice(2)
if (!svgPath || !outPath) {
  console.error('用法：node tools/svg2png.js <svg> <out.png> [倍率]')
  process.exit(1)
}

// 从 SVG 头里读 viewBox，决定画布比例
const svg = fs.readFileSync(svgPath, 'utf8')
const vb = (svg.match(/viewBox="([^"]+)"/) || [])[1]
if (!vb) throw new Error('SVG 缺少 viewBox：' + svgPath)
const [, , vw, vh] = vb.trim().split(/\s+/).map(Number)
const scale = Number(scaleIn) || 2.5
const W = Math.round(vw * scale)
const H = Math.round(vh * scale)

const udd = fs.mkdtempSync(path.join(os.tmpdir(), 'svg2png-'))
const proc = spawn(
  CHROME,
  ['--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars', '--no-first-run',
   '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${udd}`, 'about:blank'],
  { stdio: 'ignore' }
)
const portFile = path.join(udd, 'DevToolsActivePort')
const deadline = Date.now() + 20000
while (!fs.existsSync(portFile) || fs.readFileSync(portFile, 'utf8').trim().split('\n').length < 2) {
  if (Date.now() > deadline) throw new Error('Chrome 启动超时')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
}
const port = +fs.readFileSync(portFile, 'utf8').trim().split('\n')[0]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

;(async () => {
  let wsUrl
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const p = list.find((t) => t.type === 'page')
      if (p) { wsUrl = p.webSocketDebuggerUrl; break }
    } catch {}
    await sleep(50)
  }
  const ws = new WebSocket(wsUrl)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res)
    ws.addEventListener('error', () => rej(new Error('WS 失败')))
  })
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    let m
    try { m = JSON.parse(ev.data) } catch { return }
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id)
      pending.delete(m.id)
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)
    }
  })
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const mid = ++id
      pending.set(mid, { resolve, reject })
      ws.send(JSON.stringify({ id: mid, method, params }))
      setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); reject(new Error(method + ' 超时')) } }, 20000)
    })

  // 包一层 HTML：透明底 + 图片铺满视口，避免 Chrome 对裸 SVG 做居中缩放
  const holder = path.join(os.tmpdir(), `svgshot-${Date.now()}.html`)
  fs.writeFileSync(holder, `<!doctype html><meta charset="utf-8">
<style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}
img{display:block;width:100vw;height:100vh;object-fit:contain}</style>
<img src="file://${path.resolve(svgPath)}">`)

  await send('Page.enable')
  // 只写 body{background:transparent} 不够：Chrome 的默认底色仍是白的。
  // 必须显式把默认背景设成全透明，否则 omitBackground 拿到的还是 RGB。
  await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } })
  // 只写 body{background:transparent} 不够：Chrome 的默认底色仍是白的。
  // 必须显式把默认背景设成全透明，否则 omitBackground 拿到的还是 RGB。
  await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } })
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false })
  await send('Page.navigate', { url: 'file://' + holder })
  await sleep(600)
  const { data } = await send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true,
    omitBackground: true // 关键：透明底
  })
  fs.writeFileSync(outPath, Buffer.from(data, 'base64'))
  console.log(`已生成 ${path.basename(outPath)} ${W}×${H}`)
  try { fs.unlinkSync(holder) } catch {}
  ws.close()
  proc.kill()
  await sleep(250)
  try { fs.rmSync(udd, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 }) } catch {}
  process.exit(0)
})().catch((e) => {
  console.error('失败:', e.message)
  try { proc.kill() } catch {}
  try { fs.rmSync(udd, { recursive: true, force: true }) } catch {}
  process.exit(1)
})
