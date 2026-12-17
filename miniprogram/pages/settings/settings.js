/**
 * 设置页（2026-10-28 去重后）
 * ============================================================================
 * 本页**不再持有任何设置项**，只做两件事：
 *   1. 告诉用户「字号/速度/配色/行距/…」都已经在提词页 ☰ 菜单里；
 *   2. 提供直达最近一篇台本提词页（并自动展开菜单）的入口。
 *
 * 为什么必须删：两页原本各改一套存档 —— 本页写 prefs_v1，提词页菜单写
 * tp_settings_v1，同一件事两个真源。用户在设置页改完字号，提词页纹丝不动，
 * 比"没有这个入口"更伤。现在唯一真源是 tp_settings_v1（菜单页）。
 * 仍然保留在 prefs_v1 的「智能总闸 / 角色高亮」由菜单页读写同一份 prefs，不存在双份。
 */
const store = require('../../engine/store.js')
const util = require('../../utils/util.js')
const remote = require('../../engine/remote.js')

/** 「去哪改」静态指引：只读文案，不是控件，避免又长成第二个开关面板 */
const GROUPS = [
  { title: '速度 / 字号 / 行距 / 字距', where: '菜单 · 第一排' },
  { title: '对齐 / 台词区宽度', where: '菜单 · 第二排' },
  { title: '加粗 / 字体 / 配色', where: '菜单 · 三四排' },
  { title: '指示线 / 镜像 / 循环 / 聚焦', where: '菜单 · 中段' },
  { title: '倒计时 / 声控 / 智能总闸 / 常亮', where: '菜单 · 后段' },
  { title: '横竖屏切换', where: '菜单 · 顶部' }
]

Page({
  data: {
    version: '',
    total: 0,
    groups: GROUPS,
    // 界面主题：跟随首页右上角的切换
    dark: false,
    // 遥控入口是否锁住（见 config.REMOTE_LOCKED）：锁住时入口压淡、点了只弹说明
    remoteLocked: true
  },

  onLoad() {
    this.setData({
      version: this._version(),
      remoteLocked: remote.isLocked ? remote.isLocked() : true
    })
  },

  /**
   * 遥控入口。
   *
   * 2026-11-26 起功能封存（通道方案未定：云托管 / 自建 / 蓝牙硬件），
   * 入口保留但点不进去 —— 直接隐藏反而会让「以后要做」这件事无从体现，
   * 而让人点进一个半成品配对页、里面没有一个通道能连通，更糟。
   *
   * 解锁只改 config.REMOTE_LOCKED = false，这里不用动。
   */
  onTapRemoteInfo() {
    if (this.data.remoteLocked) {
      wx.showModal({
        title: '功能开发中',
        content: '遥控通道方案还在确定（蓝牙/网络两种走法），暂时没有开放。开放后从这里直接进入配对页。',
        showCancel: false,
        confirmText: '知道了'
      })
      return
    }
    wx.navigateTo({ url: '/pages/remote/remote' })
  },

  onShow() {
    let total = 0
    try {
      total = store.list().length
    } catch (e) {
      total = 0
    }
    this.setData({ total: total })
    this._syncTheme()
  },

  /**
   * 跟随全局主题，并同步系统导航栏配色。
   * 本页用的是系统导航栏（非 custom），颜色只能靠 wx.setNavigationBarColor 改，
   * 不同步的话会出现「内容黑、导航白」的割裂。
   */
  _syncTheme() {
    const app = getApp()
    const theme = app && typeof app.getTheme === 'function' ? app.getTheme() : 'light'
    const dark = theme === 'dark'
    if (this.data.dark !== dark) this.setData({ dark })
    // 回弹区颜色（本页是系统导航栏，回弹区与导航栏要一致）
    if (app && typeof app.applyWindowBg === 'function') app.applyWindowBg(theme)
    if (typeof wx.setNavigationBarColor === 'function') {
      try {
        wx.setNavigationBarColor({
          frontColor: dark ? '#ffffff' : '#000000',
          backgroundColor: dark ? '#000000' : '#F2F2F7'
        })
      } catch (e) {
        /* 部分基础库不支持，忽略 */
      }
    }
  },

  _version() {
    try {
      const info = wx.getAccountInfoSync ? wx.getAccountInfoSync() : null
      const v = info && info.miniProgram && info.miniProgram.version
      return v || '开发版'
    } catch (e) {
      return '开发版'
    }
  },

  /**
   * 直接打开最近一篇台本的提词页并展开菜单。
   * 没有台本时不硬跳（提词页会 toast「台本不存在」再退回来，体验更差），
   * 直接提示去首页新建。
   */
  onTapOpenMenu() {
    let list = []
    try {
      list = util.sortByEpisode(store.list())
    } catch (e) {
      list = []
    }
    if (!list.length) {
      util.toast('还没有台本，先回首页新建一篇')
      return
    }
    const id = list[0].id
    wx.navigateTo({
      url: '/pages/teleprompter/teleprompter?id=' + id + '&menu=1',
      fail: () => util.toast('打开失败，请回首页点台本进入')
    })
  }
})
