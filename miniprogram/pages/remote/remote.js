/**
 * 双机遥控 · 主机端
 * ============================================================================
 * 职责边界（重要）：
 *   本页只管「把配对码给用户看」和「开/关连接」。
 *   按键处理在提词页（`_onRemoteKey`），因为遥控要能控制正在播放的那一页。
 *   所以离开本页**不会断开**连接 —— 只有点「关闭遥控」才断。
 *
 * 连接本身由 engine/remote.js 维护（模块级单例），页面只是它的一个视图。
 */
'use strict'
const remote = require('../../engine/remote.js')
const config = require('../../config.js')

/** 状态 → 文案 / 颜色档位（wxml 用 statusKind 拼 class） */
const STATUS_TEXT = {
  // 锁住（config.REMOTE_LOCKED）时直达本页会看到这一条。
  // 正常情况下进不来（设置页入口已被拦），但保留文案便于开发者调试。
  locked: '功能未开放',
  unconfigured: '未配置服务器',
  idle: '未开启',
  connecting: '连接中…',
  waiting: '等待遥控机',
  connected: '遥控机在线',
  reconnecting: '重连中…',
  conflict: '房间被占用',
  error: '连接失败'
}
const STATUS_KIND = {
  locked: 'warn',
  unconfigured: 'warn',
  idle: 'idle',
  connecting: 'warn',
  waiting: 'warn',
  connected: 'ok',
  reconnecting: 'warn',
  conflict: 'err',
  error: 'err'
}

Page({
  data: {
    dark: false,
    configured: false,
    on: false,
    roomChars: [],
    remoteUrl: '',
    statusText: '未开启',
    statusKind: 'idle',
    rtt: 0,
    // 云托管副本为 0 时，首次连接要等容器起来（3–10 秒）。
    // 超过 4 秒还没通就把状态写成「正在唤醒服务器」，别让人以为坏了。
    warm: false
  },

  onLoad() {
    // 订阅连接状态变化：引擎推送，页面只负责渲染
    this._off = remote.onKey((e) => {
      if (e && e.type === 'link') this._render()
    })
  },

  onShow() {
    this._syncTheme()
    // 上次开着就自动恢复（切后台、杀进程后回来都靠这一步）
    if (remote.isLinkOn()) {
      remote.linkStart().catch(() => {})
    }
    this._render()
  },

  onUnload() {
    clearTimeout(this._warmTimer)
    this._warmTimer = null
    // 只退订视图，**不断连接**：遥控要能在提词页继续用
    if (this._off) {
      this._off()
      this._off = null
    }
  },

  /** 主题跟随全局；本页用系统导航栏，颜色得单独同步 */
  _syncTheme() {
    let dark = false
    // app 必须提到 try 外面：下面 applyWindowBg 要用它，
    // 原来 const 写在 try 里，出去就是未声明变量（直接 ReferenceError）
    let app = null
    try {
      app = getApp()
      dark = !!(app && typeof app.getTheme === 'function' && app.getTheme() === 'dark')
    } catch (e) {
      dark = false
    }
    if (this.data.dark !== dark) this.setData({ dark })
    if (app && typeof app.applyWindowBg === 'function') app.applyWindowBg(dark ? 'dark' : 'light')
    if (typeof wx.setNavigationBarColor === 'function') {
      try {
        wx.setNavigationBarColor({
          frontColor: dark ? '#ffffff' : '#000000',
          backgroundColor: dark ? '#000000' : '#F2F2F7'
        })
      } catch (e) {
        /* 个别基础库不支持，忽略 */
      }
    }
  },

  /** 把引擎状态映射成界面。所有文案只在这里生成，wxml 不做判断 */
  _render() {
    const link = remote.getLink()
    const status = link.configured ? link.status : 'unconfigured'
    const room = link.room || remote.getRoom()
    const warming = this.data.warm && (status === 'connecting' || status === 'reconnecting')
    this.setData({
      configured: link.configured,
      on: link.wanted,
      roomChars: room ? room.split('') : [],
      remoteUrl: this._remoteUrl(),
      statusText: warming ? '正在唤醒服务器…' : STATUS_TEXT[status] || '未知状态',
      statusKind: STATUS_KIND[status] || 'idle',
      rtt: link.rtt || 0,
      warm: warming
    })
    this._armWarm(status)
  },

  /**
   * 遥控机该打开的网址。
   * 统一由 engine/remote.js 推导（云托管用公网域名，自建中继从 wss 反推），
   * 页面不再自己解析协议 —— 否则同一份规则要维护两处，早晚不一致。
   */
  _remoteUrl() {
    return remote.getRemoteUrl ? remote.getRemoteUrl() : ''
  },

  /**
   * 冷启动提示：连接超过 4 秒还没进入 waiting，就把状态改成「正在唤醒服务器」。
   * 只在云托管副本缩到 0 时才会出现，普通自建中继不会触发（它 1 秒内就通）。
   */
  _armWarm(status) {
    const cold = status === 'connecting' || status === 'reconnecting'
    if (!cold) {
      clearTimeout(this._warmTimer)
      this._warmTimer = null
      if (this.data.warm) this.setData({ warm: false })
      return
    }
    if (this._warmTimer || this.data.warm) return
    this._warmTimer = setTimeout(() => {
      this._warmTimer = null
      const st = remote.getLink().status
      if (st === 'connecting' || st === 'reconnecting') this.setData({ warm: true, statusText: '正在唤醒服务器…' })
    }, 4000)
  },

  onToggle() {
    clearTimeout(this._warmTimer)
    this._warmTimer = null
    if (this.data.warm) this.setData({ warm: false })
    if (this.data.on) {
      remote.linkStop()
    } else {
      remote.linkStart().catch((e) => {
        wx.showToast({ title: (e && e.message) || '连接失败', icon: 'none' })
      })
    }
    this._render()
  },

  /**
   * 换一个配对码。
   * 换码 = 换房间，旧码立刻作废（对面会被踢下线），所以要提示一句。
   */
  onRegen() {
    const wasOn = this.data.on
    wx.showModal({
      title: '换一个配对码？',
      content: '旧码会立刻失效，已经连上的遥控机会断开，需要用新码重连。',
      confirmText: '换',
      success: (res) => {
        if (!res.confirm) return
        remote.linkStop()
        remote.setRoom(remote.genRoom())
        if (wasOn) remote.linkStart().catch(() => {})
        this._render()
      }
    })
  },

  onCopyUrl() {
    const url = this._remoteUrl()
    if (!url) return
    wx.setClipboardData({
      data: url,
      success: () => wx.showToast({ title: '网址已复制', icon: 'none' })
    })
  }
})
