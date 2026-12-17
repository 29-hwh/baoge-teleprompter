const prefs = require('./engine/prefs.js')

App({
  globalData: {
    // 页面间传递台本对象（可能很大），不走 url 参数
    currentScript: null,
    prefs: null,
    // 界面主题：'light' | 'dark'。页面 onShow 时读它，切到后台再回来也能跟上
    theme: 'light'
  },

  onLaunch() {
    this.globalData.prefs = prefs.load()
    this.globalData.theme = this.globalData.prefs.uiTheme === 'dark' ? 'dark' : 'light'
    // 首帧就把「下拉回弹区」的底色对齐，否则浅色首页往下拉会露出黑底
    this.applyWindowBg(this.globalData.theme)
  },

  onShow() {
    // 从后台回到前台时刷新偏好，避免设置页改动未生效
    if (!this.globalData.prefs) {
      this.globalData.prefs = prefs.load()
      this.globalData.theme = this.globalData.prefs.uiTheme === 'dark' ? 'dark' : 'light'
    }
  },

  onHide() {},

  onError(msg) {
    console.error('[宝哥提词器] 全局错误:', msg)
  },

  /**
   * 当前界面主题。任何页面都能安全调用 ——
   * 老页面缓存或 harness 里没有 globalData 时兜底 light，不会因为读不到就白屏。
   */
  getTheme() {
    const t = this.globalData && this.globalData.theme
    return t === 'dark' ? 'dark' : 'light'
  },

  /**
   * 设置界面主题：先写内存、再落盘。
   * 顺序不能反 —— 落盘是同步 IO，先写内存能让界面立刻响应，
   * 手指抬起时颜色已经变了，不用等一次 IO。
   */
  setTheme(theme) {
    const next = theme === 'dark' ? 'dark' : 'light'
    this.globalData.theme = next
    this.globalData.prefs = prefs.patch({ uiTheme: next })
    this.applyWindowBg(next)
    return next
  },

  /**
   * 同步「下拉回弹 / 上拉露底」的颜色与 loading 点。
   *
   * app.json 里只能写一份静态值，而我们是日夜两套主题 ——
   * 静态值设黑，浅色首页下拉就露黑底；设浅色，深色页面上拉又露白边。
   * 所以按主题动态改。custom 导航栏页面（首页/编辑页/提词页）同样生效：
   * 这个 API 改的是页面容器外层，不是导航栏。
   *
   * 两个 API 都要 try：老基础库没有（setBackgroundColor 2.1.0 起）。
   */
  applyWindowBg(theme) {
    const dark = theme === 'dark'
    const bg = dark ? '#000000' : '#F2F2F7'
    try {
      if (typeof wx.setBackgroundColor === 'function') {
        wx.setBackgroundColor({
          backgroundColor: bg,
          backgroundColorTop: bg, // iOS 下拉
          backgroundColorBottom: bg // iOS 上拉
        })
      }
      if (typeof wx.setBackgroundTextStyle === 'function') {
        wx.setBackgroundTextStyle({ textStyle: dark ? 'light' : 'dark' })
      }
    } catch (e) {
      /* 个别机型/基础库不支持，退回 app.json 的静态值，不影响功能 */
    }
  },

  /** 日 / 夜翻转，返回翻转后的值 */
  toggleTheme() {
    return this.setTheme(this.getTheme() === 'dark' ? 'light' : 'dark')
  },

  /**
   * 统一更新偏好：合并补丁、写本地存储、同步内存
   * @param {Object} patch 局部偏好
   * @returns {Object} 合并后的完整偏好
   */
  updatePrefs(patch) {
    this.globalData.prefs = prefs.patch(patch)
    return this.globalData.prefs
  }
})
