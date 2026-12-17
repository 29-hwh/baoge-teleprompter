/**
 * 像素标尺的档位表（2026-11-30）
 * ============================================================================
 * 小米 15 实机反馈两件事，其实是同一个根因：
 *
 *   「最大只能设到 125，拉到 125 之后滑块上面还有很大空余」
 *   「想调到 20 以下，让速度更精细」
 *
 * 因为像素标尺（0–125，1 单位 = 4px/s）当时借用了 CPM 的档位表（20–1500）：
 *   · 125 在 CPM 表里只排第 8 档（120）→ 拇指停 35%，上面 65% 是死区；
 *   · 表里最小是 20，`_valueOfIndex(0)` 返回 20 → 根本调不出 20 以下。
 *
 * 这个文件钉住三件事：范围对得上、拉满能到顶、低速段够细。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const timeline = require('./miniprogram/engine/timeline.js')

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

/** 与页面 _stepsIndexNear 同一算法：找最近档 */
function indexNear(steps, v) {
  let best = 0
  let bestD = Infinity
  for (let i = 0; i < steps.length; i++) {
    const d = Math.abs(steps[i] - v)
    if (d < bestD) {
      bestD = d
      best = i
    }
  }
  return best
}
/** 与页面 _pctOfIndex 同一公式 */
function pctOf(steps, v) {
  const n = steps.length
  if (n < 2) return 0
  return Math.round((indexNear(steps, v) / (n - 1)) * 1000) / 10
}

console.log('\n═══ 1. 表本身 ═══')
{
  const S = timeline.LEGACY_SPEED_STEPS
  ok('存在像素标尺档位表', Array.isArray(S) && S.length > 20, S && S.length)
  ok('单调递增无重复', S.every((v, i) => i === 0 || v > S[i - 1]))
  ok('从 0 起（能拖到完全静止）', S[0] === 0, S[0])
  ok('到 125 止（与 LEGACY_SPEED_MAX 一致）', S[S.length - 1] === timeline.LEGACY_SPEED_MAX, S[S.length - 1])
  ok('全部落在 [MIN, MAX] 内', S.every((v) => v >= timeline.LEGACY_SPEED_MIN && v <= timeline.LEGACY_SPEED_MAX))

  // 像素标尺的 clamp 只保留一位小数，不像 CPM 会取整到 10 ——
  // 所以这里允许非 10 倍数（写死 10 倍数反而会让拇指与值脱节）
  const cpm = timeline.SPEED_STEPS
  ok('没有误用 CPM 的档位表（两张表必须不同）', S !== cpm && S[S.length - 1] !== cpm[cpm.length - 1])
}

console.log('\n═══ 2. 滑块行程（这次反馈的核心）═══')
{
  const S = timeline.LEGACY_SPEED_STEPS
  ok('拉到最大值时拇指在顶端 100%', pctOf(S, 125) === 100, pctOf(S, 125) + '%')
  ok('拖到底时拇指在最底 0%', pctOf(S, 0) === 0, pctOf(S, 0) + '%')
  ok('超出上限不会跑出轨道（钳在 100%）', pctOf(S, 125) <= 100)

  // 旧表（CPM）的错位程度，作为对照：证明这个 bug 真实存在过
  ok('旧表下 125 只到 35%（复现原 bug）', pctOf(timeline.SPEED_STEPS, 125) <= 40, pctOf(timeline.SPEED_STEPS, 125) + '%')
}

console.log('\n═══ 3. 低速段精度（「20 以下」）═══')
{
  const S = timeline.LEGACY_SPEED_STEPS
  const low = S.filter((v) => v < 20)
  ok('20 以下至少有 10 档', low.length >= 10, low.length + ' 档')
  ok('20 以下最大档距 ≤ 1（每档差 4px/s 以内）', low.slice(1).every((v, i) => v - low[i] <= 1))
  ok('最小可调就是 0，不是 20', S[0] === 0)
  ok('旧表里 0 会被夹到 20（复现「调不出 20 以下」）', timeline.SPEED_STEPS[indexNear(timeline.SPEED_STEPS, 0)] === 20,
    timeline.SPEED_STEPS[indexNear(timeline.SPEED_STEPS, 0)])

  // 常用值必须能停住
  const want = [0, 2, 5, 8, 10, 15, 20, 30, 50, 80, 125]
  const missing = want.filter((v) => S.indexOf(v) < 0)
  ok('常用速度都能精确停住', missing.length === 0, missing.join(',') || '齐')

  // 1 单位 = 4px/s：换算成人能理解的速度
  const pxPerSec = (u) => u * timeline.LEGACY_PX_PER_SEC
  ok('20 单位 = 80px/s', pxPerSec(20) === 80)
  ok('5 单位 = 20px/s（细读可用）', pxPerSec(5) === 20)
}

console.log('\n═══ 4. 页面侧接线 ═══')
{
  const PAGE = read('miniprogram/pages/teleprompter/teleprompter.js')
  ok('像素分支用专属表', /speedUnit === 'px'[\s\S]{0,500}?steps: timeline\.LEGACY_SPEED_STEPS/.test(PAGE))
  ok('CPM 分支仍用 CPM 表', /min: timeline\.CPM_MIN[\s\S]{0,400}?steps: timeline\.SPEED_STEPS/.test(PAGE))
  ok('像素分支不再误用 SPEED_STEPS', !/LEGACY_SPEED_MIN[\s\S]{0,300}?steps: timeline\.SPEED_STEPS/.test(PAGE))

  const TL = read('miniprogram/engine/timeline.js')
  ok('档位表已导出', /LEGACY_SPEED_STEPS,/.test(TL))
}

console.log('\n────────────────────────────')
console.log(`${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
