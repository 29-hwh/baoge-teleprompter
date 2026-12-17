/**
 * 设备性能分级（低端机适配的唯一判定源）
 * ============================================================================
 * 为什么要有这一个文件
 *   同一个提词页，在旗舰机上是满帧丝滑，在 2GB 内存的老红米上会「一顿一顿」。
 *   差别不在功能，在预算：低端机主线程每秒能承受的 setData 次数、能一次性
 *   过桥的节点数，只有旗舰机的三分之一左右。
 *
 *   与其按机型名猜（`model` 字符串既不全也过时），不如用微信自己给的
 *   `benchmarkLevel`（安卓性能等级 0–100+）与 `memorySize`（MB）分档。
 *   iOS 的 benchmarkLevel 恒为 -1，只能靠内存兜底判断。
 *
 * 三条纪律
 *   1) 判档结果全局只读一次并缓存 —— 每次滚帧都去 getDeviceInfo 等于自己制造卡顿；
 *   2) 拿不到信息时**一律当正常机** —— 降级是优化，不是功能；宁可少降，不可误降；
 *   3) 对外只暴露「能力」而不是「等级」：调用方问「几毫秒一帧」，
 *      不关心这台机器叫什么名字，将来加档位也不用改业务代码。
 */

/** 低端判定：安卓性能等级 ≤ 该值（0–100+，微信安卓侧打分） */
const LOW_BENCHMARK = 10
/** 低端判定：总内存 ≤ 该值（MB）。iOS 无 benchmarkLevel，用内存兜底 */
const LOW_MEMORY_MB = 2048

let _cache = null

/** 读设备信息。优先新接口 getDeviceInfo（getSystemInfoSync 已废弃且更慢）。 */
function _read() {
  let info = {}
  try {
    if (typeof wx === 'undefined') return {}
    if (typeof wx.getDeviceInfo === 'function') {
      info = wx.getDeviceInfo() || {}
      // benchmarkLevel / memorySize 在老基础库的 getDeviceInfo 里可能缺失。
      // 只在真的缺时再补一次 getSystemInfoSync，避免多一次同步调用。
      const missBench = typeof info.benchmarkLevel !== 'number'
      const missMem = typeof info.memorySize !== 'number'
      if ((missBench || missMem) && typeof wx.getSystemInfoSync === 'function') {
        const old = wx.getSystemInfoSync() || {}
        if (missBench && typeof old.benchmarkLevel === 'number') info.benchmarkLevel = old.benchmarkLevel
        if (missMem && typeof old.memorySize === 'number') info.memorySize = old.memorySize
      }
      return info
    }
    if (typeof wx.getSystemInfoSync === 'function') return wx.getSystemInfoSync() || {}
  } catch (e) {
    /* 读不到就当正常机，见纪律 2 */
  }
  return info
}

/**
 * 判档。返回 { low, benchmark, memory, reason }
 * reason 只用于日志/测试排查，不参与任何业务判断。
 */
function _detect() {
  const info = _read()
  const bench = typeof info.benchmarkLevel === 'number' ? info.benchmarkLevel : -1
  const mem = typeof info.memorySize === 'number' ? info.memorySize : 0

  // devtools 里 benchmarkLevel 是 -1、memorySize 常为 0 —— 判成正常机，
  // 否则开发时看到的帧率会和真机不一样，改出来的东西没法信。
  let low = false
  let reason = 'ok'
  if (bench > 0 && bench <= LOW_BENCHMARK) {
    low = true
    reason = 'benchmark=' + bench
  } else if (mem > 0 && mem <= LOW_MEMORY_MB) {
    low = true
    reason = 'memory=' + mem + 'MB'
  }
  return { low, benchmark: bench, memory: mem, reason }
}

function info() {
  if (!_cache) _cache = _detect()
  return _cache
}

/** 是否低端机 */
function isLow() {
  return info().low
}

/**
 * 提词页（以及任何逐帧动画）的定时器间隔，单位 ms。
 *   正常机 16ms（≈60fps）；低端机 33ms（≈30fps）。
 *
 * 为什么低端机可以只要 30fps：提词是**匀速平移的纯文字**，
 * 30fps 下每帧位移仍然小于一个字宽，肉眼分不出 60 与 30；
 * 但主线程唤醒次数减半、跨线程 setData 减半，掉帧反而消失。
 */
function frameMs() {
  return isLow() ? 33 : 16
}

/** 首页列表首屏与每次追加的条数。低端机少渲染一半，首屏更快出来 */
function listChunk() {
  return isLow() ? 24 : 40
}

/** 提词页向遥控端推送「念到哪」的最小间隔（ms）。低端机放宽，省 WiFi 与序列化开销 */
function remotePushMs() {
  return isLow() ? 320 : 200
}

/** 单次 setData 里「逐键同步正文」的上限字数（见 pages/edit）。低端机收紧 */
function liveInputMax() {
  return isLow() ? 2048 : 4096
}

/**
 * 编辑页「停手多久才重新识别角色」的防抖延迟（ms）。
 * 低端机放长：400ms 时往往正好压在键盘还在处理拼音候选的时刻，
 * 一次全稿重排（几万字要几十毫秒）就会让下一个字迟迟不出来。
 */
function editRecalcMs() {
  return isLow() ? 700 : 400
}

/** 测试用：清掉缓存后重新判档 */
function reset() {
  _cache = null
}

module.exports = {
  info,
  isLow,
  frameMs,
  listChunk,
  remotePushMs,
  liveInputMax,
  editRecalcMs,
  reset,
  LOW_BENCHMARK,
  LOW_MEMORY_MB
}
