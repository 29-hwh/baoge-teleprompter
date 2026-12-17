const store = require('../../engine/store.js')
const parser = require('../../engine/parser.js')
const search = require('../../engine/search.js')
const util = require('../../utils/util.js')
const config = require('../../config.js')
const importSave = require('../../utils/importSave.js')
const device = require('../../engine/device.js')

// 文件夹展开/收起状态持久化键：收起的文件夹 id 集合，存本地，刷新后保持
const COLLAPSED_KEY = 'baoge_folder_collapsed'
// 首屏提示是否已看过（看一次就够，之后永不打扰）
const START_TIP_KEY = 'baoge_start_tip_seen'

Page({
  data: {
    list: [],
    empty: false,
    storageTip: '',
    // 焦点区：最近修改的一篇台本（首页「RECENT / 最近在改」卡）
    // 只做展示，不改任何存储结构；数据来自已有的 updatedAt。
    resume: null,
    // 全库字数（顶栏画像用），格式化后的文本给模板直接渲染
    totalChars: 0,
    totalCharsText: '0',
    // 分区入口：all 全部 / split 拆分台本（Word 拆分导入生成的）/ single 单篇台本
    filter: 'all',
    // totalCount = 全部台本数（不受分区影响）：顶栏概况与「全部」chip 都用它
    totalCount: 0,
    folderCount: 0,
    splitCount: 0,
    singleCount: 0,
    // 文件夹重命名弹窗
    folderRenameVisible: false,
    folderRenameId: '',
    folderRenameName: '',
    // 遥控入口是否收起（config.REMOTE_LOCKED = true 时整个图标不渲染）。
    // 报头位置本就紧，一个灰掉的死按钮比不显示更像「坏了」，
    // 所以首页这一处直接收起来；设置页那处保留压淡态，用来「预告」。
    remoteLocked: config.REMOTE_LOCKED !== false,
    // 页脚信息（底部固定展示，单一来源见 config.js）
    version: 'v' + config.APP_VERSION,
    footerCopyright: `© ${config.COPYRIGHT_YEAR} ${config.COPYRIGHT_OWNER}`,
    footerUpdate: `更新于 ${config.BUILD_DATE}`,
    // ── 异形屏适配 ──
    // 本页是 navigationStyle:custom，页面自己从 y=0 开始画，
    // 所以必须自己躲开状态栏/刘海（顶部）与右上角微信胶囊。
    // headTop = 状态栏高度 + 46px（胶囊带 32px + 上下各 7px 呼吸），
    // 报头整体落在胶囊下方，既不钻刘海也不和「···⊙」打架。
    headTop: 92,
    // 横屏刘海机的左右安全区，交给 CSS 变量拼进内边距
    safeL: 0,
    safeR: 0,
    // 界面主题：onShow 时与全局对齐，右上角点按翻转
    dark: false,
    // 首屏一次性提示（见过就永久关掉）
    showStartTip: false,
    // 分批渲染：首屏只下发这么多条台本，滚到底再追加一批。
    // 台本过百时一次性 setData 整份列表（每条含标题/预览/统计）会明显卡顿，
    // 低端机上表现为「进首页白一下再刷出来」。
    // 档位见 engine/device.js：正常机 40 条，低端机 24 条（少一半 DOM，首屏起得快）。
    renderLimit: device.listChunk(),
    // 低端机标记：只是给样式一个开关（去掉纯装饰的投影/光晕），不改任何信息层级
    low: device.isLow(),
    // 「回到顶部」浮钮：只有滚过一段距离才出现（见 onPageScroll）
    showTopBtn: false,
    // ── 搜索（2026-12-13）──
    // search 只放「输入框里此刻的原文」，用于受控回显与清空按钮；
    // 真正生效的筛选条件在实例上的 _query / _terms（见 _applySearch），
    // 两者故意分开：输入框可以每键回写，列表重算走防抖，互不拖累。
    search: '',
    // 有查询但一条都没命中。与「库里没台本」「分区里没台本」是两件事，文案不能混。
    searchEmpty: false,
    searchEmptyHint: ''
  },

  onLoad() {
    this._syncViewport()
    this._initStartTip()
    if (typeof wx.onWindowResize === 'function') {
      this._onWinResize = () => this._syncViewport()
      wx.onWindowResize(this._onWinResize)
    }
  },

  onUnload() {
    if (this._onWinResize && typeof wx.offWindowResize === 'function') {
      wx.offWindowResize(this._onWinResize)
    }
    // 防抖定时器必须带走：页面已经卸载还去 setData 会报错刷屏
    if (this._searchTimer) {
      clearTimeout(this._searchTimer)
      this._searchTimer = null
    }
  },

  /**
   * 读真实窗口信息算安全区。
   * 不用 env(safe-area-inset-*)：安卓微信恒返回 0，只有 wx.getWindowInfo().safeArea 靠谱。
   */
  _syncViewport() {
    let win = {}
    try {
      win = (typeof wx.getWindowInfo === 'function' && wx.getWindowInfo()) || wx.getSystemInfoSync() || {}
    } catch (e) {
      win = {}
    }
    const statusBar = typeof win.statusBarHeight === 'number' ? win.statusBarHeight : 20
    const winW = win.windowWidth || 375
    const safe = win.safeArea || null
    const headTop = Math.round(statusBar + 46)
    const safeL = safe ? Math.max(0, Math.round(safe.left || 0)) : 0
    const safeR = safe ? Math.max(0, Math.round(winW - (safe.right || winW))) : 0
    if (this.data.headTop === headTop && this.data.safeL === safeL && this.data.safeR === safeR) return
    this.setData({ headTop: headTop, safeL: safeL, safeR: safeR })
  },

  onShow() {
    this._collapsed = new Set(wx.getStorageSync(COLLAPSED_KEY) || [])
    this._syncViewport()
    this._syncTheme()
    this.loadList()
  },

  /**
   * 首屏提示只在「从没见过 + 已经有台本」时出现。
   * 空态本来就有完整引导，再叠一条提示是噪音。
   */
  _initStartTip() {
    let seen = false
    try {
      seen = !!wx.getStorageSync(START_TIP_KEY)
    } catch (e) {
      /* 读不到 storage 就当没见过，多提示一次总比不提示好 */
    }
    if (seen) return
    this.setData({ showStartTip: true })
  },

  /** 点「知道了」或首次操作后关掉，并记进本地，之后不再出现 */
  onCloseStartTip() {
    this.setData({ showStartTip: false })
    try {
      wx.setStorageSync(START_TIP_KEY, 1)
    } catch (e) {
      /* 写失败不影响使用，最多下次再看一次 */
    }
  },

  /**
   * 从全局读主题并落到 data。
   * 只在真的变了才 setData —— setData 会触发整页 diff，
   * 每次 onShow 都无条件写一次等于白跑一趟。
   */
  _syncTheme() {
    const app = getApp()
    const theme = app && typeof app.getTheme === 'function' ? app.getTheme() : 'light'
    const dark = theme === 'dark'
    if (this.data.dark !== dark) this.setData({ dark })
    // 下拉回弹区跟着主题走。app 里设过一次，但这里要兜住「从深色提词页返回」——
    // 返回时那页把回弹区改成了黑，首页不重设就会留一条黑边。
    if (app && typeof app.applyWindowBg === 'function') app.applyWindowBg(theme)
  },

  /**
   * 点按右上角：白/夜翻转。
   * 先改 data 再落盘（app.toggleTheme 内部就是这个顺序），颜色立刻响应；
   * 震动只是确认「点到了」，低端机没有触感反馈时它是唯一反馈。
   */
  /**
   * 双机遥控入口。
   * 这里只负责跳转，具体连接状态在遥控页里管 —— 首页不该被一个
   * 可能重连中的连接拖慢首屏。
   */
  onTapRemote() {
    // 锁住时图标已经不渲染，这里再拦一道：防止以后有别的入口复用它
    if (this.data.remoteLocked) return
    wx.navigateTo({ url: '/pages/remote/remote' })
  },

  onToggleTheme() {
    const app = getApp()
    if (!app || typeof app.toggleTheme !== 'function') return
    const theme = app.toggleTheme()
    this.setData({ dark: theme === 'dark' })
    if (typeof wx.vibrateShort === 'function') {
      try {
        wx.vibrateShort({ type: 'light' })
      } catch (e) {
        /* 部分机型不支持，忽略 */
      }
    }
  },

  /**
   * 触底追加：每次再多给一批（低端机 24 / 正常机 40，见 engine/device.js）。
   * 用 setData 的 callback 再 loadList —— 必须等 renderLimit 落到 data 里，
   * 否则 loadList 读到的还是旧上限，追加不生效。
   */
  onReachBottom() {
    const total = this._visibleTotal || 0
    if (!total || this.data.list.length >= total) return
    const step = device.listChunk()
    this.setData({ renderLimit: (this.data.renderLimit || step) + step }, () => this.loadList())
  },

  /**
   * 滚动监听：只在「跨过阈值」时 setData 一次。
   *
   * 关键在「只在跨过时」——onPageScroll 每帧都会触发（60 次/秒），
   * 若每次都 setData，等于每帧让整页 diff 一遍，低端机上就是滚不动的元凶。
   * 这里用一个本地变量记住上次的显示状态，状态没变就直接 return。
   */
  onPageScroll(e) {
    const top = (e && e.scrollTop) || 0
    // 阈值取一屏左右：刚进来时列表还没滚动，不该有按钮；滚过一屏说明有回顶需求
    const should = top > 600
    if (should === this._showTopBtn) return
    this._showTopBtn = should
    this.setData({ showTopBtn: should })
  },

  /**
   * 一键回顶。
   * duration 给 300ms：低端机上更长的动画会明显掉帧，
   * 低于 200ms 又像「瞬移」，用户会怀疑是不是点错了。
   */
  onBackToTop() {
    wx.pageScrollTo({ scrollTop: 0, duration: 300 })
    this._showTopBtn = false
    this.setData({ showTopBtn: false })
  },

  onPullDownRefresh() {
    this.loadList()
    wx.stopPullDownRefresh()
  },

  /** 生成不重名的文件夹名：基础名 + 序号（同一天多次拆分导入时区分） */
  _uniqueFolderName(base) {
    const names = new Set((store.listFolders() || []).map((f) => f.name))
    if (!names.has(base)) return base
    let n = 2
    while (names.has(`${base}-${n}`)) n++
    return `${base}-${n}`
  },

  loadList() {
    const collapsed = this._collapsed || new Set()
    const all = store.list() // 按 updatedAt 降序（全量：分区计数、全库字数都以它为准）
    const folders = store.listFolders() || [] // 按 createdAt 升序
    const folderIds = new Set(folders.map((f) => f.id))
    // 千分位：模板里不能调函数，格式化必须在 JS 侧算好（等宽数字排版才不抖）
    const fmt = (n) => String(n || 0).replace(/\B(?=(\d{3})+(?!\d))/g, ',')

    // 每篇台本的「重活」（数一遍全文 + 截预览）在同一页面生命周期里只做一次。
    // 从编辑页/提词页退回来必然重新 onShow → loadList，稿子没变就不该再扫一遍全文。
    // 键里带 updatedAt + 正文长度：改过内容一定失效，没改必然命中。
    // 兜底：删掉的台本会在 memo 里留下取不到的条目。超过 600 条整体清空重建，
    // 一次重建的代价（几十篇 × 一遍扫描）远小于常驻一份只增不减的表。
    if (!this._cardMemo || Object.keys(this._cardMemo).length > 600) this._cardMemo = {}
    const memo = this._cardMemo
    const cardBase = (s) => {
      const content = s.content || ''
      const key = (s.updatedAt || 0) + '|' + content.length
      let base = memo[s.id]
      if (!base || base.key !== key) {
        base = { key: key, preview: previewOf(content, 40), chars: parser.countChars(content) }
        memo[s.id] = base
      }
      return base
    }
    const cardOf = (s) => {
      const base = cardBase(s)
      return {
        kind: 'script',
        id: s.id,
        title: s.title,
        preview: base.preview,
        chars: base.chars,
        charsText: fmt(base.chars),
        roleCount: (s.roles || []).length,
        updatedText: util.fromNow(s.updatedAt)
      }
    }

    // 全库字数：必须按「全部台本」算，不能跟着搜索结果缩水 ——
    // 顶栏那个数字是「库里有多少字」，不是「筛出来多少字」。
    // cardBase 走 memo，命中时几乎零成本；冷启动这一次本来也要扫。
    let totalChars = 0
    for (let i = 0; i < all.length; i++) totalChars += cardBase(all[i]).chars

    // ── 搜索过滤 ──
    // terms 来自实例（不来自 data.search）：防抖期间 data 已经变了、筛选条件还没变，
    // 两者混用会出现「输入框有词、列表还是全量」的错位。
    const terms = this._terms || []
    const searching = terms.length > 0
    let raw = all
    if (searching) {
      // 条目键是 id，删掉的台本会留下取不到的残留 —— 和 _cardMemo 同一套兜底阈值
      if (!this._searchCache || Object.keys(this._searchCache).length > 600) this._searchCache = {}
      const cache = this._searchCache
      // 文件夹名命中 → 组内整组放行。
      // 用户搜「好运袁甘哥」要的是那一整组 47 集，而不是标题里恰好带这几个字的零星几篇；
      // 组名只写在文件夹头上，不参与匹配的话这种最常见的一类查找会「什么都没搜到」。
      const hitFolders = new Set()
      for (let i = 0; i < folders.length; i++) {
        if (search.matchText(folders[i].name, terms)) hitFolders.add(folders[i].id)
      }
      raw = all.filter(
        (s) => (s.folderId && hitFolders.has(s.folderId)) || search.matchScript(s, terms, cache)
      )
    }

    // 组块：文件夹按「组内最近活动」降序；组内台本按 createdAt 升序（保持拆分出的文档顺序）
    // 搜索时没命中的文件夹会因为 scripts 为空被下面这行滤掉，正是想要的效果。
    const groups = folders
      .map((f) => ({ folder: f, scripts: raw.filter((s) => s.folderId === f.id) }))
      .filter((g) => g.scripts.length > 0)
      .sort((a, b) => {
        const ma = Math.max.apply(null, a.scripts.map((s) => s.updatedAt || 0))
        const mb = Math.max.apply(null, b.scripts.map((s) => s.updatedAt || 0))
        return mb - ma
      })
    const singles = raw.filter((s) => !s.folderId || !folderIds.has(s.folderId))

    const list = []
    groups.forEach((g) => {
      const latest = Math.max.apply(null, g.scripts.map((s) => s.updatedAt || 0))
      list.push({
        kind: 'folder',
        id: 'f' + g.folder.id,
        fid: g.folder.id,
        name: g.folder.name,
        count: g.scripts.length,
        // 搜索态的 count 是「命中数」，不写清楚会被读成「这组只剩 3 篇」。
        // 模板据此把「3 篇」换成「命中 3」。
        hit: searching,
        updatedText: util.fromNow(latest),
        // 搜索时一律展开：折叠着的结果等于没结果
        collapsed: searching ? false : collapsed.has(g.folder.id)
      })
      // 文件夹收起时只保留组头，隐藏组内台本，方便快速定位
      if (searching || !collapsed.has(g.folder.id)) {
        g.scripts
          .slice()
          .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
          .forEach((s) => list.push(Object.assign(cardOf(s), { inFolder: true })))
      }
    })
    // 组与组之间需要一条「分节说明」：文件夹组最后一张卡和下面的单篇卡之间
    // 原来只靠 14rpx 间距隔开，实机上会被误读成「单篇也属于上面这个文件夹」。
    if (groups.length > 0 && singles.length > 0) {
      list.push({ kind: 'section', id: 'sec-single', name: '单篇台本', count: singles.length })
    }
    singles.forEach((s) => list.push(Object.assign(cardOf(s), { inFolder: false })))

    // 分区入口：全部 / 拆分台本（文件夹里拆出来的）/ 单篇台本。
    // 这三个数字始终按「全库」算：搜索只决定列出哪些，不该让页签上的数字跟着缩水，
    // 否则用户会以为台本被搜没了。
    let splitCount = 0
    const usedFolders = new Set()
    all.forEach((s) => {
      if (s.folderId && folderIds.has(s.folderId)) {
        splitCount++
        usedFolders.add(s.folderId)
      }
    })
    const singleCount = all.length - splitCount
    const folderCount = usedFolders.size

    const filter = this.data.filter || 'all'
    let visible = list
    if (filter === 'split') {
      visible = list.filter((i) => i.kind === 'folder' || i.inFolder)
    } else if (filter === 'single') {
      visible = list.filter((i) => i.kind === 'script' && !i.inFolder)
    }

    // 当前筛选下的真实条数（不受分批限制影响），onReachBottom 用它判断有没有更多
    this._visibleTotal = visible.length

    const sizeKb = Math.round(store.estimateSize() / 1024)

    // 焦点卡：最近修改的一篇（跨文件夹、跨分区，始终指向「你上次动过的稿子」）
    // 搜索态不出现：它占掉小半屏，键盘还弹着，结果全被压在下面。
    const newest = searching ? null : all.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0]
    const resume = newest ? cardOf(newest) : null
    // 续播进度：0-1 存在独立的进度键里（store.getPosition），不占台本大表。
    // 只给「读到一半」的稿子显示进度条 —— 没读过（<2%）和已读完（>99.5%）都不显示，
    // 否则大卡上一条 1% 或 100% 的进度条只会让人以为哪里出错了。
    if (resume) {
      const pos = Math.max(0, Math.min(1, store.getPosition(newest.id) || 0))
      resume.progressPct = Math.round(pos * 100)
      resume.hasProgress = pos > 0.02 && pos < 0.995
    }

    // 只在超出上限时切片；没超就整份下发，不多一次拷贝
    const limit = this.data.renderLimit || device.listChunk()
    const shown = visible.length > limit ? visible.slice(0, limit) : visible

    const noRes = visible.length === 0 && searching
    this.setData({
      list: shown,
      // 「扣掉搜索之后还是 0」才算真空态；否则会同时出现「没有台本」和「没有搜到」两个提示
      empty: visible.length === 0 && !searching,
      searchEmpty: noRes,
      searchEmptyHint: noRes ? this._emptyHint() : '',
      totalCount: all.length,
      folderCount: folderCount,
      splitCount: splitCount,
      singleCount: singleCount,
      resume: resume,
      totalChars: totalChars,
      totalCharsText: fmt(totalChars),
      storageTip: sizeKb > 2048 ? `本地已占用约 ${sizeKb}KB，建议清理不用的台本` : ''
    })
  },

  /**
   * 搜不到时的引导文案。
   * 分两种：分区里没有 ≠ 库里没有 —— 后者要教他换词，前者要教他换分区。
   */
  _emptyHint() {
    const q = String(this.data.search || '').trim()
    if (this.data.filter === 'split' || this.data.filter === 'single') {
      const seg = this.data.filter === 'split' ? '拆分' : '单篇'
      return `当前「${seg}」分区里没有匹配「${q}」的台本，切到「全部」再试试`
    }
    // 一行放得下（375 宽实测）：折成「都能搜」孤零零一行反而像没写完
    return '换个词试试 —— 台本名和台词都能搜'
  },

  /** 切换分区：全部 / 拆分台本 / 单篇台本 */
  onSwitchFilter(e) {
    const key = e.currentTarget.dataset.key || 'all'
    if (key === this.data.filter) return
    // 换分区等于换一份列表，分批上限要退回起点，否则会继承上一个分区的进度
    this.setData({ filter: key, renderLimit: device.listChunk() })
    this.loadList()
  },

  /* ══════════════════════════════════════════════════════════════
   * 搜索
   * ──────────────────────────────────────────────────────────────
   * 输入框每键都回写（受控，才能清空），但「重算列表」走防抖：
   * 台本过百时一次筛选要扫几百万字符，跟着每个按键跑会让输入法联想卡顿。
   * 防抖窗口给 110ms（低端机 180ms）—— 短于人的停顿，看起来就是实时的。
   * ══════════════════════════════════════════════════════════════ */

  onSearchInput(e) {
    // 只改输入框的值，不碰列表：列表在防抖窗口结束时统一算
    const v = String((e.detail && e.detail.value) || '')
    this.setData({ search: v })
    if (this._searchTimer) clearTimeout(this._searchTimer)
    this._searchTimer = setTimeout(() => {
      this._searchTimer = null
      this._applySearch(this.data.search)
    }, device.isLow() ? 180 : 110)
  },

  /** 键盘右下角「搜索」：不等防抖，立刻出结果 */
  onSearchConfirm() {
    if (this._searchTimer) {
      clearTimeout(this._searchTimer)
      this._searchTimer = null
    }
    this._applySearch(this.data.search)
  },

  /**
   * 立刻清空。
   * 必须先杀掉防抖定时器 —— 否则 110ms 后那次回调会拿着清空前的旧值再筛一遍，
   * 表现为「点了 × 又自己跳回来」，很难复现的那种 bug。
   */
  onClearSearch() {
    if (this._searchTimer) {
      clearTimeout(this._searchTimer)
      this._searchTimer = null
    }
    this._query = ''
    this._terms = []
    this.setData({ search: '', renderLimit: device.listChunk() })
    this.loadList()
  },

  /**
   * 生效一次筛选。
   * 查询串没变就直接返回 —— 输入法常把同一次输入拆成多段事件（拼音上屏、联想替换），
   * 内容一样却重跑一遍全库扫描是纯浪费。
   */
  _applySearch(raw) {
    const q = String(raw || '').trim()
    if (q === (this._query || '')) return
    this._query = q
    this._terms = search.termsOf(q)
    // 换了一份结果集，分批上限退回起点（否则会继承上一份结果滚到一半的进度）
    this.setData({ renderLimit: device.listChunk() })
    this.loadList()
  },

  /**
   * 新建台本：只进编辑页，不立即落盘。
   * 用户直接返回时不留空台本，避免列表里堆一堆「未命名」。
   */
  onTapNew() {
    if (this.data.showStartTip) this.onCloseStartTip()
    wx.navigateTo({ url: '/pages/edit/edit?isNew=1' })
  },

  /** 从聊天记录导入 txt / md / word 文件（合并为一个入口） */
  onTapImport() {
    if (this.data.showStartTip) this.onCloseStartTip()
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      // 显式剔除 .doc：旧版二进制 .doc 在小程序里只能当 utf8 读，会产生不可逆乱码台本。
      // 官方路径只有 .docx + .txt/.md/.text；若用户发来 .doc，弹窗列表也不让它出现。
      extension: ['txt', 'md', 'text', 'docx'],
      success: (res) => {
        const file = res.tempFiles && res.tempFiles[0]
        if (!file) return
        const lower = (file.name || '').toLowerCase()
        const isDocx = /\.docx$/i.test(lower)
        // 兜底：从 .docx 后缀的发到名为 .doc 的也按 docx 走（少见，但有些客户端会丢后缀）
        const isLegacyDoc = /\.doc$/.test(lower)
        if (isLegacyDoc) {
          util.toast('不支持 .doc（老格式二进制），请另存为 .docx 后再导入')
          return
        }
        if (isDocx) {
          this._importDocx(file.path, file.name || '')
          return
        }
        wx.showLoading({ title: '读取中' })
        try {
          const fs = wx.getFileSystemManager()
          const content = fs.readFileSync(file.path, 'utf8')
          wx.hideLoading()
          // D2：拒绝空白内容（避免建出空台本并跳编辑页），同时容错「全空行/纯空白」的伪正文
          if (!content || !content.trim()) {
            util.toast('文件为空或无内容')
            return
          }
          // D1 兜底：万一用户用文件扩展名是空的非文本（如 PDF/图片），utf8 读出来会充满不可打印字符。
          // 高比例非打印字符视为二进制，拒绝导入。
          if (this._looksBinary(content)) {
            util.toast('此文件非文本格式，请导入 .txt / .md / .docx')
            return
          }
          const title = (file.name || '导入的台本').replace(/\.(txt|md|text)$/i, '')
          wx.hideLoading()
          // 长文本（含分集/空行边界，smartSplitScripts 能拆出≥2篇）与 docx 一致，
          // 先跳「文档预览页」让用户查看内容与分集预览，再决定单篇/拆分导入（P3-3：txt 与 docx 分流一致）。
          if (util.smartSplitScripts(content).length >= 2) {
            getApp().globalData.importPayload = { kind: 'text', name: title, content: content }
            wx.navigateTo({ url: '/pages/preview/preview' })
          } else {
            // D3：标题统一截断到 TITLE_MAX_LEN，避免超长后索引页/编辑页 UI 全挤乱。
            const safeTitle = (title || '').slice(0, util.TITLE_MAX_LEN) || util.PLACEHOLDER_TITLE
            const script = store.create(safeTitle, content)
            const r = store.save(script)
            if (!r.ok) {
              util.toast(r.msg)
              return
            }
            wx.navigateTo({ url: '/pages/edit/edit?id=' + script.id })
          }
        } catch (e) {
          wx.hideLoading()
          util.toast('读取失败，请确认文件编码为 UTF-8')
        }
      }
    })
  },

  /**
   * 二进制文件嗅探：D1 兜底。
   * 真实 .doc / PDF / 图片在 utf8 串入后呈现大量不可打印控制字符；
   * 可打印字符（中文 / ASCII 可见 / 空白换行）占比 < 90% 视为二进制，拒绝导入。
   * 只扫前 4KB，便宜且足够判断；扫描窗比正文被截断后看不见字符的概率要高得多。
   */
  _looksBinary(text) {
    if (!text) return false
    let printable = 0
    const len = Math.min(text.length, 4096)
    for (let i = 0; i < len; i++) {
      const c = text.charCodeAt(i)
      if (c === 0x09 || c === 0x0a || c === 0x0d || (c >= 0x20 && c <= 0x7e) || c >= 0x80) printable++
    }
    return len > 0 && printable / len < 0.9
  },

  /** 解析 .docx：解压后读 word/document.xml，零第三方依赖；读完交给用户选择是否拆分 */
  _importDocx(zipPath, name) {
    wx.showLoading({ title: '解析中' })
    const fs = wx.getFileSystemManager()
    const dir = `${wx.env.USER_DATA_PATH}/docx_${Date.now()}`
    fs.unzip({
      zipFilePath: zipPath,
      targetPath: dir,
      success: () => {
        try {
          const xml = fs.readFileSync(`${dir}/word/document.xml`, 'utf8')
          // 按「拆分规则_v1」解析：保留表格结构的块数组 + splitScripts（规则A表格稿/规则B段落稿）
          const blocks = util.extractDocxBlocks(xml)
          const plain = util.blocksToText(blocks)
          const result = util.splitScripts(blocks)
          // 悟空脚本专属拆分（第四种方式）：同一份 blocks 走 mode='wukong'，
          // 与多模态共用解析内核，只在「是否清洗占位行」上分叉。
          const wukong = util.splitScripts(blocks, { mode: 'wukong' })
          wx.hideLoading()
          // 先跳「文档预览页」：让用户在执行拆分/导入前查看文档内容与分集预览
          getApp().globalData.importPayload = { kind: 'docx', name: name, plain: plain, result: result, wukong: wukong }
          wx.navigateTo({ url: '/pages/preview/preview' })
        } catch (e) {
          wx.hideLoading()
          util.toast('解析失败，请确认是 .docx 文档')
        } finally {
          try {
            fs.rmdir({ dirPath: dir, recursive: true, success: () => {}, fail: () => {} })
          } catch (e) {
            /* 清理失败不影响导入结果 */
          }
        }
      },
      fail: () => {
        wx.hideLoading()
        util.toast('解析失败，请确认是 .docx 文档')
      }
    })
  },

  // 拆分/单篇的选择已迁移到「文档预览页」(pages/preview/preview)：
  // 首页只负责解析文档、把结果放进 getApp().globalData.importPayload，再跳转预览页。
  // 下方 _save* 三个方法保留为落盘入口（委托 importSave 单一事实来源），供预览页与既有测试复用。

  /** 把「拆分规则_v1」产出的 segments 逐集落盘到同一文件夹（委托 importSave） */
  _saveSplitImportFromSegments(segments, name) {
    const r = importSave.commitSplitFromSegments(segments, name)
    if (r.error && !r.count) { util.toast(r.error); return }
    if (r.script) { // 仅 1 集：退化为单篇，跳转编辑页
      wx.navigateTo({ url: '/pages/edit/edit?id=' + r.script.id })
      return
    }
    this.loadList()
    util.toast(r.count > 1 ? `拆分导入 ${r.count} 集` : '已导入 1 篇台本')
    if (r.warn) setTimeout(() => util.toast(r.warn), 1600)
  },

  /** 保存为单篇台本并进入编辑页（委托 importSave） */
  _saveSingleImport(name, content) {
    const r = importSave.commitSingle(name, content)
    if (r.error) { util.toast(r.error); return }
    wx.navigateTo({ url: '/pages/edit/edit?id=' + r.script.id })
  },

  /**
   * 拆分导入（委托 importSave.commitSplitSmart）：
   * 先按标题/空行识别分集，识别不到自动退化为字数分批，保证长文档一定拆得开。
   */
  _saveSplitImport(mode, content) {
    const r = importSave.commitSplitSmart(content, mode)
    if (r.error && !r.count) { util.toast(r.error); return }
    if (r.script) { // 仅 1 篇：退化为单篇，跳转编辑页
      wx.navigateTo({ url: '/pages/edit/edit?id=' + r.script.id })
      return
    }
    this.loadList()
    util.toast(r.count > 1 ? `拆分导入 ${r.count} 篇` : '已导入 1 篇台本')
    if (r.warn) setTimeout(() => util.toast(r.warn), 1600)
  },

  onTapItem(e) {
    const id = e.currentTarget.dataset.id
    wx.navigateTo({ url: '/pages/edit/edit?id=' + id })
  },

  /**
   * 卡片右下「提词」药丸：跳过编辑页，直接进提词台。
   * 打开提词器的真实目的多半是「马上要读了」，少一次跳转就少一次等待。
   */
  onTapPrompt(e) {
    const id = e.currentTarget.dataset.id
    if (!id) return
    wx.navigateTo({ url: '/pages/teleprompter/teleprompter?id=' + id })
  },

  /** 点文件夹标题：弹出重命名输入框 */
  onTapFolder(e) {
    const fid = e.currentTarget.dataset.fid
    const name = e.currentTarget.dataset.name || ''
    this.setData({ folderRenameVisible: true, folderRenameId: fid, folderRenameName: name })
  },

  /** 点文件夹箭头：展开 / 收起该文件夹内的台本列表（状态持久化到本地，刷新后保持） */
  onToggleFolder(e) {
    const fid = e.currentTarget.dataset.fid
    // 搜索态文件夹强制展开（折叠起来的结果等于没有结果），箭头也已隐藏；
    // 这里再拦一道，免得误触把持久化的折叠状态改了、清空搜索后才发现组是收起的。
    if (this._terms && this._terms.length) return
    if (!this._collapsed) this._collapsed = new Set()
    if (this._collapsed.has(fid)) this._collapsed.delete(fid)
    else this._collapsed.add(fid)
    try {
      wx.setStorageSync(COLLAPSED_KEY, Array.from(this._collapsed))
    } catch (err) {
      /* 持久化失败不影响本次展开/收起 */
    }
    this.loadList()
  },

  onFolderNameInput(e) {
    // textarea 允许回车，但文件夹名不该带换行（会把列表撑成两行且无法搜到）。
    // 30 字上限由 maxlength 控制，这里只清掉换行。
    const v = String(e.detail.value || '').replace(/[\r\n]+/g, '')
    this.setData({ folderRenameName: v })
  },

  onFolderRenameCancel() {
    this.setData({ folderRenameVisible: false })
  },

  onFolderRenameOk() {
    const name = (this.data.folderRenameName || '').trim()
    if (!name) {
      util.toast('名字不能为空')
      return
    }
    store.renameFolder(this.data.folderRenameId, name.slice(0, 30))
    this.setData({ folderRenameVisible: false })
    this.loadList()
    util.toast('已改名')
  },

  /** 长按文件夹：删除整个文件夹（连同里面所有台本） */
  onLongPressFolder(e) {
    const fid = e.currentTarget.dataset.fid
    const name = e.currentTarget.dataset.name || ''
    // 真实篇数现算，不能用 data-count：搜索态下那是「命中数」，
    // 拿它拼确认文案会变成「删除 3 篇」而实际删掉 47 篇。
    const count = store.list().filter((s) => s.folderId === fid).length
    wx.showModal({
      title: '删除文件夹',
      content: `确定删除文件夹「${name}」及其中的 ${count} 篇台本吗？删除后无法恢复。`,
      confirmText: '删除',
      confirmColor: '#FF6B6B',
      success: (r) => {
        if (!r.confirm) return
        store.removeByFolder(fid)
        store.removeFolder(fid)
        this.loadList()
        util.toast('已删除')
      }
    })
  },

  /** 长按删除单篇台本（组内删空后文件夹自动隐藏） */
  onLongPress(e) {
    const id = e.currentTarget.dataset.id
    const title = e.currentTarget.dataset.title
    wx.showModal({
      title: '删除台本',
      content: `确定删除「${title}」吗？删除后无法恢复。`,
      confirmText: '删除',
      confirmColor: '#FF6B6B',
      success: (r) => {
        if (!r.confirm) return
        store.remove(id)
        this.loadList()
        util.toast('已删除')
      }
    })
  },

  onTapSettings() {
    wx.navigateTo({ url: '/pages/settings/settings' })
  },

  /** 弹窗面板内点击吸收冒泡，避免误触关闭 */
  noop() {},

  onShareAppMessage() {
    return {
      title: '宝哥提词器 - 免费、台本不限条数、支持角色多色高亮',
      path: '/pages/index/index'
    }
  }
})

/**
 * 卡片预览：把换行/连续空白压成一个空格，最多取 max 个字。
 *
 * 旧写法 `(content || '').replace(/\s+/g, ' ').slice(0, 40)` 是先对**整篇**做一次
 * 正则替换再截断：为了显示 40 个字，5 万字的稿子要扫 5 万字，还额外复制一份全文。
 * 首页一次要出几十上百张卡，这就是「从台本里退回来首页要顿一下」的隐形开销。
 * 这里扫到够 max 个字就停，代价只和「显示出来的字数」有关，与稿子多长无关。
 */
function previewOf(text, max) {
  const t = String(text || '')
  let out = ''
  let pending = false
  for (let i = 0; i < t.length; i++) {
    if (parser.isSpace(t.charCodeAt(i))) {
      // 开头空白直接吃掉（旧写法的预览会以一个空格开头，视觉上是一条莫名的缩进）
      if (out) pending = true
      continue
    }
    if (pending) {
      out += ' '
      pending = false
    }
    out += t[i]
    if (out.length >= max) break
  }
  return out.slice(0, max)
}
