// 记忆核心前端：由 DSH Client 模块加载器挂载的 React 页面。
// 没有独立网站、端口或 iframe；数据与动作只通过同源 /yu-memory-api 调用本插件。
window.__ModuleLoader__.load({
  id: 'dsh-yu-memory-core',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useRef } = React
    // 模式选择/切换悬浮层要盖过对话区；DSH 的 shell.overlay 插槽可能处在较低的层叠上下文里。
    let ReactDOM = null
    try { ReactDOM = require('react-dom') } catch (_) { ReactDOM = null }

    const API = '/yu-memory-api'
    const PANEL_ID = 'yu-memory-core'
    const LAYER_CLASS = 'ymc-mode-layer'
    const LAYER_INSTANCE = 'ymc-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
    // 悬浮层的宿主节点只创建、不手动删除：React 管理其中的子节点，
    // 手动移除会被 React 的卸载流程当成 removeChild 失败，直接把宿主页面打白。
    function getLayerHost() {
      if (typeof document === 'undefined' || !document.body) return null
      let host = document.getElementById('ymc-mode-layer-host')
      if (!host) {
        host = document.createElement('div')
        host.id = 'ymc-mode-layer-host'
        document.body.appendChild(host)
      }
      return host
    }

    async function api(path, body, extraHeaders) {
      const init = { method: body === undefined ? 'GET' : 'POST', headers: { 'x-yu-memory-ui': '1', ...(extraHeaders || {}) }, cache: 'no-store' }
      if (body !== undefined) init.headers['content-type'] = 'application/json'
      if (body !== undefined) init.body = JSON.stringify(body)
      let res
      try { res = await fetch(API + path, init) } catch (e) { throw new Error('连不上本地记忆库接口，请确认记忆核心插件已启用。') }
      let payload = null
      try { payload = await res.json() } catch { payload = null }
      if (!res.ok || !payload || !payload.ok) throw new Error((payload && payload.error) || ('本地接口返回 ' + res.status))
      return payload.data
    }

    function useResource(path, version, headers) {
      const [nonce, setNonce] = useState(0)
      const [state, setState] = useState({ loading: true, data: null, error: null })
      useEffect(() => {
        if (path == null) {
          setState({ loading: false, data: null, error: null })
          return undefined
        }
        let live = true
        setState((prev) => ({ loading: true, data: prev.data, error: null }))
        api(path, undefined, headers).then((data) => { if (live) setState({ loading: false, data, error: null }) })
          .catch((e) => { if (live) setState({ loading: false, data: null, error: e.message }) })
        return () => { live = false }
      }, [path, version, nonce])
      return { ...state, reload: () => setNonce((n) => n + 1) }
    }

    /* ---------------------------------------------------- 双模式（只挂在旁挂上） */
    const MODE_LABEL = { companion: '陪伴模式', work: '工作模式' }
    const MODE_VIEW_LABEL = { companion: '陪伴', work: '工作', shared: '共享' }
    const GUIDE_CLOSED_EVENT = 'ymc:guide-closed'
    const modeStore = (() => {
      let state = { loaded: false, mode: 'companion', label: '陪伴模式', bound: false, sessionId: '', blank: false, modeFilterOff: false, counts: null, views: null, error: '', countsKey: '', viewsKey: '' }
      const listeners = new Set()
      return {
        get: () => state,
        set: (patch) => {
          const next = typeof patch === 'function' ? patch(state) : patch
          if (!next) return
          state = { ...state, ...next }
          listeners.forEach((fn) => { try { fn() } catch (_) { /* ignore */ } })
        },
        subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
      }
    })()
    function useModeStore() {
      const [, force] = useState(0)
      useEffect(() => modeStore.subscribe(() => force((n) => n + 1)), [])
      return modeStore.get()
    }
    function safeService(ctx, name) {
      try { const s = ctx.get(name); if (s) return s } catch (_) { /* ignore */ }
      try { return ctx[name] || null } catch (_) { return null }
    }
    function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }
    const MODE_THEME_DEFS = [
      {
        id: 'yu-companion', colorScheme: 'light', tokens: {
          '--dsw-alias-bg-base': '#fbf6ee', '--dsw-alias-bg-layer-1': '#fff9f0', '--dsw-alias-bg-layer-2': '#f6ecdc', '--dsw-alias-bg-layer-3': '#efe2d0',
          '--dsw-alias-bg-overlay': '#fffaf3', '--dsw-alias-bg-module-platform': '#f1e5d4', '--dsw-alias-bg-input': '#fffdf8',
          '--dsw-alias-border-l1': '#e7d8c4', '--dsw-alias-border-l2': '#d9c5ab', '--dsw-alias-border-l3': '#c9af8d',
          '--dsw-alias-brand-primary': '#b5762c', '--dsw-alias-brand-text': '#8a5620',
          '--dsw-alias-label-primary': '#3f2f22', '--dsw-alias-label-primary-dimmed': '#6a5544', '--dsw-alias-label-secondary': '#7a6653', '--dsw-alias-label-tertiary': '#988672', '--dsw-alias-label-on-color': '#fffaf2',
          '--dsw-alias-button-primary-fill': '#b5762c', '--dsw-alias-button-primary-hover': '#9c6220', '--dsw-alias-button-primary-dimmed': '#d9b98e', '--dsw-alias-button-elevated-fill': '#fffaf2', '--dsw-alias-button-ghost-active-fill': '#f1e2ce',
          '--dsw-alias-interactive-bg-hover': '#f4e8d8', '--dsw-alias-interactive-bg-active': '#eedcc6',
          '--dsw-alias-state-success': '#4f8a5b', '--dsw-alias-state-warn': '#b77a28', '--dsw-alias-state-error': '#b5544b', '--dsw-alias-state-business-primary': '#b5762c',
          '--dsw-alias-state-success-primary': '#3f7a4c', '--dsw-alias-state-warn-primary': '#9a651f', '--dsw-alias-state-error-primary': '#a7433a',
          '--dsw-alias-scrollbar-bg-l1': '#e7d7c2', '--dsw-alias-scrollbar-bg-l2': '#d9c4ab',
        },
      },
      {
        id: 'yu-work', colorScheme: 'dark', tokens: {
          '--dsw-alias-bg-base': '#0f1623', '--dsw-alias-bg-layer-1': '#141d2d', '--dsw-alias-bg-layer-2': '#182334', '--dsw-alias-bg-layer-3': '#1f2d42',
          '--dsw-alias-bg-overlay': '#121b2b', '--dsw-alias-bg-module-platform': '#101a2a', '--dsw-alias-bg-input': '#182334',
          '--dsw-alias-border-l1': '#243247', '--dsw-alias-border-l2': '#2f4059', '--dsw-alias-border-l3': '#3c506b',
          '--dsw-alias-brand-primary': '#5b8fd9', '--dsw-alias-brand-text': '#9cc2ff',
          '--dsw-alias-label-primary': '#e6eefb', '--dsw-alias-label-primary-dimmed': '#b5c4da', '--dsw-alias-label-secondary': '#8fa3bd', '--dsw-alias-label-tertiary': '#6c819c', '--dsw-alias-label-on-color': '#ffffff',
          '--dsw-alias-button-primary-fill': '#4d7fc4', '--dsw-alias-button-primary-hover': '#3f6eb2', '--dsw-alias-button-primary-dimmed': '#2c4770', '--dsw-alias-button-elevated-fill': '#1c2b41', '--dsw-alias-button-ghost-active-fill': '#22324b',
          '--dsw-alias-interactive-bg-hover': '#1b2a41', '--dsw-alias-interactive-bg-active': '#22344e',
          '--dsw-alias-state-success': '#5eaa84', '--dsw-alias-state-warn': '#d3a04e', '--dsw-alias-state-error': '#d97979', '--dsw-alias-state-business-primary': '#5b8fd9',
          '--dsw-alias-state-success-primary': '#6fc396', '--dsw-alias-state-warn-primary': '#e0b25e', '--dsw-alias-state-error-primary': '#ea9292',
          '--dsw-alias-scrollbar-bg-l1': '#26364c', '--dsw-alias-scrollbar-bg-l2': '#31445e',
        },
      },
    ]
    function createModeTheme(ctx) {
      let theme = null
      let currentMode = null
      let disposed = false
      let yielded = false
      let retries = 0
      let offTheme = null
      let offInject = null
      const disposers = []
      const BUILTIN_PREFS = { system: true, light: true, dark: true }
      const OWN_THEME_IDS = { 'yu-companion': true, 'yu-work': true }
      const themeIdOf = (mode) => (mode === 'work' ? 'yu-work' : 'yu-companion')
      const setMark = (mode) => {
        try { document.documentElement.setAttribute('data-ymc-mode', mode === 'work' ? 'work' : 'companion') } catch (_) { /* ignore */ }
      }
      const readPreference = (snapshot) => {
        try {
          if (snapshot && typeof snapshot.preference === 'string') return snapshot.preference
          const s = theme && typeof theme.getTheme === 'function' ? theme.getTheme() : null
          return s && typeof s.preference === 'string' ? s.preference : ''
        } catch (_) { return '' }
      }
      const setNow = (mode) => {
        const id = themeIdOf(mode)
        let applied = false
        // 全局主题已被别的主题插件接管（例如夜航灯火 dsh-yu-night-lamp）时不再改偏好，只保留自己的 data-ymc-mode 标记。
        if (!yielded) {
          try {
            if (theme && typeof theme.setTheme === 'function') { theme.setTheme(id); applied = true }
          } catch (_) { applied = false }
        }
        setMark(mode)
        return applied
      }
      const onThemeChange = (snapshot) => {
        if (disposed || !currentMode || !theme || yielded) return
        const target = themeIdOf(currentMode)
        const pref = readPreference(snapshot)
        if (!pref || pref === target) return
        // 另一个主题插件把全局主题认领走了：立刻让位并停止重设。
        // 不能对任何 theme/change 都无条件重设：夜航灯火同样监听 theme/change 并认领它自己的主题，
        // 两边互相 setTheme 会形成永不停止的微任务循环，把渲染进程主线程占满，页面就卡在启动画面。
        if (!BUILTIN_PREFS[pref]) { yielded = true; return }
        // 内置偏好（system / light / dark）：通常是宿主晚到的设置快照 adopt，或用户手动切外观。
        // 只做有限次重设（每次切换模式最多 2 次），仍被改走就接受现状，绝不进入死循环。
        if (retries >= 2) return
        retries += 1
        Promise.resolve().then(() => {
          if (disposed || yielded || !currentMode) return
          if (readPreference(null) === target) return
          setNow(currentMode)
        })
      }
      const bind = (service, serviceCtx) => {
        if (disposed || !service || service === theme || typeof service.register !== 'function') return
        theme = service
        for (const def of MODE_THEME_DEFS) {
          try { const d = service.register(def); if (typeof d === 'function') disposers.push(d) } catch (_) { /* 已注册过（热重载残留）就沿用现有主题 */ }
        }
        // 启动时若主题已被别的插件占着（非内置偏好、也不是我们的两个主题），直接让位。
        const startPref = readPreference(null)
        if (startPref && !BUILTIN_PREFS[startPref] && !OWN_THEME_IDS[startPref]) yielded = true
        try {
          if (typeof serviceCtx?.on === 'function') offTheme = serviceCtx.on('theme/change', onThemeChange)
        } catch (_) { /* ignore */ }
        if (currentMode) setNow(currentMode)
      }
      // 客户端插件不能把 theme 写进顶层 inject：拿不到服务会让整个入口都不 apply（连模式层也弹不出来）。
      // 用可选注入等主题服务就绪，模式 UI 不依赖它也能先工作；主题只在没有别的主题插件认领时生效。
      const direct = safeService(ctx, 'theme')
      if (direct) bind(direct, ctx)
      if (!theme) {
        try {
          if (typeof ctx.inject === 'function') {
            offInject = ctx.inject(['theme'], (tctx) => { try { bind(tctx.theme, tctx) } catch (_) { /* ignore */ } })
          }
        } catch (_) { /* ignore */ }
      }
      return {
        apply(mode) {
          currentMode = mode === 'work' ? 'work' : 'companion'
          retries = 0
          return setNow(currentMode)
        },
        dispose() {
          disposed = true
          currentMode = null
          if (typeof offInject === 'function') { try { offInject() } catch (_) { /* ignore */ } }
          if (typeof offTheme === 'function') { try { offTheme() } catch (_) { /* ignore */ } }
          for (const d of disposers) { try { d() } catch (_) { /* ignore */ } }
          try { document.documentElement.removeAttribute('data-ymc-mode') } catch (_) { /* ignore */ }
        },
      }
    }

    function fmtDate(value, withSeconds = false) {
      if (!value) return '—'
      const d = new Date(value)
      if (!Number.isFinite(d.getTime())) return String(value)
      const o = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }
      if (withSeconds) o.second = '2-digit'
      return d.toLocaleString('zh-CN', o)
    }
    function fmtNum(n, digits = 2) { return typeof n === 'number' && Number.isFinite(n) ? n.toFixed(digits).replace(/\.?0+$/, '') || '0' : '—' }
    function clip(s, n) { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t }
    function valText(v) {
      if (v === true) return '开'
      if (v === false) return '关'
      if (v === null || v === undefined || v === '') return '—'
      if (Array.isArray(v)) return v.length ? v.map((x) => (typeof x === 'string' ? x : (x && (x.type || x.label || x.action)) || '')).filter(Boolean).join('、') || v.length + ' 项' : '无'
      if (typeof v === 'object') return JSON.stringify(v)
      return String(v)
    }
    function routineActionText(list) {
      if (!Array.isArray(list) || !list.length) return '无机械动作'
      const names = { 'morning-catchup': '补做遗漏初筛', 'evening-screen': '晚间初筛', 'evening-screen-skipped': '晚间初筛暂缓', 'daily-maintenance': '每日权重维护' }
      return list.map((a) => {
        if (!a || typeof a !== 'object') return valText(a)
        const name = names[a.type] || '维护动作'
        if (a.type === 'morning-catchup' || a.type === 'evening-screen') return name + '（' + (a.forDay || '—') + '，提名 ' + (a.nominations ?? 0) + ' 张）'
        if (a.type === 'evening-screen-skipped') return name + '：' + (a.reason || '今天没有新原料')
        if (a.type === 'daily-maintenance') return name + '（沉底 ' + (a.demoted ?? 0) + ' 张' + (a.ledger ? '，权重账本已刷新' : '') + '）'
        return name
      }).join('；')
    }
    function eventLabel(type) {
      return ({
        'auto-recall': '自动预召回', routine: '定时整理',
        'gap-wake': '间隔复核提醒', 'gap-reminder': '间隔复核提醒',
        'morning-wake': '复核提醒', 'morning-reminder': '复核提醒', 'pre-step': '每轮预召回',
        'manual-screen': '手动初筛', 'restore-backup': '从备份恢复',
        'heart-reflect': '心跳 · 独处', 'heart-speak': '心跳 · 主动说一句',
        'heart-user': '心跳 · 他回话了', 'heart-error': '心跳 · 报错',
      })[type] || type || '自动事件'
    }
    function eventDetail(ev) {
      if (!ev) return ''
      if (Array.isArray(ev.actions)) return ev.actions.map((a) => (a && (a.type || a.label || a.action)) || String(a)).join(' + ')
      if (ev.type === 'manual-screen') {
        const day = ev.forDay ? ev.forDay + '：' : ''
        const j = ev.journalFound === false ? '（今天没翻到小账本）' : ''
        return day + '提名 ' + (ev.nominations ?? 0) + ' 张，带过 ' + (ev.carriedOver ?? 0) + ' 张' + j
      }
      if (ev.type === 'heart-reflect') {
        const first = Array.isArray(ev.whispers) && ev.whispers.length ? '「' + clip(ev.whispers[0], 36) + '」' : ''
        return '独处写下 ' + (ev.added ?? 0) + ' 句心声' + (first ? '：' + first : '')
      }
      if (ev.type === 'heart-speak') return ev.mode === 'forced' ? '手动试了一次：冒泡说了一句' : ev.mode === 'tick' ? '到点冒泡说了一句' : '独处后攒够念，主动说了一句'
      if (ev.type === 'heart-user') return typeof ev.nian === 'number' ? '心里的念回落到 ' + fmtNum(ev.nian, 1) : '心里的念落了下来'
      if (ev.type === 'heart-error' && ev.where) return (ev.where === 'speak' ? '冒泡失败：' : ev.where === 'reflect' ? '独处失败：' : ev.where + '：') + (ev.message || '')
      if (ev.type === 'restore-backup' && Array.isArray(ev.files)) return (ev.message || '') + '：' + ev.files.join('、')
      if (Array.isArray(ev.hits)) return '命中 ' + ev.hits.length + ' 张'
      if (typeof ev.hits === 'number') return '取回 ' + ev.hits + ' 张'
      if (typeof ev.reason === 'string') return ev.reason
      if (typeof ev.message === 'string') return ev.message
      return ''
    }

    function GlyphBook({ size = 20, active = false }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M4 5.2c2.6-.7 5.2-.2 8 1.5v12c-2.8-1.7-5.4-2.2-8-1.5v-12Zm16 0c-2.6-.7-5.2-.2-8 1.5v12c2.8-1.7 5.4-2.2 8-1.5v-12Z', stroke: 'currentColor', strokeWidth: active ? 1.9 : 1.6, strokeLinejoin: 'round' }),
        h('path', { d: 'M7 9h2.5M7 12h2.5M14.5 9H17M14.5 12H17', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }))
    }
    function Btn({ children, onClick, kind = 'ghost', disabled = false, busy = false, type = 'button', title, small = false }) {
      return h('button', { type, title, onClick, disabled: disabled || busy, className: 'ymc-btn ymc-btn-' + kind + (small ? ' ymc-btn-small' : '') }, busy ? '稍等…' : children)
    }
    function Tag({ children, tone = 'neutral' }) { return h('span', { className: 'ymc-tag ymc-tag-' + tone }, children) }
    function PageHead({ eyebrow, title, desc, children }) {
      return h('header', { className: 'ymc-page-head' },
        h('div', null, h('div', { className: 'ymc-eyebrow' }, eyebrow), h('h2', { className: 'ymc-page-title' }, title), desc ? h('p', { className: 'ymc-page-desc' }, desc) : null),
        children ? h('div', { className: 'ymc-page-tools' }, children) : null)
    }
    function Loading({ text = '正在翻找…' }) { return h('div', { className: 'ymc-state ymc-loading' }, h('span', { className: 'ymc-spinner', 'aria-hidden': true }), text) }
    function ErrorBox({ message, onRetry }) {
      return h('div', { className: 'ymc-state ymc-errorbox', role: 'alert' },
        h('div', { className: 'ymc-error-title' }, '这一页暂时没翻开'), h('div', null, String(message || '未知错误')),
        onRetry ? h(Btn, { kind: 'secondary', onClick: onRetry }, '再试一次') : null)
    }
    function Empty({ mark = '空', title, text, children }) {
      return h('div', { className: 'ymc-empty' }, h('div', { className: 'ymc-empty-mark' }, mark), h('h3', null, title), text ? h('p', null, text) : null, children || null)
    }
    function Dialog({ title, subtitle, onClose, children, wide = false, busy = false }) {
      const ref = useRef(null)
      const closeRef = useRef(onClose)
      const busyRef = useRef(busy)
      closeRef.current = onClose
      busyRef.current = busy
      useEffect(() => {
        const previous = document.activeElement
        const node = ref.current
        if (node) { try { node.focus({ preventScroll: true }) } catch { /* ignore */ } }
        const onKey = (e) => {
          if (e.key === 'Escape' && !busyRef.current && closeRef.current) { closeRef.current(); return }
          if (e.key !== 'Tab' || !node) return
          const items = [...node.querySelectorAll('button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),a[href],[tabindex]:not([tabindex="-1"])')].filter((el) => el.getClientRects().length > 0)
          if (!items.length) { e.preventDefault(); return }
          const first = items[0]; const last = items[items.length - 1]
          if (e.shiftKey && (document.activeElement === first || document.activeElement === node)) { e.preventDefault(); last.focus() }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
        }
        document.addEventListener('keydown', onKey)
        return () => { document.removeEventListener('keydown', onKey); if (previous && previous.focus) { try { previous.focus({ preventScroll: true }) } catch { /* ignore */ } } }
      }, [])
      return h('div', { className: 'ymc-backdrop', onMouseDown: (e) => { if (e.target === e.currentTarget && !busyRef.current && closeRef.current) closeRef.current() } },
        h('section', { className: 'ymc-dialog' + (wide ? ' ymc-dialog-wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabIndex: -1, ref },
          h('header', { className: 'ymc-dialog-head' },
            h('div', null, h('h3', null, title), subtitle ? h('p', null, subtitle) : null),
            h('button', { type: 'button', className: 'ymc-x', onClick: () => { if (!busyRef.current && closeRef.current) closeRef.current() }, 'aria-label': '关闭', disabled: busy }, '×')),
          h('div', { className: 'ymc-dialog-body' }, children)))
    }
    function Field({ label, hint, required, children, wide, error }) {
      const control = React.isValidElement(children) ? children : null
      const native = control && ['input', 'textarea', 'select'].includes(control.type)
      const id = native ? control.props.id : null
      const hintId = id && hint ? id + '-hint' : undefined
      const errorId = id && error ? id + '-error' : undefined
      let node = children
      if (native) {
        const extra = {}
        if (required) { extra['aria-required'] = 'true'; extra.required = true }
        const described = [hintId, errorId].filter(Boolean).join(' ')
        if (described) extra['aria-describedby'] = described
        if (error) extra['aria-invalid'] = 'true'
        node = React.cloneElement(control, extra)
      }
      return h('label', { className: 'ymc-field' + (wide ? ' ymc-field-wide' : '') },
        h('span', { className: 'ymc-field-label' }, label, required ? h('i', { className: 'ymc-req', 'aria-hidden': true }, ' *') : null),
        node,
        hint ? h('span', { className: 'ymc-field-hint', id: hintId }, hint) : null,
        error ? h('span', { className: 'ymc-field-error', id: errorId, role: 'alert' }, error) : null)
    }

    /* ---------------------------------------------------- 新朋友的使用指引 */
    const GUIDE_KEY = 'ymc:onboarding:v1'
    const GUIDE_EVENT = 'ymc:open-onboarding'
    function notifyGuideClosed() {
      try { window.dispatchEvent(new Event(GUIDE_CLOSED_EVENT)) } catch (_) { /* ignore */ }
    }
    const GUIDE_PAGES = [
      {
        id: 'hello', label: '初见', kicker: '写给新朋友',
        title: '你好，我是记忆核心。',
        lead: '我不是另一个聊天框，也不是来替我主人回答问题的。我是住在 DSH 里的一本长期记忆册：帮当前这位 AI 助手，把值得留下的经验和约定收好，在合适的时候轻轻递回来。',
        points: [
          { glyph: '留', title: '我只做一件事', text: '把值得留的收好，把还没说完的记住。平时安静待在侧栏，不抢你的对话。' },
          { glyph: '初', title: '我是怎么长大的', text: '我由曦一点点做出来。今天你看到的是一份还在长大的内测版：可以期待它认真、透明，也可以大胆挑它的毛病。' },
        ],
        note: '接下来的六小页，大约三分钟。你也可以点左侧目录直接翻。',
      },
      {
        id: 'memory', label: '记忆', kicker: '先弄懂',
        title: '长期记忆，不是越会背越好。',
        lead: '我的任务不是把聊天记录全吞下去，而是把以后还可能用得上的那一小部分留下来。',
        points: [
          { glyph: '候', title: '先当候选，再考虑留下', text: '日常对话里冒出的经历、约定和经验，会先进入候选区。收件箱提醒不等于已经记住。' },
          { glyph: '藏', title: '转正成两种馆藏', text: '真正批准的才入长期库：记忆卡（原锚点卡）记发生过的事、重要时刻和关系；知识条目记以后用得上的道理、方法和经验。' },
          { glyph: '用', title: '派上用场，比攒得多重要', text: '被真用过的经验会越来越有分量；长期没用的会慢慢沉底，但不会被悄悄删掉。' },
        ],
        note: '我没有自己的隐藏大脑：你看到的卡片、计数和日志，就是我的凭据。',
      },
      {
        id: 'bounds', label: '边界', kicker: '谁说了算',
        title: '我整理、提醒，但我不替你作主。',
        lead: '记忆一旦被错记，会影响后面的每一次判断。所以我把“整理”和“决定”分得很清楚。',
        points: [
          { glyph: '问', title: '要不要留，由你点头', text: '自动整理只会把候选放到桌面上；不会自动转正、不会自动丢弃，也不会把预览过的内容算成“用过”。' },
          { glyph: '改', title: '记错、过时，可以处理', text: '你可以在复核收件箱里转正、改写或丢掉新候选；入馆的旧卡也能在图书馆里修订、归档或退役，每一步都留底，可回退。带豁免标记的核心记忆只随插件结构升级，内容不拿来给用户改写。' },
          { glyph: '藏', title: '私事，要慎重写进来', text: '我的数据在你自己的电脑里，但被召回的卡会作为上下文交给模型。不要把我当密码箱，更不要放密码、身份凭证或别人的隐私。' },
        ],
        note: '复核和挂念，是你对我最直接的两个把手。',
      },
      {
        id: 'rooms', label: '使用', kicker: '从哪里开始',
        title: '从这五个抽屉开始用。',
        lead: '打开侧栏“记忆核心”后，你会看到五个页签。第一次用，先认识这三个就够。',
        points: [
      { glyph: '书', title: '记忆图书馆', text: '看全部馆藏。目录适合找卡、翻页和搜索；星图只是把同一批卡换个方式铺开，点开一张才会取它的正文。' },
          { glyph: '篮', title: '复核收件箱', text: '有空就来看看待复核的信。觉得值得，就定权重、主题和线索让它入馆；不值得，就写下原因丢掉。' },
          { glyph: '念', title: '挂念账', text: '“回头再说的”、想跟进还没结果的，记在这里。了结时补一句下文，它就不会一直悬着。' },
        ],
        note: '其余两个页面：回忆测试台只做预演，不动账本；运行与设置看状态、调开关、备份、重建索引、恢复备份和看自动事件。',
      },
      {
        id: 'quiet', label: '运行', kicker: '不用记参数',
        title: '大部分时候，交给默认就好。',
        lead: '默认设置是按“安静、别打扰、可回头查”来挑的。想了解它何时动手，看这几条。',
        points: [
          { glyph: '晚', title: '晚间初筛：只提名', text: '默认每晚 22:30 左右整理一次，有新的候选就替你摆到复核收件箱，不会擅自入馆。' },
          { glyph: '醒', title: '自动召回与提醒', text: '正式回话前，会按当前话题带起少量相关的长期卡；如果长时间没有对话、又有候选在等你，我可能会轻唤一次。间隔可在设置里改，0 可关闭提醒。' },
          { glyph: '备', title: '备份只增不删，恢复要过确认', text: '手动“立即备份”只读取记忆库，把新备份放进 backups；运行与设置里可以看备份、校验快照、恢复整库——恢复前会先自动留一份现场安全备份，旧备份不删。恢复会把记忆回退到快照当时，这是一件要由你确认的慎重事。自动整理和间隔复核只在 DSH 运行期间工作，关掉 DSH 我就睡着。' },
        ],
        note: '如果不想要自动动作，到「运行与设置」把对应开关关掉即可。',
      },
      {
        id: 'beta', label: '内测', kicker: '一起把它养大',
        title: '这是内测版，欢迎大胆试用和挑刺。',
        lead: '它更像一位还在成长、会被你影响的小管家，而不是替你作决定的第二大脑。',
        points: [
          { glyph: '试', title: '你可以先这样用', text: '聊几天后打开收件箱复核；在挂念账写下下次想接着聊的事；到星图里搜一个熟悉的名字，或者点一个主题名进去看看。' },
          { glyph: '缺', title: '现在还不会的', text: '可信来源和过期验证还在路上；工作记忆只有一小步（能提名可迁移的教训候选）；神经关联召回也还没实现。它们被记在挂念里，不会假装已经做好。' },
          { glyph: '说', title: '发现问题，欢迎告诉我们', text: '哪句话被误记了、哪次没想起来、哪里难看或难用，都可以反馈。别把整个记忆库打包发出去；只摘相关片段，记得先遮住私事。' },
        ],
        note: '如果愿意，请告诉我：哪里帮到你了，哪里让你觉得不放心。',
      },
    ]

    function guideSeen() {
      try { return window.localStorage.getItem(GUIDE_KEY) === '1' } catch (_) { return false }
    }
    function markGuideSeen() {
      try { window.localStorage.setItem(GUIDE_KEY, '1') } catch (_) { /* 存不了就下次再提醒，不影响使用 */ }
    }
    function requestGuide() {
      try { window.dispatchEvent(new Event(GUIDE_EVENT)) } catch (_) { /* ignore */ }
    }

    function OnboardingGuide() {
      const [open, setOpen] = useState(() => !guideSeen())
      const [step, setStep] = useState(0)
      const nodeRef = useRef(null)
      const stepRef = useRef(0)
      stepRef.current = step
      const last = GUIDE_PAGES.length - 1
      const page = GUIDE_PAGES[step] || GUIDE_PAGES[0]
      const go = (n) => setStep(Math.max(0, Math.min(last, n)))
      const finish = () => { markGuideSeen(); setOpen(false); notifyGuideClosed() }

      useEffect(() => {
        const onRequest = () => { setStep(0); setOpen(true) }
        window.addEventListener(GUIDE_EVENT, onRequest)
        return () => window.removeEventListener(GUIDE_EVENT, onRequest)
      }, [])

      useEffect(() => {
        if (!open) return undefined
        const previous = document.activeElement
        const node = nodeRef.current
        const onKey = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault(); e.stopPropagation()
            setOpen(false)
            notifyGuideClosed()
            return
          }
          if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            e.preventDefault(); e.stopPropagation()
            const dir = e.key === 'ArrowRight' ? 1 : -1
            setStep((s) => Math.max(0, Math.min(GUIDE_PAGES.length - 1, s + dir)))
            return
          }
          if (e.key !== 'Tab' || !node) return
          const items = [...node.querySelectorAll('button:not(:disabled),a[href],[tabindex]:not([tabindex="-1"])')].filter((el) => el.getClientRects().length > 0)
          if (!items.length) { e.preventDefault(); return }
          const first = items[0]; const lastItem = items[items.length - 1]
          if (e.shiftKey && (document.activeElement === first || document.activeElement === node)) { e.preventDefault(); lastItem.focus() }
          else if (!e.shiftKey && document.activeElement === lastItem) { e.preventDefault(); first.focus() }
        }
        document.addEventListener('keydown', onKey, true)
        return () => {
          document.removeEventListener('keydown', onKey, true)
          if (previous && previous.focus) { try { previous.focus({ preventScroll: true }) } catch (_) { /* ignore */ } }
        }
      }, [open])

      useEffect(() => {
        if (!open || !nodeRef.current) return
        const target = nodeRef.current.querySelector('[data-guide-primary="true"]')
        if (target) { try { target.focus({ preventScroll: true }) } catch (_) { /* ignore */ } }
      }, [open, step])

      if (!open) return null
      const aside = h('aside', { className: 'ymc-ob-aside' },
        h('div', { className: 'ymc-ob-sky', 'aria-hidden': true }, Array.from({ length: 14 }, (_, i) => h('i', { key: i }))),
        h('div', { className: 'ymc-ob-aside-in' },
          h('div', { className: 'ymc-ob-brand' },
            h('span', { className: 'ymc-ob-seal', 'aria-hidden': true }, '忆'),
            h('div', null, h('strong', null, '记忆核心'), h('span', null, '内测用户手册'))),
          h('p', { className: 'ymc-ob-tagline' }, '先看我怎么工作，', h('br'), '再决定要不要和我一起住下。'),
          h('nav', { className: 'ymc-ob-steps', 'aria-label': '手册目录' }, GUIDE_PAGES.map((p, i) => h('button', {
            key: p.id, type: 'button', className: 'ymc-ob-step' + (i === step ? ' on' : '') + (i < step ? ' done' : ''), 'aria-current': i === step ? 'step' : undefined,
            onClick: () => go(i),
          }, h('i', { 'aria-hidden': true }, i < step ? '✓' : String(i + 1).padStart(2, '0')), h('span', null, p.label, i < step ? ' · 已读' : '')))),
          h('div', { className: 'ymc-ob-aside-foot' }, h('span', null, '记忆不是围栏，是回头能找到的灯火。'), h('small', null, '给新朋友 · 只读指引，不会写入你的记忆库'))))
      const dots = h('div', { className: 'ymc-ob-dots', 'aria-hidden': true }, GUIDE_PAGES.map((p, i) => h('i', { key: p.id, className: i === step ? 'on' : '' })))
      const nav = h('div', { className: 'ymc-ob-nav' }, dots,
        h('div', { className: 'ymc-ob-arrows' },
          step > 0 ? h('button', { type: 'button', className: 'ymc-ob-btn ymc-ob-prev', onClick: () => go(step - 1) }, '← 上一篇') : null,
          step < last
            ? h('button', { type: 'button', className: 'ymc-ob-btn ymc-ob-next', 'data-guide-primary': 'true', onClick: () => go(step + 1) }, '下一篇 →')
            : h('button', { type: 'button', className: 'ymc-ob-btn ymc-ob-next ymc-ob-finish', 'data-guide-primary': 'true', onClick: finish }, '看完了，开始使用')))
      return h('div', { className: 'ymc-ob-backdrop', role: 'presentation' },
        // overlay 由 DSH 渲染在单独的浮层容器里，不能依赖主面板里的 <style>；样式必须随浮层自己带上。
        h('style', null, CSS),
        h('section', { className: 'ymc-ob-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'ymc-ob-title', 'aria-describedby': 'ymc-ob-lead', tabIndex: -1, ref: nodeRef },
          aside,
          h('div', { className: 'ymc-ob-main' },
            h('button', { type: 'button', className: 'ymc-ob-close', title: '稍后再看（下次打开 DSH 时仍会提醒）', 'aria-label': '稍后再看，下次打开时提醒', onClick: () => { setOpen(false); notifyGuideClosed() } }, '×'),
            h('div', { className: 'ymc-ob-content', key: page.id },
              h('div', { className: 'ymc-ob-eyebrow' }, String(step + 1).padStart(2, '0') + ' / ' + String(GUIDE_PAGES.length).padStart(2, '0') + ' · ' + page.kicker),
              h('h2', { className: 'ymc-ob-title', id: 'ymc-ob-title' }, page.title),
              h('p', { className: 'ymc-ob-lead', id: 'ymc-ob-lead' }, page.lead),
              h('div', { className: 'ymc-ob-points' }, page.points.map((p, i) => h('div', { className: 'ymc-ob-point', key: i },
                h('span', { className: 'ymc-ob-glyph', 'aria-hidden': true }, p.glyph),
                h('div', null, h('h3', null, p.title), h('p', null, p.text))))),
              page.note ? h('div', { className: 'ymc-ob-note' }, page.note) : null),
            nav)))
    }

    function ModeRuntime({ ctx, themeApi, layerInstance }) {
      const mode = useModeStore()
      const [guideOpen, setGuideOpen] = useState(() => !guideSeen())
      const [chooserOpen, setChooserOpen] = useState(true)
      const [busy, setBusy] = useState('')
      const [err, setErr] = useState('')
      const busyRef = useRef(false)
      const mountedRef = useRef(true)
      const lastThemeRef = useRef('')
      const showChooser = chooserOpen && !guideOpen

      function mainRow() {
        const sessions = safeService(ctx, 'sessions')
        let snap = null
        try { snap = sessions && sessions.list && sessions.list.getSnapshot ? sessions.list.getSnapshot() : null } catch (_) { snap = null }
        if (!snap) return null
        const ids = Array.isArray(snap.ids) ? snap.ids : Object.keys(snap.byId || {})
        for (const id of ids) {
          const row = snap.byId ? snap.byId[id] : null
          if (!row || !row.id || row.origin === 'subagent') continue
          const rb = row.retainedBy || {}
          if ((rb.mainView || 0) > 0) return row
        }
        return null
      }

      function applyRuntime(r, row) {
        const m = r && r.mode === 'work' ? 'work' : 'companion'
        const sid = row && row.id ? row.id : ((r && r.sessionId) || '')
        const prev = modeStore.get()
        modeStore.set({
          loaded: true, mode: m, label: (r && r.label) || MODE_LABEL[m], bound: !!(r && r.bound),
          sessionId: sid, blank: row ? !!row.blank : prev.blank,
          modeFilterOff: !!(r && r.modeFilterOff), counts: (r && r.counts) || null, views: (r && r.views) || null,
          countsKey: JSON.stringify((r && r.counts) || null), viewsKey: JSON.stringify((r && r.views) || null), error: '',
        })
        if (lastThemeRef.current !== m) {
          lastThemeRef.current = m
          if (themeApi) themeApi.apply(m)
        }
      }

      async function createFreshConversation(beforeId) {
        const ws = safeService(ctx, 'uiWorkspace')
        if (!ws || typeof ws.startSession !== 'function') return null
        try {
          const result = ws.startSession()
          if (result && typeof result.then === 'function') await result
        } catch (e) { throw new Error('没能新开对话：' + (e && e.message ? e.message : String(e))) }
        const startedAt = Date.now()
        while (Date.now() - startedAt < 4000) {
          await sleep(100)
          if (!mountedRef.current) return null
          const row = mainRow()
          if (row && row.id && row.id !== beforeId) return row
        }
        return null
      }

      async function chooseStartup(m) {
        if (busyRef.current) return
        busyRef.current = true
        setBusy('startup:' + m); setErr('')
        try {
          let row = mainRow()
          if (!row) {
            row = await createFreshConversation(null)
            if (!row) throw new Error('没能找到当前对话，也没能新开一段对话。')
          }
          const cur = await api('/mode/state?sessionId=' + encodeURIComponent(row.id)).catch(() => null)
          if (!row.blank) {
            const keep = cur ? (cur.bound ? cur.mode === m : m === 'companion') : (m === 'companion')
            if (keep) {
              applyRuntime(cur || { mode: m, bound: false }, row)
              setChooserOpen(false)
              return
            }
            const fresh = await createFreshConversation(row.id)
            if (!fresh) throw new Error('宿主没能新开对话；当前对话保持原样。')
            row = fresh
          }
          const r = await api('/mode/bind', { sessionId: row.id, mode: m, source: 'startup-chooser' })
          applyRuntime(r, row)
          setChooserOpen(false)
        } catch (e) { setErr(String(e && e.message ? e.message : e)) }
        finally { busyRef.current = false; setBusy('') }
      }

      async function switchTop(m) {
        if (busyRef.current) return
        if (modeStore.get().loaded && modeStore.get().mode === m) return
        busyRef.current = true
        setBusy('top:' + m); setErr('')
        try {
          const before = mainRow()
          // 宿主对“还是空白的新对话”会复用同一个空会话；为空时直接绑定它更稳，避免 startSession 复用导致等待失败。
          const row = before && before.blank ? before : await createFreshConversation(before ? before.id : null)
          if (!row) throw new Error('宿主没有新开对话，当前对话保持原样；可以再试一次。')
          const r = await api('/mode/bind', { sessionId: row.id, mode: m, source: 'top-mode-button' })
          applyRuntime(r, row)
          setChooserOpen(false)
        } catch (e) { setErr(String(e && e.message ? e.message : e)) }
        finally { busyRef.current = false; setBusy('') }
      }

      useEffect(() => {
        mountedRef.current = true
        const onGuideOpen = () => setGuideOpen(true)
        const onGuideClosed = () => setGuideOpen(false)
        window.addEventListener(GUIDE_EVENT, onGuideOpen)
        window.addEventListener(GUIDE_CLOSED_EVENT, onGuideClosed)
        async function pollOnce() {
          if (!mountedRef.current || busyRef.current) return
          const row = mainRow()
          const sid = row ? row.id : ''
          let r
          try { r = await api('/mode/state' + (sid ? '?sessionId=' + encodeURIComponent(sid) : '')) }
          catch (e) { if (mountedRef.current) modeStore.set({ loaded: true, error: String(e && e.message ? e.message : e) }); return }
          if (!mountedRef.current || busyRef.current) return
          const nowRow = mainRow()
          if (nowRow && row && nowRow.id !== row.id) return
          applyRuntime(r, nowRow || row)
        }
        const tick = () => { pollOnce().catch(() => {}) }
        tick()
        const timer = setInterval(tick, 800)
        return () => {
          mountedRef.current = false
          clearInterval(timer)
          window.removeEventListener(GUIDE_EVENT, onGuideOpen)
          window.removeEventListener(GUIDE_CLOSED_EVENT, onGuideClosed)
        }
      }, [])

      useEffect(() => {
        if (!showChooser) return undefined
        const onKey = (e) => {
          if (e.key === 'Escape' && !busyRef.current) { e.preventDefault(); chooseStartup('companion') }
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [showChooser])

      const overlay = h('div', { className: LAYER_CLASS, 'data-ymc-instance': layerInstance },
        h('style', null, CSS),
        showChooser ? h('div', { className: 'ymc-mode-chooser-backdrop', role: 'presentation', 'data-ymc-mode': mode.mode },
          h('section', { className: 'ymc-mode-chooser', role: 'dialog', 'aria-modal': 'true', 'aria-label': '选择本次对话模式' },
            h('button', { type: 'button', className: 'ymc-mode-chooser-x', onClick: () => chooseStartup('companion'), disabled: !!busy, 'aria-label': '用默认陪伴模式进入' }, '×'),
            h('div', { className: 'ymc-mode-chooser-kicker' }, '每次启动 · 重新选一次'),
            h('h2', null, '今天想用哪种方式开始？'),
            h('p', { className: 'ymc-mode-chooser-lead' }, '这个选择不记在上一次里；选好以后，会话会按它所属的模式继续。'),
            h('div', { className: 'ymc-mode-chooser-grid' },
              h('button', { type: 'button', className: 'ymc-mode-choice companion', disabled: !!busy, onClick: () => chooseStartup('companion') },
                h('span', { className: 'ymc-mode-choice-mark', 'aria-hidden': true }, '陪'),
                h('strong', null, '陪伴模式'),
                h('small', null, busy === 'startup:companion' ? '正在准备对话…' : '暖亮 · 先接话，慢慢聊')),
              h('button', { type: 'button', className: 'ymc-mode-choice work', disabled: !!busy, onClick: () => chooseStartup('work') },
                h('span', { className: 'ymc-mode-choice-mark', 'aria-hidden': true }, '工'),
                h('strong', null, '工作模式'),
                h('small', null, busy === 'startup:work' ? '正在准备对话…' : '深冷 · 专心办事，把话说清'))),
            h('p', { className: 'ymc-mode-chooser-note' }, '不选、点 × 或按 Esc：用默认的陪伴模式。已有会话会保留自己的模式。'),
            err ? h('div', { className: 'ymc-mode-err', role: 'alert' }, err) : null)) : null,
        mode.loaded && !showChooser ? h('div', { className: 'ymc-mode-dock', role: 'group', 'aria-label': '切换对话模式（按所选模式新开一段对话）' },
          h('button', { type: 'button', className: 'ymc-mode-dock-btn companion' + (mode.mode === 'companion' ? ' on' : ''), 'aria-pressed': mode.mode === 'companion', disabled: !!busy, title: '按陪伴模式新开一段对话', onClick: () => switchTop('companion') },
            h('span', { className: 'ymc-mode-dot', 'aria-hidden': true }), busy === 'top:companion' ? '正在开新对话…' : '陪伴模式'),
          h('button', { type: 'button', className: 'ymc-mode-dock-btn work' + (mode.mode === 'work' ? ' on' : ''), 'aria-pressed': mode.mode === 'work', disabled: !!busy, title: '按工作模式新开一段对话', onClick: () => switchTop('work') },
            h('span', { className: 'ymc-mode-dot', 'aria-hidden': true }), busy === 'top:work' ? '正在开新对话…' : '工作模式')) : null,
        err && !showChooser ? h('div', { className: 'ymc-mode-toast', role: 'alert' }, h('span', null, err), h('button', { type: 'button', onClick: () => setErr('') }, '知道了')) : null)
      const layerHost = ReactDOM && typeof ReactDOM.createPortal === 'function' ? getLayerHost() : null
      if (layerHost) {
        return ReactDOM.createPortal(overlay, layerHost)
      }
      return overlay
    }

    const TABS = [
      ['library', '记忆图书馆', '书'],
      ['inbox', '复核收件箱', '篮'],
      ['recall', '回忆测试台', '试'],
      ['pending', '挂念账', '念'],
      ['ops', '运行与设置', '舵'],
    ]

    /* ------------------------------------------------------------ 图书馆 */
    function BookCard({ card, onOpen }) {
      return h('button', { type: 'button', key: card.id, className: 'ymc-book ' + card.kind, onClick: onOpen },
        h('div', { className: 'ymc-book-top' }, h('span', { className: 'ymc-book-kind' }, card.kind === 'anchor' ? '锚' : '知'), h('span', { className: 'ymc-book-topic' }, card.topic || '未分类'), card.used > 0 ? h('span', { className: 'ymc-used-dot', title: '真被用过' }, '用过') : null,
          h('span', { className: 'ymc-badges' },
            card.modeBucket === 'shared' ? h('span', { className: 'ymc-badge shared' }, '共享') : null,
            card.styleStatus === 'applied' ? h('span', { className: 'ymc-badge style' }, '文风 v' + card.styleVersion) : null,
            card.styleFallback ? h('span', { className: 'ymc-badge fallback' }, '原文兜底') : null)),
        h('h4', null, card.title),
        h('p', null, clip(card.excerpt || '', 96)),
        h('div', { className: 'ymc-book-foot' }, h('span', { className: 'ymc-wdot', title: '权重 ' + card.weight }, 'w' + card.weight), card.tone ? h('span', null, card.tone) : null, card.exemptFlag ? h('span', { className: 'ymc-em' }, '豁免') : null, (card.clues || []).slice(0, 2).map((x) => h('span', { key: x, className: 'ymc-clue-mini' }, '#' + x))))
    }

    function pageLinks(current, total) {
      if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1)
      const wanted = [...new Set([1, total, current - 1, current, current + 1].filter((n) => n >= 1 && n <= total))].sort((a, b) => a - b)
      const out = []
      wanted.forEach((n, i) => { if (i && n - wanted[i - 1] > 1) out.push('…'); out.push(n) })
      return out
    }

    function Library({ version, notify, bump }) {
      // 概览兜底常驻；目录与详情只在需要时请求。目录的分页/搜索/筛选全部在后端做，页面不再拿全量正文。
      const modeInfo = useModeStore()
      const activeMode = modeInfo.mode === 'work' ? 'work' : 'companion'
      // 两种模式各自拥有自己的主视图 + 共享视图；对方模式的卡在记忆核心界面不出现。
      const allowedViews = activeMode === 'work' ? ['work', 'shared'] : ['companion', 'shared']
      const modeQ = '&mode=' + encodeURIComponent(activeMode) + (modeInfo.sessionId ? '&sessionId=' + encodeURIComponent(modeInfo.sessionId) : '')
      const [viewArea, setViewArea] = useState(activeMode)
      const areaView = allowedViews.includes(viewArea) ? viewArea : activeMode
      const overview = useResource('/library/overview?view=' + encodeURIComponent(areaView) + modeQ, version)
      const [query, setQuery] = useState('')
      const [debouncedQuery, setDebouncedQuery] = useState('')
      const [kind, setKind] = useState('all')
      const [topic, setTopic] = useState('all')
      const [onlyUsed, setOnlyUsed] = useState(false)
      const [sort, setSort] = useState('topic')
      const [page, setPage] = useState(1)
      const [pageSize, setPageSize] = useState(24)
      const [browsing, setBrowsing] = useState(false)
      const [viewMode, setViewMode] = useState('books')
      const [selectedId, setSelectedId] = useState(null)
      const [maintOpen, setMaintOpen] = useState(false)
      useEffect(() => {
        setViewArea(activeMode)
        setSelectedId(null)
        setMaintOpen(false)
        setQuery('')
        setDebouncedQuery('')
        setKind('all')
        setTopic('all')
        setOnlyUsed(false)
        setPage(1)
        setBrowsing(false)
      }, [activeMode])
      useEffect(() => {
        const timer = setTimeout(() => setDebouncedQuery(query.trim()), 240)
        return () => clearTimeout(timer)
      }, [query])
      const ov = overview.data
      const topics = (ov && ov.topics) || []
      const active = query.trim() !== debouncedQuery
      const hasActiveFilters = !!query.trim() || kind !== 'all' || topic !== 'all' || onlyUsed
      const wantsCatalog = browsing || hasActiveFilters
      const params = new URLSearchParams()
      params.set('page', String(page))
      params.set('pageSize', String(pageSize))
      params.set('sort', sort)
      params.set('kind', kind)
      params.set('view', areaView)
      params.set('mode', activeMode)
      if (modeInfo.sessionId) params.set('sessionId', modeInfo.sessionId)
      if (topic !== 'all') params.set('topic', topic)
      if (onlyUsed) params.set('used', '1')
      if (debouncedQuery) params.set('q', debouncedQuery)
      const catalogPath = wantsCatalog && !active ? '/library?' + params.toString() : null
      const catalog = useResource(catalogPath, version)
      const resetFilters = () => { setQuery(''); setDebouncedQuery(''); setKind('all'); setTopic('all'); setOnlyUsed(false); setPage(1); setBrowsing(true) }
      const backToOverview = () => { setQuery(''); setDebouncedQuery(''); setKind('all'); setTopic('all'); setOnlyUsed(false); setSort('topic'); setPage(1); setBrowsing(false) }
      const openTopic = (name) => { setQuery(''); setDebouncedQuery(''); setKind('all'); setTopic(name); setOnlyUsed(false); setSort('recent'); setPage(1); setBrowsing(true) }
      if (overview.loading && !ov) return h('div', { className: 'ymc-page' }, h(Loading, { text: '正在整理馆藏目录…' }))
      if (overview.error && !ov) return h('div', { className: 'ymc-page' }, h(ErrorBox, { message: overview.error, onRetry: overview.reload }))
      const counts = (ov && ov.counts) || { total: 0, anchors: 0, knowledge: 0, used: 0, topics: 0 }
      const data = catalog.data
      const cards = (data && data.cards) || []
      let groups = []
      if (data) {
        if (data.sort === 'recent') groups = [['最近整理', cards]]
        else {
          const m = new Map()
          cards.forEach((c) => { const k = c.topic || '未分类'; if (!m.has(k)) m.set(k, []); m.get(k).push(c) })
          groups = [...m.entries()]
        }
      }
      const toolbar = h('div', { className: 'ymc-toolbar ymc-library-tools' },
        h('div', { className: 'ymc-search' }, h('span', { 'aria-hidden': true }, '⌕'), h('input', { id: 'ymc-library-search', type: 'search', value: query, placeholder: '搜标题、正文、主题、线索…', onChange: (e) => { setQuery(e.target.value); setPage(1) }, 'aria-label': '搜索馆藏' })),
        h('select', { id: 'ymc-library-kind', value: kind, onChange: (e) => { setKind(e.target.value); setPage(1) }, 'aria-label': '卡片类型' }, h('option', { value: 'all' }, '全部类型'), h('option', { value: 'anchor' }, '记忆卡'), h('option', { value: 'knowledge' }, '知识条目')),
        h('select', { id: 'ymc-library-topic', value: topic, onChange: (e) => { setTopic(e.target.value); setPage(1) }, 'aria-label': '主题书架' }, h('option', { value: 'all' }, '全部主题'), topics.map((t) => h('option', { key: t.name, value: t.name }, t.name + '（' + t.count + '）'))),
        h('label', { className: 'ymc-check', htmlFor: 'ymc-library-used' }, h('input', { id: 'ymc-library-used', type: 'checkbox', checked: onlyUsed, onChange: (e) => { setOnlyUsed(e.target.checked); setPage(1) } }), '只看用过的'),
        h('div', { className: 'ymc-segment', role: 'group', 'aria-label': '目录排序' },
          h('button', { type: 'button', id: 'ymc-library-sort-topic', className: sort === 'topic' ? 'on' : '', 'aria-pressed': sort === 'topic', onClick: () => { setSort('topic'); setPage(1); setBrowsing(true) } }, '按主题'),
          h('button', { type: 'button', id: 'ymc-library-sort-recent', className: sort === 'recent' ? 'on' : '', 'aria-pressed': sort === 'recent', onClick: () => { setSort('recent'); setPage(1); setBrowsing(true) } }, '按时间')),
        h('button', { type: 'button', id: 'ymc-library-maint', className: 'ymc-btn ymc-btn-secondary ymc-btn-small', onClick: () => setMaintOpen(true), title: '归档夹、退役区、维护记录与回退' }, '旧卡维护账'))

      const overviewView = h('div', { className: 'ymc-overview', id: 'ymc-library-overview' },
        h('div', { className: 'ymc-overview-cta' },
          h('div', null, h('strong', null, '馆藏目录'), h('p', null, '先看最近入馆和常用的卡；要翻全部，就进目录按页找。列表只拿摘要，点开时才取完整正文。')),
          h('button', { type: 'button', id: 'ymc-library-browse', className: 'ymc-btn ymc-btn-primary', onClick: () => { setSort('topic'); setPage(1); setBrowsing(true) } }, '翻阅馆藏目录 →')),
        h('section', { className: 'ymc-overview-section' },
          h('div', { className: 'ymc-overview-head' }, h('h3', null, '新近入馆'), h('span', null, '最近 ' + ((ov && ov.recent) || []).length + ' 张')),
          ((ov && ov.recent) || []).length ? h('div', { className: 'ymc-books' }, ((ov && ov.recent) || []).map((c) => h(BookCard, { key: c.id, card: c, onOpen: () => setSelectedId(c.id) }))) : h('p', { className: 'ymc-overview-note' }, '馆藏里还没有长期卡。')),
        h('section', { className: 'ymc-overview-section' },
          h('div', { className: 'ymc-overview-head' }, h('h3', null, '最近用过'), h('span', null, '真被用上过的卡里，最近 ' + ((ov && ov.recentlyUsed) || []).length + ' 张')),
          ((ov && ov.recentlyUsed) || []).length ? h('div', { className: 'ymc-books' }, ((ov && ov.recentlyUsed) || []).map((c) => h(BookCard, { key: c.id, card: c, onOpen: () => setSelectedId(c.id) }))) : h('p', { className: 'ymc-overview-note' }, '还没有哪张卡被真实用过；这栏会随着日常使用亮起来。')),
        h('section', { className: 'ymc-overview-section' },
          h('div', { className: 'ymc-overview-head' }, h('h3', null, '主题书架'), h('span', null, counts.topics + ' 个主题，点一格就进那一架')),
          h('div', { className: 'ymc-topic-grid' }, topics.map((t) => h('button', { type: 'button', key: t.name, className: 'ymc-topic-tile', onClick: () => openTopic(t.name) }, h('span', { className: 'ymc-topic-name' }, t.name), h('span', { className: 'ymc-topic-count' }, h('b', null, t.count), h('small', null, ' 张')))))))

      const catalogView = catalog.error
        ? h(ErrorBox, { message: catalog.error, onRetry: catalog.reload })
        : (!data || active)
          ? h(Loading, { text: '正在按目录查找…' })
          : h('section', { className: 'ymc-catalog', 'aria-label': '馆藏目录', 'aria-busy': catalog.loading ? 'true' : undefined },
              h('div', { className: 'ymc-result-line ymc-result-rich' },
                h('span', null, '找到 ', h('b', null, data.total), ' 张', data.total ? ' · 第 ' + data.page + ' / ' + data.pageCount + ' 页' : ''),
                hasActiveFilters ? h('button', { type: 'button', className: 'ymc-link', onClick: resetFilters }, '清空筛选') : null,
                h('span', { className: 'ymc-result-spacer' }),
                h('button', { type: 'button', id: 'ymc-library-back-overview', className: 'ymc-link', onClick: backToOverview }, '回馆藏概览')),
              catalog.loading ? h('div', { className: 'ymc-inline-loading', role: 'status' }, h('span', { className: 'ymc-spinner', 'aria-hidden': true }), '正在翻页…') : null,
              data.total === 0
                ? h(Empty, { mark: '书', title: hasActiveFilters ? '这一页没找到匹配的卡' : '这一格书架是空的', text: hasActiveFilters ? '换个关键词或放宽筛选；也可以清空筛选回到全部目录。' : '柜子里还没有长期卡。', children: hasActiveFilters ? h('button', { type: 'button', className: 'ymc-btn ymc-btn-secondary', onClick: resetFilters }, '清空筛选') : null })
                : h('div', { className: catalog.loading ? 'ymc-catalog-body ymc-soft-loading' : 'ymc-catalog-body' },
                    groups.map(([name, list]) => h('section', { key: name, className: 'ymc-shelf' },
                      h('div', { className: 'ymc-shelf-head' }, h('h3', null, name), h('span', { className: 'ymc-shelf-line' }), h('small', null, '本页 ' + list.length + ' 张')),
                      h('div', { className: 'ymc-books' }, list.map((c) => h(BookCard, { key: c.id, card: c, onOpen: () => setSelectedId(c.id) })))))),
              data.total > 0 ? h('div', { className: 'ymc-pager-bar' },
                h('div', { className: 'ymc-pager', role: 'navigation', 'aria-label': '馆藏目录分页' },
                  h('button', { type: 'button', className: 'ymc-page-arrow', disabled: !data.hasPrev || catalog.loading, onClick: () => setPage(Math.max(1, data.page - 1)) }, '上一页'),
                  pageLinks(data.page, data.pageCount).map((n, i) => n === '…' ? h('span', { key: 'gap-' + i, className: 'ymc-page-gap' }, '…') : h('button', { type: 'button', key: n, className: 'ymc-page-num' + (n === data.page ? ' on' : ''), 'aria-current': n === data.page ? 'page' : undefined, disabled: catalog.loading, onClick: () => setPage(n) }, String(n))),
                  h('button', { type: 'button', className: 'ymc-page-arrow', disabled: !data.hasNext || catalog.loading, onClick: () => setPage(Math.min(data.pageCount, data.page + 1)) }, '下一页')),
                h('label', { className: 'ymc-page-size', htmlFor: 'ymc-library-pagesize' }, '每页 ', h('select', { id: 'ymc-library-pagesize', value: pageSize, disabled: catalog.loading, onChange: (e) => { setPageSize(Number(e.target.value)); setPage(1) } }, [12, 24, 48].map((n) => h('option', { key: n, value: n }, n + ' 张'))), '显示')) : null)

      const modeTabs = h('div', { className: 'ymc-library-modes', role: 'tablist', 'aria-label': '图书馆视图' },
        h('div', { className: 'ymc-segment' },
          h('button', { type: 'button', role: 'tab', id: 'ymc-mode-books', 'aria-selected': viewMode === 'books', 'aria-controls': 'ymc-library-books', className: viewMode === 'books' ? 'on' : '', onClick: () => { setViewMode('books'); setSelectedId(null) } }, '书架 · 目录'),
          h('button', { type: 'button', role: 'tab', id: 'ymc-mode-stars', 'aria-selected': viewMode === 'stars', 'aria-controls': 'ymc-library-stars', className: viewMode === 'stars' ? 'on' : '', onClick: () => { setViewMode('stars'); setSelectedId(null) } }, '主题星图'),
          ),
        h('span', { className: 'ymc-library-mode-note' }, '星图只是换个角度看看同一座馆；不替代目录。'))
      const modeHint = viewMode === 'stars'
        ? '把长期卡铺成一片夜空：每颗星是一张卡，每个星座是一个主题。只读视图，点星才翻开原文。'
        : '先看馆藏概览，或者直接搜一件你记得的事；目录按页翻，点开一张才取它的完整正文。'
      const viewHint = areaView === 'companion'
        ? '陪伴模式只看陪伴记忆与共享记忆；工作卡不会出现在记忆核心界面和星图里。'
        : areaView === 'work'
          ? '工作记忆只展示工作卡与共享卡：共享卡按工作文风呈现；陪伴卡不会出现在记忆核心界面和星图里。'
          : '共享记忆两边都能读，事实只有一份；左右两种口吻分别登记、可逐张回退。'
      const viewTabs = h('div', { className: 'ymc-view-tabs', role: 'tablist', 'aria-label': '记忆归属视图' },
        h('div', { className: 'ymc-segment' }, allowedViews.map((v) => h('button', {
          key: v, type: 'button', role: 'tab', id: 'ymc-view-' + v, 'aria-selected': areaView === v,
          className: areaView === v ? 'on' : '',
          onClick: () => { if (v === areaView) return; setViewArea(v); setSelectedId(null); setMaintOpen(false); setPage(1); setBrowsing(false); setQuery(''); setDebouncedQuery(''); setKind('all'); setTopic('all'); setOnlyUsed(false) },
        }, v === 'companion' ? '陪伴记忆' : (v === 'work' ? '工作记忆' : '共享记忆')))),
        h('span', { className: 'ymc-view-note' }, viewHint))
      return h('div', { className: 'ymc-page' },
        h(PageHead, { eyebrow: '书架 · 长期记忆', title: '记忆图书馆', desc: viewHint + ' ' + modeHint }),
        h('div', { className: 'ymc-stats' },
          h('div', { className: 'ymc-stat' }, h('b', null, counts.total), h('span', null, '在架长期卡')),
          h('div', { className: 'ymc-stat' }, h('b', null, counts.anchors), h('span', null, '记忆卡 · ' + counts.knowledge + ' 条知识')),
          h('div', { className: 'ymc-stat' }, h('b', null, counts.used), h('span', null, '真被用过')),
          h('div', { className: 'ymc-stat' }, h('b', null, counts.topics), h('span', null, '主题书架'))),
        viewTabs,
        modeTabs,
        h('div', { id: 'ymc-library-books', role: 'tabpanel', 'aria-labelledby': 'ymc-mode-books', hidden: viewMode !== 'books' },
          toolbar,
          wantsCatalog ? catalogView : overviewView),
        viewMode === 'stars' ? h('div', { id: 'ymc-library-stars', role: 'tabpanel', 'aria-labelledby': 'ymc-mode-stars' }, h(StarMap, { version, view: areaView, onOpen: (id) => setSelectedId(id) })) : null,
        selectedId ? h(CardDialog, { id: selectedId, version, view: areaView, activeMode, notify, bump, onClose: () => setSelectedId(null) }) : null,
        maintOpen ? h(MaintenanceCenter, { version, view: areaView, notify, bump, onClose: () => setMaintOpen(false) }) : null)
    }

    /* ------------------------------------------------------------ 图书馆可视化：主题星图 */
    const STAR_TAU = Math.PI * 2
    const STAR_GOLDEN = Math.PI * (3 - Math.sqrt(5))
    const STAR_ANCHOR = [255, 216, 148]
    const STAR_KNOW = [158, 212, 255]
    // 星图颜色按归属分：陪伴暖金、工作冷蓝、共享月白淡紫；种类改由圆点/菱形区分。
    const STAR_TONE_RGB = {
      companion: STAR_ANCHOR,
      work: [126, 196, 255],
      shared: [224, 205, 255],
      memory: STAR_ANCHOR,
      knowledge: STAR_KNOW,
    }
    const STAR_BUCKETS = ['companion', 'work', 'shared']
    function starBucket(card) {
      const b = card && card.modeBucket
      return b === 'companion' || b === 'work' || b === 'shared' ? b : null
    }
    function starToneOf(card) {
      if (typeof card === 'string') {
        if (card === 'knowledge') return 'knowledge'
        if (card === 'anchor') return 'memory'
        return STAR_TONE_RGB[card] ? card : 'memory'
      }
      return starBucket(card) || (card && card.kind === 'knowledge' ? 'knowledge' : 'memory')
    }
    function starToneRgb(cardOrTone) {
      if (typeof cardOrTone === 'string' && STAR_TONE_RGB[cardOrTone]) return STAR_TONE_RGB[cardOrTone]
      return STAR_TONE_RGB[starToneOf(cardOrTone)] || STAR_ANCHOR
    }
    function starBucketLabel(bucket) {
      return bucket === 'companion' ? '陪伴卡' : (bucket === 'work' ? '工作卡' : (bucket === 'shared' ? '共享卡' : ''))
    }
    // 星域后方的“呼吸雾”：旧数据仍按暖金锚点/冷蓝知识；带归属的卡按陪伴/工作/共享三色取雾。
    // 只用低透明度的宽椭圆软雾，不盖星核、不碰标签；一组主雾加一缕偏心的薄雾，让每片夜色有方向感。
    const STAR_MIST = {
      warm: {
        main: 0.108, wisp: 0.047,
        stops: [[0, [255, 173, 118], 1], [0.38, [231, 135, 122], 0.64], [0.7, [165, 108, 148], 0.28], [1, [99, 79, 150], 0]]
      },
      cool: {
        main: 0.108, wisp: 0.047,
        stops: [[0, [139, 198, 246], 1], [0.38, [95, 157, 235], 0.64], [0.7, [70, 115, 207], 0.28], [1, [43, 66, 151], 0]]
      },
      companion: {
        main: 0.108, wisp: 0.047,
        stops: [[0, [255, 173, 118], 1], [0.38, [231, 135, 122], 0.64], [0.7, [165, 108, 148], 0.28], [1, [99, 79, 150], 0]]
      },
      work: {
        main: 0.108, wisp: 0.047,
        stops: [[0, [120, 190, 255], 1], [0.38, [82, 148, 240], 0.64], [0.7, [60, 106, 205], 0.28], [1, [38, 58, 145], 0]]
      },
      shared: {
        main: 0.108, wisp: 0.047,
        stops: [[0, [228, 207, 255], 1], [0.38, [188, 160, 244], 0.64], [0.7, [134, 108, 208], 0.28], [1, [74, 57, 146], 0]]
      }
    }
    const STAR_MAP_W = 1500
    const STAR_MAP_H = 1000
    const STAR_ZOOM_MIN = 0.8
    const STAR_ZOOM_MAX = 2.4
    const STAR_PAN_X_MAX = 1300
    const STAR_PAN_Y_MAX = 800
    // 星核之间的最小构图间距：稳定哈希偶尔把两张卡撒到几乎同一点（甚至不到 1 单位），
    // 画出来会叠成一颗星，明明计数是 19 却只数得出 18。布局时做一遍确定性的轻推开。
    const STAR_CORE_GAP = 8
    const STAR_FONT = '"Noto Serif SC","Songti SC","STSong","SimSun",serif'

    function starRgb(kind) { return kind === 'knowledge' ? STAR_KNOW : STAR_ANCHOR }
    function starRgba(rgb, a) { return 'rgba(' + rgb[0] + ',' + rgb[1] + ',' + rgb[2] + ',' + a + ')' }
    function starClamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)) }
    // 按团里真实的锚点/知识占比选雾色；两色混居时按比例叠两层，而不是简单把整团染成某一种颜色。
    function starMistProfile(cluster) {
      if (!cluster) return { warmShare: 0, coolShare: 0, warmCount: 0, coolCount: 0, temperature: 'empty' }
      let warm = cluster.warmCount
      let cool = cluster.coolCount
      if (!Number.isFinite(warm) || !Number.isFinite(cool)) {
        const items = (cluster.items && cluster.items.length) ? cluster.items : ((cluster.stars || []).map((s) => s.card || s).filter(Boolean))
        warm = items.filter((c) => c.kind !== 'knowledge').length
        cool = items.length - warm
        if (!items.length && Number.isFinite(cluster.count)) {
          if (cluster.cool) { warm = 0; cool = cluster.count } else { warm = cluster.count; cool = 0 }
        }
      }
      const total = warm + cool
      if (!(total > 0)) return { warmShare: 0, coolShare: 0, warmCount: 0, coolCount: 0, temperature: 'empty' }
      return {
        warmShare: warm / total, coolShare: cool / total, warmCount: warm, coolCount: cool,
        temperature: warm > cool ? 'warm' : (cool > warm ? 'cool' : 'balanced')
      }
    }
    // 星图里带归属的卡按陪伴/工作/共享三种色调铺雾；旧数据（没有 modeBucket）返回 null，继续走原来的暖/冷配方。
    function starBucketProfile(cluster) {
      if (!cluster) return null
      let counts = { companion: 0, work: 0, shared: 0 }
      const bc = cluster.bucketCounts
      if (bc && (Number(bc.companion) + Number(bc.work) + Number(bc.shared)) > 0) {
        counts = { companion: Number(bc.companion) || 0, work: Number(bc.work) || 0, shared: Number(bc.shared) || 0 }
      } else {
        const items = (cluster.items && cluster.items.length) ? cluster.items : ((cluster.stars || []).map((s) => s.card || s).filter(Boolean))
        let hasBucket = false
        for (const item of items) {
          const b = starBucket(item)
          if (!b) continue
          hasBucket = true
          counts[b] += 1
        }
        if (!hasBucket) return null
      }
      const total = counts.companion + counts.work + counts.shared
      if (!(total > 0)) return null
      const dominant = counts.companion >= counts.work && counts.companion >= counts.shared
        ? 'companion' : (counts.work >= counts.shared ? 'work' : 'shared')
      return {
        total, counts, companionShare: counts.companion / total, workShare: counts.work / total, sharedShare: counts.shared / total,
        temperature: dominant,
      }
    }
    // 雾层配方是纯函数：画布只负责按椭圆渐变上色，测试可直接核对暖团/冷团/混居团的温度、力度和稳定性。
    function starMistLayers(cluster) {
      const bucketProfile = starBucketProfile(cluster)
      if (bucketProfile) {
        const seed = cluster && Number.isFinite(cluster.seed) ? cluster.seed >>> 0 : starRand(cluster && cluster.name || '')
        const baseAngle = ((seed % 1440) / 1440) * STAR_TAU
        const layers = []
        const shares = { companion: bucketProfile.companionShare, work: bucketProfile.workShare, shared: bucketProfile.sharedShare }
        ;['companion', 'work', 'shared'].forEach((temperature, index) => {
          const share = shares[temperature]
          if (!(share > 0.0001)) return
          const angle = baseAngle + index * 1.31
          layers.push({ temperature, share, alpha: STAR_MIST[temperature].main, dx: Math.cos(angle) * 0.10, dy: Math.sin(angle) * 0.08, rx: 3.46, ry: 2.50, rot: angle * 0.73 + 0.18 })
          const wispAngle = angle + 2.08 + index * 0.58
          layers.push({ temperature, share, alpha: STAR_MIST[temperature].wisp, dx: Math.cos(wispAngle) * 0.60, dy: Math.sin(wispAngle) * 0.43, rx: 2.12, ry: 1.46, rot: wispAngle + 0.82 })
        })
        return layers
      }
      const profile = starMistProfile(cluster)
      const seed = cluster && Number.isFinite(cluster.seed) ? cluster.seed >>> 0 : starRand(cluster && cluster.name || '')
      const baseAngle = ((seed % 1440) / 1440) * STAR_TAU
      const layers = []
      ;[['warm', profile.warmShare], ['cool', profile.coolShare]].forEach(([temperature, share], index) => {
        if (!(share > 0.0001)) return
        const angle = baseAngle + index * 1.31
        layers.push({ temperature, share, alpha: STAR_MIST[temperature].main, dx: Math.cos(angle) * 0.10, dy: Math.sin(angle) * 0.08, rx: 3.46, ry: 2.50, rot: angle * 0.73 + 0.18 })
        const wispAngle = angle + 2.08 + index * 0.58
        layers.push({ temperature, share, alpha: STAR_MIST[temperature].wisp, dx: Math.cos(wispAngle) * 0.60, dy: Math.sin(wispAngle) * 0.43, rx: 2.12, ry: 1.46, rot: wispAngle + 0.82 })
      })
      return layers
    }
    function drawStarMist(ctx, cluster, x, y, radius, light, time, calm) {
      const layers = starMistLayers(cluster)
      if (!layers.length) return
      const seam = ((cluster.seed >>> 0) % 9973) / 9973 * STAR_TAU
      const breath = calm ? 1 : 0.96 + 0.04 * Math.sin(time * 0.00024 + seam)
      for (const layer of layers) {
        const palette = STAR_MIST[layer.temperature]
        const alpha = layer.alpha * layer.share * light * breath
        ctx.save()
        ctx.translate(x + layer.dx * radius, y + layer.dy * radius)
        ctx.rotate(layer.rot)
        ctx.scale(layer.rx * radius, layer.ry * radius)
        const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
        for (const stop of palette.stops) g.addColorStop(stop[0], starRgba(stop[1], alpha * stop[2]))
        ctx.fillStyle = g
        ctx.beginPath()
        ctx.arc(0, 0, 1, 0, STAR_TAU)
        ctx.fill()
        ctx.restore()
      }
    }
    // 滚轮以鼠标所指位置为锚点缩放星图：光标下的星尽量留在原地，而不是整幅图只向画布中心放大。
    // deltaMode: 0 像素 / 1 行 / 2 页；每格限制最大步幅，触控板的细小 delta 则平滑累积。
    function starWheelView(view, rectW, rectH, clientX, clientY, deltaY, deltaMode = 0) {
      const unit = deltaMode === 1 ? 16 : (deltaMode === 2 ? rectH : 1)
      const dy = Number(deltaY) * unit
      if (!Number.isFinite(dy) || dy === 0 || !(rectW > 0) || !(rectH > 0)) return null
      const current = starClamp(view.zoom, STAR_ZOOM_MIN, STAR_ZOOM_MAX)
      const factor = Math.min(1.28, Math.max(0.78, Math.exp(-starClamp(dy, -240, 240) * 0.0018)))
      const zoom = starClamp(current * factor, STAR_ZOOM_MIN, STAR_ZOOM_MAX)
      const px = starClamp(clientX, 0, rectW)
      const py = starClamp(clientY, 0, rectH)
      const cx = rectW / 2
      const cy = rectH / 2
      const ratio = zoom / current
      const panX = starClamp(px - cx - ((px - cx) - view.panX) * ratio, -STAR_PAN_X_MAX, STAR_PAN_X_MAX)
      const panY = starClamp(py - cy - ((py - cy) - view.panY) * ratio, -STAR_PAN_Y_MAX, STAR_PAN_Y_MAX)
      return { zoom, panX, panY, changed: Math.abs(zoom - current) > 0.000001 }
    }
    // 点主题名时的取景：目标星域按屏幕面积取一个舒服的半径，平移让它的中心落到画布中央。
    // 世界坐标与缩放换算都来自同一套星图投影，不读也不写记忆数据。
    function starFocusView(cluster, cssW, cssH, fit) {
      if (!cluster || !(cssW > 0) || !(cssH > 0) || !(fit > 0)) return null
      const targetR = Math.min(cssW * 0.29, cssH * 0.34)
      const zoom = starClamp(targetR / Math.max(1, cluster.cloudR * fit), 1.32, STAR_ZOOM_MAX)
      const scale = fit * zoom
      return {
        zoom,
        panX: starClamp(-(cluster.cx - STAR_MAP_W / 2) * scale, -STAR_PAN_X_MAX, STAR_PAN_X_MAX),
        panY: starClamp(-(cluster.cy - STAR_MAP_H / 2) * scale, -STAR_PAN_Y_MAX, STAR_PAN_Y_MAX),
      }
    }
    function starRand(text) {
      let h = 2166136261 >>> 0
      const s = String(text || '')
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
      return h >>> 0
    }
    function starRng(seed) {
      let a = seed >>> 0
      return function next() {
        a = (a + 0x6D2B79F5) >>> 0
        let t = a
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
      }
    }
    function starWeight(value) {
      const n = Math.round(Number(value))
      return Number.isFinite(n) ? Math.min(5, Math.max(1, n)) : 1
    }
    // 夜空的常态亮度要压住：权重只留一个温和的梯度，让普通星安静发光，把更亮的层次留给真实 used 与悬停邻星。
    function starCoreAlpha(weight) { return 0.48 + 0.06 * starWeight(weight) }
    const STAR_DUST = (() => {
      const rnd = starRng(0x51A7C0DE)
      return Array.from({ length: 150 }, () => ({ x: rnd(), y: rnd(), size: rnd() < 0.86 ? 1 : 1.5, a: 0.14 + rnd() * 0.42, speed: 0.35 + rnd() * 1.1, phase: rnd() * STAR_TAU }))
    })()
    // 总星图不只让人“拍照”时好看：在主题星团的后面，也养一小群会随夜风慢慢漂移的星尘。
    // 它们只是气氛，不是卡、不算数、不参与命中；总数控制在 48，颜色沿用星图的冷蓝、月紫、暖金。
    const STAR_DRIFT_TINTS = [[159, 208, 255], [221, 204, 239], [255, 224, 170]]
    const STAR_DRIFT_MOTES = (() => {
      const rnd = starRng(0x57A7D057)
      const cols = 8
      const rows = 6
      return Array.from({ length: cols * rows }, (_, i) => {
        const col = i % cols
        const row = Math.floor(i / cols)
        const angle = -0.28 + (rnd() - 0.5) * 1.7
        const speed = 0.0018 + rnd() * 0.0030
        return {
          x: (col + 0.12 + rnd() * 0.76) / cols,
          y: (row + 0.12 + rnd() * 0.76) / rows,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed * 0.62,
          wobble: 4 + rnd() * 10,
          wave: 0.00018 + rnd() * 0.00022,
          phase: rnd() * STAR_TAU,
          twinkle: 0.00055 + rnd() * 0.00055,
          tone: rnd(),
          alpha: 0.24 + rnd() * 0.24,
          size: rnd() < 0.34 ? 1.4 : (rnd() < 0.72 ? 1.8 : 2.2)
        }
      })
    })()
    function starDriftAt(mote, w, h, ms, calm) {
      if (!mote || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
      const t = calm ? 0 : (Number.isFinite(ms) ? ms : 0)
      const margin = 14
      const spanX = w + margin * 2
      const spanY = h + margin * 2
      const wave = calm ? 0 : mote.wobble
      const ox = Math.sin(t * mote.wave + mote.phase) * wave
      const oy = Math.cos(t * mote.wave * 0.83 + mote.phase) * wave * 0.58
      const wrap = (v, span) => (((v % span) + span) % span)
      // 在边缘留一段平滑淡出；绕回另一边时已经透明，不会突然闪进画面。
      const x = wrap(mote.x * spanX + t * mote.vx + ox, spanX) - margin
      const y = wrap(mote.y * spanY + t * mote.vy + oy, spanY) - margin
      const edge = starClamp(Math.min(x + margin, w + margin - x, y + margin, h + margin - y) / 22, 0, 1)
      const shine = calm ? 0.72 : 0.62 + 0.38 * Math.sin(t * mote.twinkle + mote.phase)
      const rgb = STAR_DRIFT_TINTS[mote.tone < 0.42 ? 0 : (mote.tone < 0.78 ? 1 : 2)]
      return { x, y, alpha: starClamp(mote.alpha * shine * edge, 0, 1), rgb, size: mote.size }
    }
    function drawStarDrift(ctx, w, h, time, calm, light) {
      if (!(light > 0.002)) return
      // 它们比数据星更软、更小、没有白炽星核：是一层会呼吸的夜航浮尘，而不是额外的卡。
      ctx.save()
      ctx.globalCompositeOperation = 'lighter'
      for (const mote of STAR_DRIFT_MOTES) {
        const p = starDriftAt(mote, w, h, time, calm)
        if (!p || p.alpha <= 0.002) continue
        const rgb = p.rgb
        const a = starClamp(p.alpha * light, 0, 1)
        const cx = p.x + p.size / 2
        const cy = p.y + p.size / 2
        const radius = p.size * 3.3
        const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius)
        glow.addColorStop(0, starRgba(rgb, a * 0.56))
        glow.addColorStop(0.3, starRgba(rgb, a * 0.32))
        glow.addColorStop(0.62, starRgba(rgb, a * 0.105))
        glow.addColorStop(1, starRgba(rgb, 0))
        ctx.fillStyle = glow
        ctx.beginPath()
        ctx.arc(cx, cy, radius, 0, STAR_TAU)
        ctx.fill()
        ctx.fillStyle = starRgba(rgb, Math.min(1, a * 1.24))
        ctx.beginPath()
        ctx.arc(cx, cy, p.size * 0.62, 0, STAR_TAU)
        ctx.fill()
      }
      ctx.restore()
    }
    const STAR_SPRITES = new Map()
    function starSprite(card, weight, aura) {
      const tone = starToneOf(card)
      const kind = (typeof card === 'string' ? card : (card && card.kind)) === 'knowledge' ? 'knowledge' : 'anchor'
      const key = tone + ':' + kind + weight + (aura ? 'A' : 'S')
      if (STAR_SPRITES.has(key)) return STAR_SPRITES.get(key)
      const rgb = starToneRgb(tone)
      const base = [1.05, 1.3, 1.6, 2.0, 2.55][weight - 1]
      const radius = aura ? base * 6.4 : base * 2.65
      const size = Math.ceil(radius * 2)
      const quality = 2
      const cv = document.createElement('canvas')
      cv.width = size * quality
      cv.height = size * quality
      const g = cv.getContext('2d')
      g.scale(quality, quality)
      const center = size / 2
      const grad = g.createRadialGradient(center, center, 0, center, center, radius)
      if (aura) {
        grad.addColorStop(0, starRgba(rgb, 0.54))
        grad.addColorStop(0.24, starRgba(rgb, 0.28))
        grad.addColorStop(0.56, starRgba(rgb, 0.085))
        grad.addColorStop(1, starRgba(rgb, 0))
      } else {
        grad.addColorStop(0, 'rgba(255,254,246,1)')
        grad.addColorStop(0.15, 'rgba(255,250,228,1)')
        grad.addColorStop(0.31, starRgba(rgb, 1))
        grad.addColorStop(0.5, starRgba(rgb, 0.62))
        grad.addColorStop(0.72, starRgba(rgb, 0.15))
        grad.addColorStop(1, starRgba(rgb, 0))
      }
      g.fillStyle = grad
      g.beginPath()
      if (!aura && kind === 'knowledge') {
        // 知识卡用菱形星核，颜色仍跟随归属；记忆卡保持圆形星核。
        g.moveTo(center, center - radius)
        g.lineTo(center + radius * 0.86, center)
        g.lineTo(center, center + radius)
        g.lineTo(center - radius * 0.86, center)
        g.closePath()
      } else {
        g.arc(center, center, radius, 0, STAR_TAU)
      }
      g.fill()
      const sprite = { canvas: cv, size, base }
      STAR_SPRITES.set(key, sprite)
      return sprite
    }
    function drawSkyBase(ctx, w, h, time, calm) {
      const bg = ctx.createRadialGradient(w * 0.5, h * 0.46, 20, w * 0.5, h * 0.5, Math.max(w, h) * 0.72)
      bg.addColorStop(0, '#17253e')
      bg.addColorStop(0.56, '#0c1629')
      bg.addColorStop(1, '#060a15')
      ctx.fillStyle = bg
      ctx.fillRect(0, 0, w, h)
      for (const d of STAR_DUST) {
        const twinkle = calm ? 0.72 : 0.62 + 0.38 * Math.sin(time * 0.00075 * d.speed + d.phase)
        ctx.fillStyle = 'rgba(196,218,255,' + (d.a * twinkle).toFixed(3) + ')'
        ctx.fillRect(d.x * w, d.y * h, d.size, d.size)
      }
    }
    function starClip(text, max) {
      const s = String(text || '').replace(/\s+/g, ' ').trim()
      return s.length > max ? s.slice(0, max) + '…' : s
    }
    function starEdges(stars) {
      const n = stars.length
      if (n < 2) return []
      const used = new Array(n).fill(false)
      used[0] = true
      const edges = []
      for (let k = 1; k < n; k++) {
        let best = Infinity
        let a = -1
        let b = -1
        for (let i = 0; i < n; i++) if (used[i]) {
          for (let j = 0; j < n; j++) if (!used[j]) {
            const dx = stars[i].x - stars[j].x
            const dy = stars[i].y - stars[j].y
            const d = dx * dx + dy * dy
            if (d < best) { best = d; a = i; b = j }
          }
        }
        if (b >= 0) { used[b] = true; edges.push([a, b]) }
      }
      return edges
    }
    // 只挪“挤得太近”的点，成对沿连线方向各让一半；每次从原始哈希位置出发，结果稳定可重现。
    // 疏散范围很小（几百张卡里最多挪几个构图单位），不改变主题归属、权重、连线关系或计数。
    function spreadStarCores(points) {
      const gap = STAR_CORE_GAP
      for (let pass = 0; pass < 80; pass++) {
        let biggestPush = 0
        for (let i = 0; i < points.length; i++) {
          for (let j = i + 1; j < points.length; j++) {
            const a = points[i]
            const b = points[j]
            let dx = b.x - a.x
            let dy = b.y - a.y
            let dist = Math.hypot(dx, dy)
            if (dist >= gap) continue
            if (dist < 1e-6) {
              // 几乎完全重合是极罕见情形：用两张卡 id 的稳定哈希定一个退让方向，不依赖运行时刻。
              const angle = ((starRand(a.id + '|' + b.id + '|push') % 3600) / 10) * Math.PI / 180
              dx = Math.cos(angle)
              dy = Math.sin(angle)
              dist = 1
            }
            const push = (gap - dist) * 0.5
            const ux = dx / dist
            const uy = dy / dist
            a.x -= ux * push
            a.y -= uy * push
            b.x += ux * push
            b.y += uy * push
            if (push > biggestPush) biggestPush = push
          }
        }
        if (biggestPush < 0.0005) break
      }
      return points
    }
    function buildStarLayout(cards) {
      const W = STAR_MAP_W
      const H = STAR_MAP_H
      const byTopic = new Map()
      for (const card of cards || []) {
        const name = card.topic || '未分类'
        if (!byTopic.has(name)) byTopic.set(name, [])
        byTopic.get(name).push(card)
      }
      const clusters = [...byTopic.entries()].map(([name, items]) => {
        const ordered = [...items].sort((a, b) => starWeight(b.weight) - starWeight(a.weight) || (b.used || 0) - (a.used || 0) || String(a.title).localeCompare(String(b.title), 'zh'))
        // 大主题给足星域留白：半径随数量平缓增长，避免197张的前几大主题挤成实心光团。
        const cloudR = Math.max(26, 18.5 * Math.sqrt(ordered.length) + 8)
        const labelW = Math.max(48, (name.length * 15.5) + (String(ordered.length).length * 8) + 16)
      const knowledge = ordered.filter((c) => c.kind === 'knowledge').length
      const anchors = ordered.length - knowledge
      const bucketCounts = { companion: 0, work: 0, shared: 0 }
      for (const c of ordered) { const b = starBucket(c); if (b) bucketCounts[b] += 1 }
      const bucketTotal = bucketCounts.companion + bucketCounts.work + bucketCounts.shared
      const dominantTone = bucketTotal
        ? (bucketCounts.companion >= bucketCounts.work && bucketCounts.companion >= bucketCounts.shared
          ? 'companion' : (bucketCounts.work >= bucketCounts.shared ? 'work' : 'shared'))
        : (knowledge > ordered.length / 2 ? 'cool' : 'warm')
      return { name, items: ordered, count: ordered.length, cloudR, cool: knowledge > ordered.length / 2, warmCount: anchors, coolCount: knowledge, bucketCounts, dominantTone, keepR: Math.max(cloudR + 24, labelW / 2 + 10), seed: starRand(name), cx: W / 2, cy: H / 2 }
      }).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'))
      const n = Math.max(1, clusters.length)
      clusters.forEach((c, i) => {
        const angle = i * STAR_GOLDEN + 0.5
        const ratio = Math.sqrt((i + 0.45) / n)
        c.cx = W / 2 + Math.cos(angle) * ratio * (W / 2 - 170)
        c.cy = H / 2 + Math.sin(angle) * ratio * (H / 2 - 100)
      })
      for (let iter = 0; iter < 1400; iter++) {
        let moved = false
        for (let i = 0; i < clusters.length; i++) {
          for (let j = i + 1; j < clusters.length; j++) {
            const a = clusters[i]
            const b = clusters[j]
            let dx = b.cx - a.cx
            let dy = b.cy - a.cy
            let dist = Math.hypot(dx, dy)
            const minDist = a.keepR + b.keepR + 10
            if (dist >= minDist) continue
            if (dist < 0.01) { dx = Math.cos(i + j); dy = Math.sin(i + j); dist = 1 }
            const push = (minDist - dist) * 0.51
            const ux = dx / dist
            const uy = dy / dist
            a.cx -= ux * push
            a.cy -= uy * push
            b.cx += ux * push
            b.cy += uy * push
            moved = true
          }
        }
        for (const c of clusters) {
          c.cx = starClamp(c.cx, c.keepR + 14, W - c.keepR - 14)
          c.cy = starClamp(c.cy, c.cloudR + 48, H - c.cloudR - 32)
        }
        if (!moved) break
      }
      const stars = []
      for (const c of clusters) {
        const points = c.items.map((card) => {
          // 稳定哈希把每张卡撒进星域：半径按 sqrt 取均匀面密度，再轻微向内聚拢、加一点径向抖动，避免整齐的向日葵螺旋看起来像算盘珠。
          const unit = (starRand(card.id + 'r') % 100000) / 100000
          const jitter = 0.86 + ((starRand(card.id + 'rr') % 1000) / 1000) * 0.18
          const angle = ((starRand(card.id + 'a') % 100000) / 100000) * STAR_TAU
          const rad = c.cloudR * Math.pow(unit, 0.56) * jitter
          return { card, id: card.id, x: c.cx + Math.cos(angle) * rad, y: c.cy + Math.sin(angle) * rad, topic: c.name, phase: ((starRand(card.id + 'p') % 10000) / 10000) * STAR_TAU }
        })
        c.stars = spreadStarCores(points)
        for (const star of c.stars) stars.push(star)
        c.edges = starEdges(c.stars)
        c.flows = starFlowPlan(c)
      }
      return { W, H, clusters, stars, byId: new Map(stars.map((s) => [s.id, s])) }
    }
    // 悬停一颗星时，只点亮和它有直接连线的邻星，并且只描出从它出发的那几条线。
    // 不扩散到第二跳；只决定视觉上一起微微发亮，不改星位、连线、权重或数据。
    function starHoverHalo(cluster, focusId) {
      if (!cluster || !focusId) return null
      const focus = cluster.stars.find((s) => s.id === focusId)
      if (!focus) return null
      const near = new Map([[focus.id, 1]])
      const edges = []
      for (const [a, b] of cluster.edges || []) {
        const sa = cluster.stars[a]
        const sb = cluster.stars[b]
        if (!sa || !sb) continue
        if (sa.id === focus.id && sb.id !== focus.id) {
          near.set(sb.id, 0.82)
          edges.push({ a: sa, b: sb, strength: 0.82 })
        } else if (sb.id === focus.id && sa.id !== focus.id) {
          near.set(sa.id, 0.82)
          edges.push({ a: sa, b: sb, strength: 0.82 })
        }
      }
      return { id: focus.id, near, edges }
    }
    // 主题近景的一点点活气：只挑几段本来就画着的连线，让一粒柔光从起点星缓缓淌到邻星。
    // 不添加关系、不画满屏粒子；计划在布局时确定，之后每帧只是沿已有线段移动光点。
    const STAR_FLOW_SPRITES = new Map()
    function starFlowSprite(rgb) {
      const key = rgb.join(',')
      if (STAR_FLOW_SPRITES.has(key)) return STAR_FLOW_SPRITES.get(key)
      const radius = 12
      const size = radius * 2
      const quality = 2
      const cv = document.createElement('canvas')
      cv.width = size * quality
      cv.height = size * quality
      const g = cv.getContext('2d')
      g.scale(quality, quality)
      const center = radius
      const grad = g.createRadialGradient(center, center, 0, center, center, radius)
      grad.addColorStop(0, 'rgba(255,252,238,.98)')
      grad.addColorStop(0.16, starRgba(rgb, 0.92))
      grad.addColorStop(0.4, starRgba(rgb, 0.34))
      grad.addColorStop(0.72, starRgba(rgb, 0.075))
      grad.addColorStop(1, starRgba(rgb, 0))
      g.fillStyle = grad
      g.beginPath()
      g.arc(center, center, radius, 0, STAR_TAU)
      g.fill()
      const sprite = { canvas: cv, size }
      STAR_FLOW_SPRITES.set(key, sprite)
      return sprite
    }
    function starFlowPlan(cluster) {
      if (!cluster || !Array.isArray(cluster.stars) || !Array.isArray(cluster.edges) || cluster.stars.length < 2) return []
      const limit = Math.min(6, Math.max(1, Math.round(Math.log2(cluster.stars.length + 1))))
      const cloud = Math.max(1, Number(cluster.cloudR) || 1)
      const candidates = []
      cluster.edges.forEach(([a, b]) => {
        const sa = cluster.stars[a]
        const sb = cluster.stars[b]
        if (!sa || !sb) return
        const roll = (starRand(sa.id + '→' + sb.id + '·flow') % 10000) / 10000
        const lift = (sa.card.used > 0 ? 1.4 : 0) + (sb.card.used > 0 ? 1.4 : 0) + (starWeight(sa.card.weight) + starWeight(sb.card.weight)) * 0.24
        const span = Math.min(1.1, Math.hypot(sa.x - sb.x, sa.y - sb.y) / cloud) * 0.85
        candidates.push({ a, b, roll, score: lift + span + roll * 0.65 })
      })
      candidates.sort((x, y) => y.score - x.score || x.a - y.a || x.b - y.b)
      const picked = []
      const touch = new Map()
      for (const edge of candidates) {
        if (picked.length >= limit) break
        if ((touch.get(edge.a) || 0) >= 2 || (touch.get(edge.b) || 0) >= 2) continue
        touch.set(edge.a, (touch.get(edge.a) || 0) + 1)
        touch.set(edge.b, (touch.get(edge.b) || 0) + 1)
        picked.push({ a: edge.a, b: edge.b, phase: edge.roll, period: 3300 + Math.round(edge.roll * 1500), duty: 0.56, rgb: starToneRgb(cluster.stars[edge.a].card) })
      }
      return picked.sort((x, y) => x.a - y.a || x.b - y.b)
    }
    function starFlowAt(flow, ms) {
      if (!flow || !(flow.period > 0) || !(flow.duty > 0) || !Number.isFinite(ms)) return null
      const cycle = (((ms / flow.period) + flow.phase) % 1 + 1) % 1
      if (cycle >= flow.duty) return null
      const u = cycle / flow.duty
      const t = u * u * (3 - 2 * u)
      const alpha = Math.pow(Math.sin(Math.PI * u), 0.8)
      return alpha > 0.001 ? { t, alpha } : null
    }
    function StarMap({ version, view, onOpen }) {
      const mi = useModeStore()
      const am = mi.mode === 'work' ? 'work' : 'companion'
      const res = useResource('/library/map?view=' + encodeURIComponent(view || 'companion') + '&mode=' + am + (mi.sessionId ? '&sessionId=' + encodeURIComponent(mi.sessionId) : ''), version)
      const data = res.data
      const layout = useMemo(() => data ? buildStarLayout(data.cards) : null, [data])
      const [query, setQuery] = useState('')
      const [hoveredId, setHoveredId] = useState(null)
      const [focusedTopic, setFocusedTopic] = useState(null)
      const [zoomReadout, setZoomReadout] = useState(100)
      const wrapRef = useRef(null)
      const canvasRef = useRef(null)
      const viewRef = useRef({ zoom: 1, panX: 0, panY: 0 })
      const hoverRef = useRef(null)
      const dragRef = useRef(null)
      const hitsRef = useRef([])
      const labelsRef = useRef([])
      const haloRef = useRef(null)
      const hoverThemeRef = useRef(null)
      const focusedRef = useRef(null)
      const focusMixRef = useRef(0)
      const lastFocusRef = useRef(null)
      const cameraRef = useRef(null)
      const viewportRef = useRef({ w: 0, h: 0, fit: 0 })
      const openRef = useRef(onOpen)
      openRef.current = onOpen
      const matched = useMemo(() => {
        const needle = query.trim().toLowerCase()
        if (!needle || !data) return null
        return new Set(data.cards.filter((c) => [c.title, c.excerpt, c.topic, c.tone, ...(c.clues || [])].join('\n').toLowerCase().includes(needle)).map((c) => c.id))
      }, [data, query])
      const matchedRef = useRef(null)
      matchedRef.current = matched
      useEffect(() => {
        setHoveredId(null); setFocusedTopic(null)
        hoverRef.current = null; hoverThemeRef.current = null; haloRef.current = null; dragRef.current = null
        focusedRef.current = null; focusMixRef.current = 0; lastFocusRef.current = null; cameraRef.current = null
        viewRef.current = { zoom: 1, panX: 0, panY: 0 }; setZoomReadout(100)
      }, [layout])

      useEffect(() => {
        if (!layout || !canvasRef.current || !wrapRef.current) return undefined
        const canvas = canvasRef.current
        const wrap = wrapRef.current
        const ctx = canvas.getContext('2d')
        const calm = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
        let dpr = 1
        let cssW = 0
        let cssH = 0
        const resize = () => {
          const rect = wrap.getBoundingClientRect()
          cssW = Math.max(260, Math.floor(rect.width))
          cssH = Math.max(320, Math.floor(rect.height))
          viewportRef.current = { w: cssW, h: cssH, fit: Math.min((cssW - 24) / layout.W, (cssH - 14) / layout.H) }
          dpr = Math.min(2, window.devicePixelRatio || 1)
          canvas.width = Math.round(cssW * dpr)
          canvas.height = Math.round(cssH * dpr)
        }
        resize()
        let ro = null
        if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(resize); ro.observe(wrap) }
        else window.addEventListener('resize', resize)
        let raf = 0
        let lastFocusAt = 0
        const draw = (ms) => {
          if (!canvas.isConnected) return
          if (canvas.getClientRects().length === 0) { raf = requestAnimationFrame(draw); return }
          // 镜头：点主题名后缓入缓出推到那团星，任何手动缩放/拖动/复位都会接管或收回镜头。
          const camera = cameraRef.current
          if (camera) {
            const raw = camera.duration > 0 ? starClamp((ms - camera.start) / camera.duration, 0, 1) : 1
            const eased = raw < 0.5 ? 4 * raw * raw * raw : 1 - Math.pow(-2 * raw + 2, 3) / 2
            viewRef.current.zoom = camera.from.zoom + (camera.to.zoom - camera.from.zoom) * eased
            viewRef.current.panX = camera.from.panX + (camera.to.panX - camera.from.panX) * eased
            viewRef.current.panY = camera.from.panY + (camera.to.panY - camera.from.panY) * eased
            setZoomReadout(Math.round(viewRef.current.zoom * 100))
            if (raw >= 1) cameraRef.current = null
          }
          const focusGoal = focusedRef.current ? 1 : 0
          if (calm) focusMixRef.current = focusGoal
          else {
            const dt = lastFocusAt ? Math.min(48, Math.max(0, ms - lastFocusAt)) : 16
            focusMixRef.current += (focusGoal - focusMixRef.current) * (1 - Math.exp(-dt / 175))
          }
          lastFocusAt = ms
          const focusMix = focusMixRef.current
          const focusName = focusedRef.current
          const focusOf = (c) => !focusName ? 1 : (c.name === focusName ? 1 : 1 - 0.68 * focusMix)
          const zoom = viewRef.current.zoom
          const panX = viewRef.current.panX
          const panY = viewRef.current.panY
          const fit = Math.min((cssW - 24) / layout.W, (cssH - 14) / layout.H)
          const scale = fit * zoom
          const originX = cssW / 2 + panX
          const originY = cssH / 2 + panY
          const sx = (x) => originX + (x - layout.W / 2) * scale
          const sy = (y) => originY + (y - layout.H / 2) * scale
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
          drawSkyBase(ctx, cssW, cssH, calm ? 0 : ms, calm)
          // 雾在星和连线后面：按每团真实的冷暖占比铺两层宽软椭圆，聚焦时目标雾色略醒、其余随星域一起退后。
          for (const c of layout.clusters) {
            const x = sx(c.cx)
            const y = sy(c.cy)
            const cloudLight = focusOf(c) * (1 + 0.11 * focusMix)
            drawStarMist(ctx, c, x, y, Math.max(12, c.cloudR * scale), cloudLight, calm ? 0 : ms, calm)
          }
          const active = matchedRef.current
          // 总览也有呼吸：微尘只在背景里漂；搜索时让位给被照亮的星，进入主题近景时随 focusMix 退到很轻。
          drawStarDrift(ctx, cssW, cssH, calm ? 0 : ms, calm, active ? 0.24 : 1 - 0.66 * focusMix)
          const hot = hoverRef.current ? layout.byId.get(hoverRef.current) : null
          const hotCluster = hot ? layout.clusters.find((c) => c.name === hot.topic) : null
          let halo = haloRef.current
          let haloMix = 0
          if (hot && hotCluster && !active) {
            if (!halo || halo.id !== hot.id) {
              halo = { id: hot.id, since: ms, graph: starHoverHalo(hotCluster, hot.id) }
              haloRef.current = halo
            }
            const age = starClamp((ms - halo.since) / 240, 0, 1)
            haloMix = calm ? 1 : age * age * (3 - 2 * age)
          } else {
            halo = null
            haloRef.current = null
          }
          ctx.lineWidth = Math.max(0.45, 0.62 * zoom)
          for (const c of layout.clusters) {
            if (!c.edges.length) continue
            const topicLit = !active || c.stars.some((s) => active.has(s.id))
            const lineLight = focusOf(c) * (c.name === focusName ? 1 + 0.38 * focusMix : 1)
            ctx.strokeStyle = 'rgba(182,204,236,' + ((topicLit ? Math.max(0.052, 0.178 - Math.log2(c.count + 1) * 0.012) : 0.02) * lineLight).toFixed(4) + ')'
            ctx.beginPath()
            for (const edge of c.edges) {
              const a = c.stars[edge[0]]
              const b = c.stars[edge[1]]
              ctx.moveTo(sx(a.x), sy(a.y))
              ctx.lineTo(sx(b.x), sy(b.y))
            }
            ctx.stroke()
          }
          // 只有指针落在这一小片同主题邻星上：细线沿着已有近邻关系缓缓浮现，别的星域保持原来的安静。
          if (halo && halo.graph && haloMix > 0 && halo.graph.edges.length) {
            const glow = starToneRgb(hot.card).join(',')
            const haloLight = focusOf(hotCluster)
            ctx.save()
            ctx.lineCap = 'round'
            for (const pass of [{ w: 5.0 * Math.sqrt(zoom), a: 0.12 }, { w: 1.35 * Math.sqrt(zoom), a: 0.55 }]) {
              ctx.lineWidth = pass.w
              for (const edge of halo.graph.edges) {
                ctx.strokeStyle = 'rgba(' + glow + ',' + (pass.a * edge.strength * haloMix * haloLight).toFixed(4) + ')'
                ctx.beginPath()
                ctx.moveTo(sx(edge.a.x), sy(edge.a.y))
                ctx.lineTo(sx(edge.b.x), sy(edge.b.y))
                ctx.stroke()
              }
            }
            ctx.restore()
          }
          // 主题近景：仅让目标星域里选好的几段既有连线缓缓淌过一粒柔光。
          // 光点从真实起点星的色温出发，淡入、滑行、淡出；退出近景时随 focusMix 一起收掉，搜索和减弱动效时不启动。
          if (focusName) lastFocusRef.current = focusName
          const flowName = !calm && !active && focusMix > 0.015 ? (focusName || lastFocusRef.current) : null
          if (!flowName && focusMix <= 0.015) lastFocusRef.current = null
          if (flowName) {
            const flowCluster = layout.clusters.find((c) => c.name === flowName)
            if (flowCluster && flowCluster.flows && flowCluster.flows.length) {
              ctx.save()
              ctx.globalCompositeOperation = 'lighter'
              ctx.lineCap = 'round'
              for (const flow of flowCluster.flows) {
                const spot = starFlowAt(flow, ms)
                if (!spot) continue
                const a = flowCluster.stars[flow.a]
                const b = flowCluster.stars[flow.b]
                if (!a || !b) continue
                const ax = sx(a.x)
                const ay = sy(a.y)
                const bx = sx(b.x)
                const by = sy(b.y)
                const x = ax + (bx - ax) * spot.t
                const y = ay + (by - ay) * spot.t
                const tailT = Math.max(0, spot.t - 0.065)
                const tx = ax + (bx - ax) * tailT
                const ty = ay + (by - ay) * tailT
                const fade = spot.alpha * focusMix
                const tail = ctx.createLinearGradient(tx, ty, x, y)
                tail.addColorStop(0, starRgba(flow.rgb, 0))
                tail.addColorStop(0.72, starRgba(flow.rgb, Number((0.2 * fade).toFixed(4))))
                tail.addColorStop(1, starRgba(flow.rgb, Number((0.5 * fade).toFixed(4))))
                ctx.strokeStyle = tail
                ctx.lineWidth = Math.max(0.9, 1.15 * Math.sqrt(zoom))
                ctx.beginPath()
                ctx.moveTo(tx, ty)
                ctx.lineTo(x, y)
                ctx.stroke()
                const glint = starFlowSprite(flow.rgb)
                const gs = glint.size * Math.max(0.8, Math.sqrt(zoom)) * (0.86 + 0.18 * spot.alpha)
                ctx.globalAlpha = starClamp(0.88 * fade * (0.72 + 0.28 * spot.alpha), 0, 1)
                ctx.drawImage(glint.canvas, x - gs / 2, y - gs / 2, gs, gs)
              }
              ctx.restore()
              ctx.globalAlpha = 1
            }
          }
          hitsRef.current = []
          for (const c of layout.clusters) {
            const starLight = focusOf(c)
            for (const s of c.stars) {
              const x = sx(s.x)
              const y = sy(s.y)
              const w = starWeight(s.card.weight)
              const base = [1.05, 1.3, 1.6, 2.0, 2.55][w - 1]
              const r = (s.card.used > 0 ? base * 1.08 : base) * Math.max(0.62, Math.sqrt(zoom))
              hitsRef.current.push({ id: s.id, x, y, r: Math.max(11, r * 2.25) })
              if (x < -20 || x > cssW + 20 || y < -20 || y > cssH + 20) continue
              const isMatch = active ? active.has(s.id) : true
              const isHot = hoverRef.current === s.id
              const neighbor = halo && halo.graph ? halo.graph.near.get(s.id) || 0 : 0
              const haloLift = Math.max(0, neighbor - (isHot ? 1 : 0)) * haloMix
              if (s.card.used > 0) {
                const aura = starSprite(s.card, w, true)
                const breath = calm ? 0.68 : 0.65 + 0.16 * Math.sin(ms * 0.0017 + s.phase)
                ctx.globalAlpha = starClamp(breath * starLight * (isMatch ? 1 : 0.10) * (isHot ? 1 + 0.08 * haloMix : 1 + 0.30 * haloLift), 0, 1)
                const as = aura.size * Math.max(0.82, Math.sqrt(zoom))
                ctx.drawImage(aura.canvas, x - as / 2, y - as / 2, as, as)
              }
              if (haloLift > 0) {
                // 邻星不是生硬地换成更亮的颜色，而是先慢慢泛起一圈同色的柔光；原本用过、带光的星会更亮一点。
                const haloAura = starSprite(s.card, w, true)
                ctx.globalAlpha = starClamp(0.58 * haloLift * starLight, 0, 1)
                const hs = haloAura.size * Math.max(0.82, Math.sqrt(zoom)) * (0.94 + 0.14 * haloLift)
                ctx.drawImage(haloAura.canvas, x - hs / 2, y - hs / 2, hs, hs)
              }
              const sprite = starSprite(s.card, w, false)
              const tw = calm ? 0.94 : 0.88 + 0.12 * Math.sin(ms * 0.0011 * (0.78 + w * 0.08) + s.phase)
              ctx.globalAlpha = starClamp((isMatch ? (active ? 1.22 : 1) : 0.10) * starCoreAlpha(w) * tw * starLight * (isHot ? 1 + 0.28 * haloMix : 1 + 0.42 * haloLift), 0, 1)
              // sprite.size 是带柔光外圈的显示直径；直接按这个尺寸画，不能把它再压成 1.5px，否则星核会几乎看不见。
              const ss = (sprite.size + (isHot ? 2.8 * haloMix : 0) + 2.6 * haloLift) * Math.max(0.75, Math.sqrt(zoom))
              ctx.drawImage(sprite.canvas, x - ss / 2, y - ss / 2, ss, ss)
            }
          }
          ctx.globalAlpha = 1
          const labelBoxes = []
          labelsRef.current = []
          for (const c of layout.clusters) {
            const x = sx(c.cx)
            const y = sy(c.cy)
            // 字号随画布实际缩放走；小屏先缩字，再对仍然相撞的标签按星数优先级避让，绝不把两颗星域的名字压成一团。
            const labelK = Math.max(0.72, Math.min(1.12, scale / 0.662))
            const fontPx = (c.count >= 60 ? 15 : 13.5) * labelK
            const countPx = 11.5 * labelK
            const countTxt = String(c.count) + ' 张'
            const anyMatch = active ? c.stars.some((s) => active.has(s.id)) : true
            const hotHere = !!(hot && hot.topic === c.name)
            const labelHover = !active && hoverThemeRef.current === c.name
            const labelLight = focusName ? (c.name === focusName ? 1 - focusMix : 1 - 0.78 * focusMix) : 1
            // 全景先只报大局；一排小主题的名字留到放大、搜索点亮或指针落到它的星上时再出现。
            const showLabel = c.count >= 3 || zoom >= 1.1 || (!!active && anyMatch) || hotHere || labelHover
            if (!showLabel) continue
            ctx.font = '600 ' + fontPx.toFixed(1) + 'px ' + STAR_FONT
            const nameW = ctx.measureText(c.name).width
            ctx.font = '500 ' + countPx.toFixed(1) + 'px ' + STAR_FONT
            const countW = ctx.measureText(countTxt).width
            const total = nameW + 7 + countW
            const topY = y - c.cloudR * scale - 15
            const startX = x - total / 2
            const bright = active ? (anyMatch || hotHere ? 1 : 0.28) : 1
            const box = { x: startX - 4, y: topY - fontPx - 2, w: total + 8, h: fontPx + 6 }
            if (labelBoxes.some((b) => box.x < b.x + b.w && box.x + box.w > b.x && box.y < b.y + b.h && box.y + box.h > b.y)) continue
            labelBoxes.push(box)
            if (labelLight > 0.12) labelsRef.current.push({ name: c.name, x: box.x - 4, y: box.y - 3, w: box.w + 8, h: box.h + 6 })
            ctx.shadowColor = 'rgba(3,7,16,.95)'
            ctx.shadowBlur = 7
            ctx.textBaseline = 'alphabetic'
            ctx.textAlign = 'left'
            ctx.font = '600 ' + fontPx.toFixed(1) + 'px ' + STAR_FONT
            ctx.fillStyle = 'rgba(255,238,203,' + (0.92 * bright * labelLight * (labelHover ? 1.08 : 1)) + ')'
            ctx.fillText(c.name, startX, topY)
            ctx.font = '500 ' + countPx.toFixed(1) + 'px ' + STAR_FONT
            ctx.fillStyle = 'rgba(224,188,122,' + (0.86 * bright * labelLight * (labelHover ? 1.08 : 1)) + ')'
            ctx.fillText(countTxt, startX + nameW + 7, topY)
            ctx.shadowBlur = 0
          }
          if (hot && !dragRef.current) {
            const hx = sx(hot.x)
            const hy = sy(hot.y)
            const w = starWeight(hot.card.weight)
            const base = [1.05, 1.3, 1.6, 2.0, 2.55][w - 1]
            const ring = Math.max(7, base * Math.max(0.8, Math.sqrt(zoom)) * 2.6)
            ctx.strokeStyle = starRgba(starToneRgb(hot.card), 0.92)
            ctx.lineWidth = 1.3
            ctx.beginPath()
            ctx.arc(hx, hy, ring, 0, STAR_TAU)
            ctx.stroke()
            const card = hot.card
            const lines = [
              { text: starClip(card.title, 24), font: '600 14px ' + STAR_FONT, color: '#fff2d8' },
              { text: starClip(card.topic, 12) + ' · ' + (card.kind === 'knowledge' ? '知识卡' : '记忆卡') + (starBucketLabel(card.modeBucket) ? ' · ' + starBucketLabel(card.modeBucket) : '') + ' · w' + starWeight(card.weight) + (card.used > 0 ? ' · 用过 ' + card.used + ' 次' : ''), font: '500 11.5px system-ui, sans-serif', color: 'rgba(208,222,242,.94)' },
              { text: card.excerpt ? starClip(card.excerpt, 34) : '点一下，翻开这张卡。', font: '400 11px system-ui, sans-serif', color: 'rgba(188,201,222,.78)' },
            ]
            let tw = 0
            for (const ln of lines) { ctx.font = ln.font; tw = Math.max(tw, ctx.measureText(ln.text).width) }
            const bw = Math.ceil(tw) + 26
            const bh = 80
            let bx = hx + 17
            if (bx + bw > cssW - 8) bx = hx - bw - 17
            bx = starClamp(bx, 8, cssW - bw - 8)
            const by = starClamp(hy - bh / 2, 8, cssH - bh - 8)
            ctx.fillStyle = 'rgba(9,17,31,.96)'
            ctx.strokeStyle = starRgba(starToneRgb(hot.card), 0.55)
            ctx.lineWidth = 1
            ctx.beginPath()
            ctx.roundRect(bx, by, bw, bh, 10)
            ctx.fill()
            ctx.stroke()
            ctx.textAlign = 'left'
            ctx.textBaseline = 'middle'
            lines.forEach((ln, i) => {
              ctx.font = ln.font
              ctx.fillStyle = ln.color
              ctx.fillText(ln.text, bx + 13, by + 18 + i * 22)
            })
          }
          raf = requestAnimationFrame(draw)
        }
        raf = requestAnimationFrame(draw)
        return () => {
          cancelAnimationFrame(raf)
          if (ro) ro.disconnect()
          else window.removeEventListener('resize', resize)
        }
      }, [layout])

      const pointer = (e) => { const r = canvasRef.current.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top } }
      const hitAt = (x, y) => {
        let best = null
        let dist = Infinity
        for (const h of hitsRef.current) {
          const d = Math.hypot(h.x - x, h.y - y)
          if (d <= h.r && d < dist) { best = h; dist = d }
        }
        return best
      }
      const labelAt = (x, y) => labelsRef.current.find((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) || null
      const onMove = (e) => {
        const p = pointer(e)
        if (dragRef.current) {
          const dx = p.x - dragRef.current.x
          const dy = p.y - dragRef.current.y
          if (Math.abs(dx) + Math.abs(dy) > 4) {
            if (!dragRef.current.moved) leaveFocus()
            dragRef.current.moved = true
          }
          viewRef.current.panX = starClamp(dragRef.current.panX + dx, -STAR_PAN_X_MAX, STAR_PAN_X_MAX)
          viewRef.current.panY = starClamp(dragRef.current.panY + dy, -STAR_PAN_Y_MAX, STAR_PAN_Y_MAX)
          return
        }
        const label = labelAt(p.x, p.y)
        if (label) {
          hoverThemeRef.current = label.name
          if (hoverRef.current) { hoverRef.current = null; setHoveredId(null) }
          e.currentTarget.style.cursor = 'pointer'
          return
        }
        hoverThemeRef.current = null
        const h = hitAt(p.x, p.y)
        const id = h ? h.id : null
        if (id !== hoverRef.current) { hoverRef.current = id; setHoveredId(id) }
        e.currentTarget.style.cursor = id ? 'pointer' : 'grab'
      }
      const onDown = (e) => {
        if (e.button !== 0) return
        const p = pointer(e)
        cameraRef.current = null
        dragRef.current = { x: p.x, y: p.y, panX: viewRef.current.panX, panY: viewRef.current.panY, moved: false }
        hoverRef.current = null
        hoverThemeRef.current = null
        setHoveredId(null)
        e.currentTarget.style.cursor = 'grabbing'
        try { e.currentTarget.setPointerCapture(e.pointerId) } catch (_) {}
      }
      const onUp = (e) => {
        const drag = dragRef.current
        dragRef.current = null
        try { e.currentTarget.releasePointerCapture(e.pointerId) } catch (_) {}
        const p = pointer(e)
        if (drag && !drag.moved) {
          const theme = labelAt(p.x, p.y)
          if (theme) { focusTheme(theme.name); return }
        }
        const h = hitAt(p.x, p.y)
        const themeLeft = labelAt(p.x, p.y)
        hoverThemeRef.current = themeLeft && !h ? themeLeft.name : null
        hoverRef.current = h && !themeLeft ? h.id : null
        setHoveredId(h && !themeLeft ? h.id : null)
        e.currentTarget.style.cursor = (h || themeLeft) ? 'pointer' : 'grab'
        if (drag && !drag.moved) {
          if (h) { const card = layout && layout.byId.get(h.id); if (card) { try { openRef.current && openRef.current(card.card.id) } catch (_) {} } }
          else if (!themeLeft && focusedRef.current) resetView()
        }
      }
      const reducedMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
      const leaveFocus = () => {
        cameraRef.current = null
        focusedRef.current = null
        hoverThemeRef.current = null
        setFocusedTopic(null)
      }
      const focusTheme = (name) => {
        const cluster = layout && layout.clusters.find((c) => c.name === name)
        const vp = viewportRef.current
        const to = cluster && starFocusView(cluster, vp.w, vp.h, vp.fit)
        if (!to) return
        const from = { ...viewRef.current }
        cameraRef.current = { from, to, start: performance.now(), duration: reducedMotion() ? 0 : 840 }
        focusedRef.current = name
        setFocusedTopic(name)
        setQuery('')
        hoverRef.current = null; hoverThemeRef.current = null; haloRef.current = null
        setHoveredId(null)
        if (canvasRef.current) canvasRef.current.style.cursor = 'grab'
      }
      const commitZoom = (next) => { viewRef.current.zoom = next; setZoomReadout(Math.round(next * 100)) }
      const zoomBy = (delta) => { leaveFocus(); commitZoom(starClamp(viewRef.current.zoom + delta, STAR_ZOOM_MIN, STAR_ZOOM_MAX)) }
      const resetView = () => {
        const from = { ...viewRef.current }
        leaveFocus()
        if (Math.abs(from.zoom - 1) < 0.0001 && Math.abs(from.panX) < 0.01 && Math.abs(from.panY) < 0.01) {
          viewRef.current = { zoom: 1, panX: 0, panY: 0 }
          setZoomReadout(100)
          return
        }
        cameraRef.current = { from, to: { zoom: 1, panX: 0, panY: 0 }, start: performance.now(), duration: reducedMotion() ? 0 : 620 }
      }

      // 仅当指针在星图画布区域内才消费滚轮：缩放星图并阻止页面跟着滚；移出后不拦截，滚轮照常上下滚页面。
      useEffect(() => {
        const wrap = wrapRef.current
        if (!wrap || !layout) return undefined
        const onWheel = (e) => {
          const rect = wrap.getBoundingClientRect()
          const next = starWheelView(viewRef.current, rect.width, rect.height, e.clientX - rect.left, e.clientY - rect.top, e.deltaY, e.deltaMode)
          if (!next) return
          e.preventDefault()
          e.stopPropagation()
          cameraRef.current = null
          hoverThemeRef.current = null
          if (focusedRef.current) { focusedRef.current = null; setFocusedTopic(null) }
          if (!next.changed) return
          viewRef.current = { zoom: next.zoom, panX: next.panX, panY: next.panY }
          setZoomReadout(Math.round(next.zoom * 100))
        }
        wrap.addEventListener('wheel', onWheel, { passive: false })
        return () => wrap.removeEventListener('wheel', onWheel)
      }, [layout])

      if (!data) {
        return h('div', { className: 'ymc-visual' },
          res.error ? h(ErrorBox, { message: res.error, onRetry: res.reload }) : h(Loading, { text: '正在把长期卡铺成星空…' }))
      }
      if (!data.cards.length) return h('div', { className: 'ymc-visual' }, h(Empty, { mark: '星', title: '这片夜空还没有星', text: '等第一张长期卡入馆，星点就会亮起来。' }))
      const matchedCount = matched ? matched.size : 0
      const hoverCard = hoveredId && layout.byId.get(hoveredId) ? layout.byId.get(hoveredId).card : null
      const focusedCluster = focusedTopic && layout ? layout.clusters.find((c) => c.name === focusedTopic) : null
      return h('div', { className: 'ymc-visual ymc-sky-wrap', 'data-testid': 'memory-star-map' },
        h('div', { className: 'ymc-visual-bar' },
            h('div', { className: 'ymc-visual-intro' },
              h('span', { className: 'ymc-visual-kicker' }, '主题星域 · 只读'),
              h('p', null, '每颗星是一张长期卡；颜色是归属（暖金=陪伴、冷蓝=工作、淡紫=共享），圆点=记忆卡、菱形=知识卡。越亮越大，是它被记得越重；带光晕的，是真的被用过。')),
          h('div', { className: 'ymc-visual-search' },
            h('label', { className: 'ymc-search ymc-sky-search' }, h('span', { 'aria-hidden': true }, '⌕'),
              h('input', { type: 'search', value: query, placeholder: '只照亮相关的星，比如：星空', 'aria-label': '在星图里找卡', onChange: (e) => { if (focusedRef.current) resetView(); hoverThemeRef.current = null; setQuery(e.target.value); setHoveredId(null); hoverRef.current = null; haloRef.current = null } })),
            query.trim() ? h('small', { className: 'ymc-visual-count', role: 'status' }, matchedCount ? '找到 ' + matchedCount + ' 颗星' : '没有星点对上这句话') : h('small', { className: 'ymc-visual-count' }, '共 ' + data.cards.length + ' 颗星 · ' + data.counts.topics + ' 个主题'))),
        h('div', { className: 'ymc-sky', ref: wrapRef },
          h('canvas', {
            ref: canvasRef, className: 'ymc-sky-canvas', tabIndex: 0, role: 'img',
            'aria-label': '记忆主题星图：' + data.cards.length + ' 张长期卡分布在 ' + data.counts.topics + ' 个主题星域里。颜色按归属：暖金是陪伴卡，冷蓝是工作卡，淡紫是共享卡；圆点是记忆卡，菱形是知识卡；越亮越大权重越高，带光晕的卡真实被用过。点主题名可靠近那团星，点空白或按 Esc 回全景。指针在星图上时滚轮可缩放，移出后滚轮照常滚动页面。',
            onPointerMove: onMove, onPointerDown: onDown, onPointerUp: onUp, onPointerCancel: () => { dragRef.current = null }, onPointerLeave: () => { if (!dragRef.current) { hoverRef.current = null; hoverThemeRef.current = null; setHoveredId(null) } },
            onKeyDown: (e) => { if (e.key === 'Escape' && (focusedRef.current || cameraRef.current)) { e.preventDefault(); e.stopPropagation(); resetView() } },
          }),
          focusedCluster ? h('div', { className: 'ymc-sky-focus', role: 'status', 'aria-live': 'polite' },
            h('i', { 'aria-hidden': true, className: focusedCluster.dominantTone || (focusedCluster.cool ? 'cool' : 'warm') }),
            h('span', null, '正在看 · ' + focusedCluster.name),
            h('small', null, focusedCluster.count + ' 张')) : null,
          h('div', { className: 'ymc-sky-legend', 'aria-hidden': true },
            h('span', null, h('i', { className: 'ymc-legend-dot companion' }), '陪伴卡'),
            h('span', null, h('i', { className: 'ymc-legend-dot work' }), '工作卡'),
            h('span', null, h('i', { className: 'ymc-legend-dot shared' }), '共享卡'),
            h('span', null, '● 记忆卡'),
            h('span', null, '◆ 知识卡'),
            h('span', null, '大小 / 明暗 = 权重'),
            h('span', null, '光晕 = 真被用过')),
          h('div', { className: 'ymc-sky-zoom', role: 'group', 'aria-label': '星图缩放与复位' },
            h('span', { className: 'ymc-sky-zoom-read', title: '当前缩放', 'aria-label': '当前缩放 ' + zoomReadout + '%' }, zoomReadout + '%'),
            h('button', { type: 'button', title: '缩小', 'aria-label': '缩小星图', onClick: () => zoomBy(-0.2) }, '−'),
            h('button', { type: 'button', title: '放大', 'aria-label': '放大星图', onClick: () => zoomBy(0.2) }, '＋'),
            h('button', { type: 'button', title: '回到全图', 'aria-label': '复位星图', onClick: resetView }, '复位')),
        h('div', { className: 'ymc-sky-hint' }, h('span', { role: 'status' }, hoverCard ? '正悬停：' + hoverCard.title : focusedCluster ? '正在看「' + focusedCluster.name + '」 · 点空白或按 Esc 回到全图 · 拖动或滚轮可自由查看' : '悬停看是哪一张 · 点星翻开 · 点主题名靠近那团星 · 拖动平移 · 滚轮缩放 · 小星域名可放大或悬停查看'))
        ))
    }

    const MAINT_LABELS = { edit: '编辑修订', archive: '归档', retire: '退役', restore: '恢复在役', rollback: '回退', 'schema-upgrade': '结构升级' }
    const CARD_STATUS = { active: '在役', archived: '已归档', retired: '已退役' }
    function uiRequestId() {
      return (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10))
    }
    function toneOptions() { return ['', '笑', '认真', '生气', '无奈', '撒娇'] }

    function CardStyleEditor({ card, notify, bump, onReload }) {
      const bucket = card.modeBucket || 'shared'
      const allowed = bucket === 'shared' ? ['companion', 'work'] : bucket === 'companion' ? ['companion'] : ['work']
      const [pickedSide, setPickedSide] = useState(allowed[0] || 'companion')
      const side = allowed.includes(pickedSide) ? pickedSide : allowed[0]
      const [editing, setEditing] = useState(false)
      const [draftTitle, setDraftTitle] = useState('')
      const [draftBody, setDraftBody] = useState('')
      const [reason, setReason] = useState('')
      const [busy, setBusy] = useState('')
      const [err, setErr] = useState('')
      const variants = card.variants || {}
      const v = variants[side] || {}
      const latest = v.latest || null
      const effective = v.effective || null
      const staleOld = v.staleVersion || null
      const state = v.status || 'original'
      const stateLabel = state === 'applied' ? '已生效'
        : state === 'stale' ? '已失效（原文变化，原文兜底）'
          : state === 'revoked' ? '已撤回（原文兜底）'
            : state === 'fallback' ? '文风账异常（原文兜底）'
              : latest && latest.status === 'draft' ? '待核对（未生效，原文兜底）' : '无文风稿（原文兜底）'
      const versionNo = effective ? effective.styleVersion : (v.styleVersion || (latest && latest.styleVersion) || 0)
      const note = v.note || v.staleReason || ''
      useEffect(() => { setEditing(false); setErr(''); setReason('') }, [side, card.id])
      function begin() {
        setDraftTitle((latest && latest.title) || (effective && effective.title) || (staleOld && staleOld.title) || card.title || '')
        setDraftBody((latest && latest.body) || (effective && effective.body) || (staleOld && staleOld.body) || card.body || '')
        setReason('')
        setErr('')
        setEditing(true)
      }
      async function stage(e) {
        if (e && e.preventDefault) e.preventDefault()
        if (busy) return
        setBusy('stage'); setErr('')
        try {
          const r = await api('/mode/style/stage', { cardId: card.id, mode: side, title: draftTitle, body: draftBody, editor: '用户', reason: reason.trim() })
          notify(r.message || '已登记待核对稿。')
          setEditing(false); setReason(''); bump(); onReload()
        } catch (e2) { setErr(String(e2 && e2.message ? e2.message : e2)) }
        finally { setBusy('') }
      }
      async function setStatus(status, e) {
        if (e && e.preventDefault) e.preventDefault()
        if (busy) return
        setBusy(status); setErr('')
        try {
          const r = await api('/mode/style/set', { cardId: card.id, mode: side, status, expectStyleVersion: latest ? latest.styleVersion : undefined, editor: '用户', reason: reason.trim() || (status === 'applied' ? '批准待核对稿生效' : '从界面撤回') })
          notify(r.message || '已更新文风状态。')
          setReason(''); bump(); onReload()
        } catch (e2) { setErr(String(e2 && e2.message ? e2.message : e2)) }
        finally { setBusy('') }
      }
      return h('div', { className: 'ymc-style-box', 'aria-label': bucket === 'shared' ? '共享记忆文风' : bucket === 'companion' ? '陪伴卡文风' : '工作卡文风' },
        h('h4', null, bucket === 'shared' ? '同一份事实，两种口吻' : bucket === 'companion' ? '陪伴卡的呈现口吻' : '工作卡的呈现口吻'),
        h('p', null, bucket === 'shared'
          ? '共享卡原文只存一份，这里分别登记陪伴侧与工作侧的呈现文风。待核对稿不会进入召回；批准后才生效；原文变化时旧稿自动失效并原文兜底。'
          : bucket === 'companion'
            ? '这张陪伴卡原文只存一份；这里登记陪伴侧的呈现文风。待核对稿不会进入召回；批准后才生效；工作模式下不显示它的改写稿。'
            : '这张工作卡原文只存一份；这里登记工作侧的呈现文风。待核对稿不会进入召回；批准后才生效；陪伴模式下不会显示工作卡。'),
        allowed.length > 1 ? h('div', { className: 'ymc-segment', role: 'tablist', 'aria-label': '选择登记哪一侧的文风' },
          allowed.map((m) => h('button', { key: m, type: 'button', role: 'tab', 'aria-selected': side === m, className: side === m ? 'on' : '', onClick: () => setPickedSide(m) }, m === 'companion' ? '陪伴侧文风' : '工作侧文风'))) : null,
        h('div', { className: 'ymc-style-version' },
          h('div', { className: 'ymc-style-version-main' },
            h('strong', null, '当前状态：' + stateLabel + (versionNo ? ' · v' + versionNo : '')),
            h('small', null, note || (latest ? ('署名 ' + (latest.editor || '未标') + (latest.reason ? ' · ' + latest.reason : '') + (latest.at ? ' · ' + fmtDate(latest.at, true) : '')) : '还没有登记过这一侧的口吻；当前按原文兜底展示。')),
            state === 'stale' || state === 'fallback' ? h('small', null, '当前这一侧已回退到卡片原文；旧稿只留档，不进入召回。') : null),
          latest && latest.status === 'draft' ? h('span', { className: 'ymc-badges' }, h('span', { className: 'ymc-badge style' }, '待核对'), h(Btn, { kind: 'primary', small: true, onClick: (e) => setStatus('applied', e), disabled: !!busy, busy: busy === 'applied' }, '批准生效')) : null,
          latest && latest.status === 'applied' ? h('span', { className: 'ymc-badges' }, state === 'applied' ? h('span', { className: 'ymc-badge style' }, '已生效') : null, h(Btn, { kind: 'secondary', small: true, onClick: (e) => setStatus('revoked', e), disabled: !!busy, busy: busy === 'revoked' }, '撤回该侧文风')) : null),
        effective ? h('details', null,
          h('summary', null, '查看当前已生效文风稿 v' + effective.styleVersion),
          h('div', { className: 'ymc-paper' }, h('strong', null, effective.title || card.title), h('br'), effective.body || '')) : null,
        !effective && latest && (latest.title || latest.body) && latest.status !== 'draft' ? h('details', null,
          h('summary', null, '查看' + (state === 'stale' ? '已失效旧稿' : latest.status === 'revoked' ? '已撤回稿' : '文风稿') + ' v' + latest.styleVersion),
          h('div', { className: 'ymc-paper' }, h('strong', null, latest.title || card.title), h('br'), latest.body || '')) : null,
        latest && latest.status === 'draft' && (latest.title || latest.body) ? h('details', null,
          h('summary', null, '查看待核对稿 v' + latest.styleVersion),
          h('div', { className: 'ymc-paper' }, h('strong', null, latest.title || card.title), h('br'), latest.body || '')) : null,
        latest && latest.status === 'draft' && staleOld && (staleOld.title || staleOld.body) ? h('details', null,
          h('summary', null, '查看已失效旧稿 v' + staleOld.styleVersion),
          h('div', { className: 'ymc-paper' }, h('strong', null, staleOld.title || card.title), h('br'), staleOld.body || '')) : null,
        effective && state === 'applied' ? h('p', null, '当前 ' + (side === 'companion' ? '陪伴模式' : '工作模式') + ' 读到的是这份已生效文风；事实源原文不会被这里覆盖。') : null,
        err ? h('div', { className: 'ymc-form-error', role: 'alert' }, err) : null,
        editing ? h('form', { className: 'ymc-style-editor', onSubmit: stage },
          h('label', null, '这一侧的标题', h('input', { value: draftTitle, onChange: (e) => setDraftTitle(e.target.value), maxLength: 200 })),
          h('label', null, '这一侧的正文（只改口吻，不改事实；事实源保持原样）', h('textarea', { value: draftBody, onChange: (e) => setDraftBody(e.target.value), maxLength: 4000 })),
          h('label', null, '修订原因（可不填）', h('input', { value: reason, onChange: (e) => setReason(e.target.value), maxLength: 200 })),
          h('div', { className: 'ymc-style-editor-actions' },
            h(Btn, { kind: 'secondary', small: true, onClick: () => { if (!busy) { setEditing(false); setErr('') } }, disabled: !!busy }, '先不写'),
            h(Btn, { kind: 'primary', small: true, type: 'submit', busy: busy === 'stage' }, '登记为待核对稿')),
          h('p', null, '登记后不会立刻进入召回；核对无误后点“批准生效”。')) : null,
        !editing ? h('div', { className: 'ymc-style-editor-actions' },
          h(Btn, { kind: 'secondary', small: true, onClick: begin, disabled: !!busy }, latest ? '登记新版本' : '登记这一侧文风')) : null,
        reason && !editing ? h('p', null, '批准/撤回时留一句原因：' + reason) : null)
    }

    function CardDialog({ id, version, view, activeMode, onClose, notify, bump }) {
      const mi = useModeStore()
      const am = mi.mode === 'work' ? 'work' : 'companion'
      const q = 'view=' + encodeURIComponent(view || activeMode || am) + '&mode=' + am + (mi.sessionId ? '&sessionId=' + encodeURIComponent(mi.sessionId) : '')
      const res = useResource(id ? '/library/card?id=' + encodeURIComponent(id) + '&' + q : null, version)
      const mt = useResource(id ? '/library/maintenance?cardId=' + encodeURIComponent(id) + '&limit=80&' + q : null, version)
      const [editing, setEditing] = useState(false)
      const [draft, setDraft] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [confirmAction, setConfirmAction] = useState(null)
      const [reason, setReason] = useState('')
      const [supersededBy, setSupersededBy] = useState('')
      const [allowOverwrite, setAllowOverwrite] = useState(false)
      const card = res.data && res.data.card
      const live = ((mt.data && mt.data.cards) || []).find((c) => c.id === id) || null
      if (!card) {
        return h(Dialog, { title: res.error ? '这张卡暂时没取出来' : '正在取书…', onClose, wide: true },
          res.error ? h(ErrorBox, { message: res.error, onRetry: res.reload }) : h(Loading, { text: '正在翻开这张卡…' }))
      }
      const fields = [
        ['主题', card.topic], ['类型', card.kind === 'anchor' ? '记忆卡' : '知识条目'], ['归属', card.modeBucket === 'shared' ? '共享（两边可读）' : card.modeBucket === 'work' ? '工作' : card.modeBucket === 'companion' ? '陪伴' : null],
        ['当前文风', card.styleStatus === 'applied' ? '已应用 v' + card.styleVersion : card.styleStatus === 'original' ? '原文' : card.styleFallback ? '原文兜底' : null], ['权重', 'w' + card.weight + ' / 5'],
        ['语气', card.tone || null], ['场景', card.scene || null], ['记录时间', fmtDate(card.createdAt)],
        ['来源', card.source || null], ['分区', card.section || null], ['标签', card.tag || null],
        ['何时适用', card.useWhen || null], ['何时不适用', card.notWhen || null], ['豁免', card.exemptFlag ? (card.exemptReason || '是') : null],
        ['取代', card.supersedes || null],
      ].filter((x) => x[1] !== null && x[1] !== undefined && x[1] !== '')
      const logs = (mt.data && mt.data.logs) || []
      const history = (mt.data && mt.data.history) || []
      const isKnowledge = card.kind === 'knowledge'

      function beginEdit() {
        const d = {
          title: card.sourceTitle !== undefined ? card.sourceTitle : (card.title || ''),
          body: card.sourceBody !== undefined ? card.sourceBody : (card.body || ''),
          weight: String(card.weight || 3), tone: card.tone || '',
          clues: (card.clues || []).join('，'), topic: card.rawTopic || '', scene: card.scene || '',
          section: card.section || '', tag: card.tag || '', source: card.source || '', useWhen: card.useWhen || '', notWhen: card.notWhen || '', note: '',
        }
        setDraft(d); setError(''); setEditing(true)
      }
      async function saveEdit(e) {
        if (e && e.preventDefault) e.preventDefault()
        if (!live || busy) return
        setBusy('edit'); setError('')
        try {
          const payload = { cardId: id, expectedRevision: live.revision, requestId: uiRequestId(), reason: String(draft.note || '').trim() }
          const keys = isKnowledge ? ['title', 'body', 'weight', 'tone', 'clues', 'section', 'tag', 'source', 'useWhen', 'notWhen'] : ['title', 'body', 'weight', 'tone', 'clues', 'topic', 'scene']
          for (const k of keys) {
            if (k === 'weight') payload.weight = Number(draft.weight)
            else if (k === 'clues') payload.clues = String(draft.clues || '').split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean)
            else payload[k] = draft[k] === undefined || draft[k] === null ? '' : String(draft[k])
          }
          const r = await api('/library/card/edit', payload)
          notify(r.message || '已保存。')
          setEditing(false); setDraft(null); bump(); res.reload(); mt.reload()
        } catch (err) { setError(String(err && err.message || err)) }
        finally { setBusy('') }
      }
      function ask(type, log) {
        setConfirmAction({ type, log: log || null }); setReason(''); setSupersededBy(''); setAllowOverwrite(false); setError('')
      }
      async function runConfirmed(e) {
        if (e && e.preventDefault) e.preventDefault()
        if (!confirmAction || busy) return
        const type = confirmAction.type
        if ((type === 'archive' || type === 'retire') && !reason.trim()) { setError('归档/退役要写一句原因，之后在维护账里才找得回来。'); return }
        setBusy(type); setError('')
        try {
          let r
          if (type === 'rollback') {
            r = await api('/library/card/rollback', { logId: confirmAction.log.id, requestId: uiRequestId(), allowOverwrite: !!allowOverwrite, reason: reason.trim() || undefined })
          } else {
            const body = { cardId: id, requestId: uiRequestId(), reason: reason.trim() }
            if (type === 'retire' && supersededBy.trim()) body.supersededBy = supersededBy.trim()
            r = await api('/library/card/' + type, body)
          }
          notify(r.message || '已处理。')
          setConfirmAction(null); bump(); onClose()
        } catch (err) { setError(String(err && err.message || err)); mt.reload() }
        finally { setBusy('') }
      }

      if (editing && draft) {
        const upd = (k) => (ev) => setDraft({ ...draft, [k]: ev.target.value })
        return h(Dialog, { title: '修订这张卡', subtitle: card.title + ' · 当前 rev ' + (live ? live.revision : '…'), onClose: () => { if (!busy) setEditing(false) }, wide: true, busy: !!busy },
          h('form', { className: 'ymc-maint-form', onSubmit: saveEdit, 'aria-label': '修订旧卡' },
            h('p', { className: 'ymc-maint-hint' }, '这里改的是事实源原文与元数据；改动前的版本会先留在改前快照里。共享卡那两套口吻是单独的文风稿，不会被这里的改动覆盖；但原文变化后，旧文风稿需要重新核对或会失效。'),
            error ? h('div', { className: 'ymc-form-error', role: 'alert' }, error) : null,
            h(Field, { label: '标题', required: true, wide: true }, h('input', { id: 'ymc-maint-title', value: draft.title, onChange: upd('title'), maxLength: 200 })),
            h(Field, { label: '权重', required: true }, h('select', { id: 'ymc-maint-weight', value: draft.weight, onChange: upd('weight') }, [1, 2, 3, 4, 5].map((n) => h('option', { key: n, value: String(n) }, 'w' + n)))),
            h(Field, { label: '语气', hint: '可以留空' }, h('select', { id: 'ymc-maint-tone', value: draft.tone, onChange: upd('tone') }, toneOptions().map((x) => h('option', { key: x, value: x }, x || '不标语气')))),
            isKnowledge
              ? h(Field, { label: '分区' }, h('input', { id: 'ymc-maint-section', value: draft.section, onChange: upd('section'), maxLength: 60 }))
              : h(Field, { label: '主题', required: true }, h('input', { id: 'ymc-maint-topic', value: draft.topic, onChange: upd('topic'), maxLength: 60 })),
            isKnowledge
              ? h(Field, { label: '标签' }, h('input', { id: 'ymc-maint-tag', value: draft.tag, onChange: upd('tag'), maxLength: 80 }))
              : h(Field, { label: '场景', wide: true }, h('input', { id: 'ymc-maint-scene', value: draft.scene, onChange: upd('scene'), maxLength: 800 })),
            h(Field, { label: '正文', required: true, wide: true }, h('textarea', { id: 'ymc-maint-body', rows: 8, value: draft.body, onChange: upd('body'), maxLength: 30000 })),
            isKnowledge ? h(Field, { label: '何时适用', required: true, wide: true }, h('textarea', { id: 'ymc-maint-usewhen', rows: 2, value: draft.useWhen, onChange: upd('useWhen'), maxLength: 2000 })) : null,
            isKnowledge ? h(Field, { label: '何时不适用', wide: true }, h('textarea', { id: 'ymc-maint-notwhen', rows: 2, value: draft.notWhen, onChange: upd('notWhen'), maxLength: 2000 })) : null,
            h(Field, { label: '线索词', hint: '用逗号分开', wide: true }, h('input', { id: 'ymc-maint-clues', value: draft.clues, onChange: upd('clues'), maxLength: 400 })),
            isKnowledge ? h(Field, { label: '来源', wide: true }, h('textarea', { id: 'ymc-maint-source', rows: 2, value: draft.source, onChange: upd('source'), maxLength: 4000 })) : null,
            h(Field, { label: '这次为什么改', hint: '可不填，留给以后的自己看', wide: true }, h('input', { id: 'ymc-maint-note', value: draft.note, onChange: upd('note'), maxLength: 500, placeholder: '例如：旧说法过时了 / 改错字 / 补充准确出处' })),
            error ? h('div', { className: 'ymc-form-error', role: 'alert' }, error) : null,
            h('div', { className: 'ymc-dialog-actions' },
              h(Btn, { kind: 'secondary', onClick: () => { if (!busy) { setEditing(false); setError('') } }, disabled: !!busy }, '先不改'),
              h(Btn, { kind: 'primary', type: 'submit', busy: busy === 'edit' }, '保存修订')))
        )
      }

      if (confirmAction) {
        const type = confirmAction.type
        const isRollback = type === 'rollback'
        const title = isRollback ? '回退到这条记录之前' : type === 'archive' ? '把这张卡归档' : '把这张卡退役'
        const desc = isRollback
          ? '将把卡片恢复到这条维护之前的版本；现在的样子也会先保存一份。'
          : type === 'archive' ? '归档后会从图书馆、星图与召回中撤下，原文不删，之后可以恢复在役。' : '退役是从在役馆藏里正式退场。原文和退役前版本保留，但退役卡不能直接恢复，误操作需走维护账回退。'
        return h(Dialog, { title, subtitle: card.title, onClose: () => { if (!busy) setConfirmAction(null) }, busy: !!busy },
          h('form', { className: 'ymc-maint-form', onSubmit: runConfirmed },
            h('p', { className: 'ymc-maint-hint' }, desc),
            isRollback ? h('div', { className: 'ymc-maint-log' }, h('strong', null, (MAINT_LABELS[confirmAction.log.action] || confirmAction.log.action) + ' · ' + fmtDate(confirmAction.log.at)), h('span', null, confirmAction.log.id + (confirmAction.log.reason ? ' · ' + confirmAction.log.reason : ''))) : null,
            h(Field, { label: '原因', required: !isRollback, wide: true }, h('textarea', { id: 'ymc-maint-reason', rows: 2, value: reason, onChange: (ev) => setReason(ev.target.value), maxLength: 500, placeholder: isRollback ? '可不填，默认记录为回退原因' : '例如：内容过时 / 已被新卡取代 / 当时记错了' })),
            type === 'retire' ? h(Field, { label: '由哪张卡替代', hint: '可不填；只接受在役卡的 id', wide: true }, h('input', { id: 'ymc-maint-superseded', value: supersededBy, onChange: (ev) => setSupersededBy(ev.target.value), maxLength: 100 })) : null,
            isRollback ? h('label', { className: 'ymc-maint-check' }, h('input', { type: 'checkbox', checked: allowOverwrite, onChange: (ev) => setAllowOverwrite(ev.target.checked) }), '若这张卡后来又改过，也明确覆盖，回到这条记录前（会先留档）') : null,
            error ? h('div', { className: 'ymc-form-error', role: 'alert' }, error) : null,
            h('div', { className: 'ymc-dialog-actions' },
              h(Btn, { kind: 'secondary', onClick: () => { if (!busy) { setConfirmAction(null); setError('') } }, disabled: !!busy }, '再想想'),
              h(Btn, { kind: 'primary', type: 'submit', busy: busy === type }, isRollback ? '确认回退' : type === 'archive' ? '确认归档' : '确认退役')))
        )
      }

      return h(Dialog, { title: card.title, subtitle: (card.kind === 'anchor' ? '记忆卡' : '知识条目') + ' · ' + card.id, onClose, wide: true },
        h('div', { className: 'ymc-detail-tags' }, h(Tag, { tone: card.kind === 'anchor' ? 'amber' : 'blue' }, card.kind === 'anchor' ? '长期记忆卡' : '知识条目'), h(Tag, null, '权重 w' + card.weight), card.modeBucket === 'shared' ? h(Tag, { tone: 'green' }, '共享') : null, card.styleFallback ? h(Tag, { tone: 'amber' }, '原文兜底') : null, card.tone ? h(Tag, null, card.tone) : null, card.exemptFlag ? h(Tag, { tone: 'green' }, '豁免 · ' + (card.exemptReason || '是')) : null),
        h('div', { className: 'ymc-paper' }, card.body),
        ((view === 'shared' && card.modeBucket === 'shared') || (card.modeBucket === 'companion' && view === 'companion') || (card.modeBucket === 'work' && view === 'work')) && card.variants ? h(CardStyleEditor, { card, notify, bump, onReload: () => { res.reload(); mt.reload() } }) : null,
        fields.length ? h('dl', { className: 'ymc-meta-grid' }, fields.map(([k, v]) => h('div', { key: k }, h('dt', null, k), h('dd', null, v)))) : null,
        (card.clues || []).length ? h('div', { className: 'ymc-detail-section' }, h('h4', null, '线索词'), h('div', { className: 'ymc-tags' }, card.clues.map((x) => h('span', { key: x, className: 'ymc-clue' }, x)))) : null,
        h('div', { className: 'ymc-detail-foot' },
          h('span', null, '被自动看到 ', h('b', null, card.shown || 0), ' 次'), h('span', null, '真被用上 ', h('b', null, card.used || 0), ' 次'),
          h('span', null, '综合分 ', h('b', null, fmtScore(card.score))), h('span', null, '最近被看到 ', fmtDate(card.lastShownAt))),
        h('section', { className: 'ymc-maint-box', 'aria-label': '旧卡维护' },
          h('div', { className: 'ymc-maint-head' }, h('h4', null, '旧卡维护'), live ? h(Tag, null, (CARD_STATUS[live.status] || live.status) + ' · rev ' + live.revision) : null),
          card.exemptFlag
            ? h('p', { className: 'ymc-maint-note' }, '这是助手的豁免记忆（' + (card.exemptReason || '豁免') + '）——对用户永远只读，不能修订、归档或退役。它只随插件的大版本做结构升级，正文与语义不动。')
            : (!live && mt.loading) ? h('p', { className: 'ymc-maint-hint' }, '正在核对该卡的版本…')
              : mt.error ? h('div', { className: 'ymc-form-error', role: 'alert' }, '维护账没取出来：' + mt.error + '。为免误改，操作先不放行。')
                : !live ? h('p', { className: 'ymc-maint-hint' }, '没有找到这张卡的在役记录，暂时不能维护。')
                  : h('div', { className: 'ymc-maint-actions' },
                      h(Btn, { kind: 'secondary', small: true, onClick: beginEdit }, '修订'),
                      h(Btn, { kind: 'secondary', small: true, onClick: () => ask('archive') }, '归档'),
                      h(Btn, { kind: 'secondary', small: true, onClick: () => ask('retire') }, '退役')),
          !card.exemptFlag ? h('p', { className: 'ymc-maint-hint' }, '修订、归档、退役前都会先留一份原文快照；归档可恢复，退役不可直接恢复，只能用下面的维护账回退。') : null,
          (logs.length || history.length) ? h('details', { className: 'ymc-maint-history' },
            h('summary', null, '这张卡的维护账（' + logs.length + ' 条）与改前快照（' + history.length + ' 份）'),
            logs.length ? h('ul', { className: 'ymc-maint-loglist' }, logs.slice().reverse().map((l) => h('li', { key: l.id },
              h('div', null, h('b', null, MAINT_LABELS[l.action] || l.action), ' · ' + fmtDate(l.at, true), l.changedFields && l.changedFields.length ? ' · 改了 ' + l.changedFields.join('、') : '', l.reason ? ' · ' + l.reason : ''),
              h('small', null, l.id + ' · rev ' + (l.before && l.before.revision !== undefined ? l.before.revision : '?') + ' → ' + (l.after && l.after.revision !== undefined ? l.after.revision : '?')),
              !card.exemptFlag && l.before && l.before.historyFile ? h(Btn, { small: true, kind: 'secondary', onClick: () => ask('rollback', l) }, '回退到此前') : null))) : h('p', { className: 'ymc-maint-hint' }, '还没有维护记录。'),
            history.length ? h('details', { className: 'ymc-maint-snaps' }, h('summary', null, '改前快照 ' + history.length + ' 份（只读留档）'), h('ul', null, history.map((x) => h('li', { key: x.name }, h('code', null, x.name), ' · ' + (MAINT_LABELS[x.action] || x.action))))) : null) : null),
        h('div', { className: 'ymc-dialog-actions' }, h(Btn, { kind: 'secondary', onClick: onClose }, '合上书')))
    }

    function MaintenanceCenter({ version, view, notify, bump, onClose }) {
      const mi = useModeStore()
      const am = mi.mode === 'work' ? 'work' : 'companion'
      const res = useResource('/library/maintenance?limit=200&view=' + encodeURIComponent(view || 'companion') + '&mode=' + am + (mi.sessionId ? '&sessionId=' + encodeURIComponent(mi.sessionId) : ''), version)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [restoreId, setRestoreId] = useState(null)
      const [reason, setReason] = useState('')
      const [rollbackLog, setRollbackLog] = useState(null)
      const [allowOverwrite, setAllowOverwrite] = useState(false)
      if (!res.data) {
        return h(Dialog, { title: res.error ? '维护账暂时没取出来' : '正在翻维护账…', onClose, wide: true },
          res.error ? h(ErrorBox, { message: res.error, onRetry: res.reload }) : h(Loading, { text: '正在核对归档、退役与维护记录…' }))
      }
      const data = res.data
      const cards = data.cards || []
      const parked = cards.filter((c) => c.status !== 'active')
      const logs = (data.logs || []).slice().reverse()
      const cardById = new Map(cards.map((c) => [c.id, c]))
      async function doRestore(c) {
        if (busy) return
        const why = reason.trim()
        if (!why) { setError('恢复在役也要写一句原因。'); return }
        setBusy('restore:' + c.id); setError('')
        try {
          const r = await api('/library/card/restore', { cardId: c.id, reason: why, requestId: uiRequestId() })
          notify(r.message || '已恢复在役。'); setRestoreId(null); setReason(''); bump(); res.reload()
        } catch (err) { setError(String(err && err.message || err)) }
        finally { setBusy('') }
      }
      async function doRollback(l) {
        if (busy) return
        setBusy('rollback:' + l.id); setError('')
        try {
          const r = await api('/library/card/rollback', { logId: l.id, allowOverwrite: !!allowOverwrite, reason: reason.trim() || undefined, requestId: uiRequestId() })
          notify(r.message || '已回退。'); setRollbackLog(null); setReason(''); setAllowOverwrite(false); bump(); res.reload()
        } catch (err) { setError(String(err && err.message || err)) }
        finally { setBusy('') }
      }
      function parkedRow(c) {
        let action = null
        if (c.exempt) action = h(Tag, { tone: 'green' }, '豁免只读')
        else if (c.status === 'archived') {
          if (restoreId === c.id) {
            action = h('div', { className: 'ymc-maint-inline' },
              h('input', { 'aria-label': '恢复在役的原因', value: reason, onChange: (ev) => setReason(ev.target.value), placeholder: '为什么恢复在役（必填）', maxLength: 500 }),
              h(Btn, { kind: 'primary', small: true, busy: busy === 'restore:' + c.id, onClick: () => doRestore(c) }, '确认恢复'),
              h(Btn, { kind: 'secondary', small: true, onClick: () => { setRestoreId(null); setReason(''); setError('') }, disabled: !!busy }, '取消'))
          } else {
            action = h(Btn, { kind: 'secondary', small: true, onClick: () => { setRestoreId(c.id); setReason(''); setError(''); setRollbackLog(null) } }, '恢复在役')
          }
        } else action = h('small', null, '不能直接恢复；误操作请在下方找到退役那条记录回退。')
        return h('li', { key: c.id },
          h('div', null, h('b', null, c.title), h('small', null, (CARD_STATUS[c.status] || c.status) + ' · ' + (c.topic || c.section || '未分类') + ' · rev ' + c.revision + (c.statusAt ? ' · ' + fmtDate(c.statusAt) : '') + (c.statusReason ? ' · 原因：' + c.statusReason : ''))),
          action)
      }
      function logRow(l) {
        const c = cardById.get(l.cardId)
        const title = c ? c.title : l.cardId
        const canRollback = !c || !c.exempt
        let action = null
        if (!l.before || !l.before.historyFile) action = h('small', null, '这条没有可用的改前快照')
        else if (!canRollback) action = h(Tag, { tone: 'green' }, '豁免卡只读')
        else if (rollbackLog && rollbackLog.id === l.id) {
          action = h('div', { className: 'ymc-maint-inline' },
            h('input', { 'aria-label': '回退原因', value: reason, onChange: (ev) => setReason(ev.target.value), placeholder: '回退原因（可不填）', maxLength: 500 }),
            h('label', { className: 'ymc-maint-check' }, h('input', { type: 'checkbox', checked: allowOverwrite, onChange: (ev) => setAllowOverwrite(ev.target.checked) }), '若之后又被改过，也确认覆盖（会先留档）'),
            h(Btn, { kind: 'primary', small: true, busy: busy === 'rollback:' + l.id, onClick: () => doRollback(l) }, '确认回退'),
            h(Btn, { kind: 'secondary', small: true, onClick: () => { setRollbackLog(null); setReason(''); setAllowOverwrite(false); setError('') }, disabled: !!busy }, '取消'))
        } else {
          action = h(Btn, { kind: 'secondary', small: true, onClick: () => { setRollbackLog(l); setReason(''); setAllowOverwrite(false); setError(''); setRestoreId(null) } }, '回退到此前')
        }
        return h('li', { key: l.id },
          h('div', null, h('b', null, MAINT_LABELS[l.action] || l.action), ' · ' + fmtDate(l.at, true) + ' · ' + (title || l.cardId), l.changedFields && l.changedFields.length ? ' · 改了 ' + l.changedFields.join('、') : '', l.reason ? ' · ' + l.reason : ''),
          h('small', null, l.id + ' · ' + l.cardId + ' · rev ' + (l.before && l.before.revision !== undefined ? l.before.revision : '?') + ' → ' + (l.after && l.after.revision !== undefined ? l.after.revision : '?')),
          action)
      }
      return h(Dialog, { title: '旧卡维护账', subtitle: '归档不是删除，退役不是抹掉；每一步都留档、可回退。', onClose, wide: true, busy: !!busy },
        h('div', { className: 'ymc-maint-center' },
          h('p', { className: 'ymc-maint-hint' }, '豁免卡（助手的记忆）对用户永远只读，不会出现在归档/退役夹里，也不能用这张账回退；它们只随插件结构升级。'),
          error ? h('div', { className: 'ymc-form-error', role: 'alert' }, error) : null,
          h('h4', { className: 'ymc-maint-sub' }, '归档夹与退役区（' + parked.length + ' 张）'),
          parked.length === 0 ? h('p', { className: 'ymc-maint-hint' }, '没有归档或退役的卡，在役馆藏齐齐全全。') : h('ul', { className: 'ymc-maint-cards' }, parked.map(parkedRow)),
          h('h4', { className: 'ymc-maint-sub' }, '最近维护记录（' + logs.length + ' 条）'),
          logs.length === 0 ? h('p', { className: 'ymc-maint-hint' }, '还没有旧卡维护记录。') : h('ul', { className: 'ymc-maint-loglist' }, logs.map(logRow))),
        h('div', { className: 'ymc-dialog-actions' }, h(Btn, { kind: 'secondary', onClick: onClose }, '关上维护账')))
    }

    function fmtScore(s) {
      if (typeof s === 'number') return fmtNum(s)
      if (!s || typeof s !== 'object') return '—'
      const n = s.total !== undefined ? s.total : (s.score !== undefined ? s.score : s.value)
      return fmtNum(Number(n))
    }

    /* ------------------------------------------------------------ 复核收件箱 */
    function Inbox({ version, notify, bump }) {
      const res = useResource('/inbox', version)
      const pending = (res.data && res.data.pending) || []
      const [selectedId, setSelectedId] = useState(null)
      const selected = pending.find((c) => c.id === selectedId) || pending.find((c) => c.status === 'candidate') || pending[0] || null
      useEffect(() => { if (selectedId && !pending.some((c) => c.id === selectedId)) setSelectedId(null) }, [pending, selectedId])
      if (res.loading && !res.data) return h('div', { className: 'ymc-page' }, h(Loading, { text: '正在打开复核收件箱…' }))
      if (res.error) return h('div', { className: 'ymc-page' }, h(ErrorBox, { message: res.error, onRetry: res.reload }))
      return h('div', { className: 'ymc-page' },
        h(PageHead, { eyebrow: '馆长把关 · 候选卡', title: '复核收件箱', desc: '自动整理只提名，不替你做主。觉得值得留，就转正；过期的、太琐碎的，可以不留。' }),
        h('div', { className: 'ymc-inbox-wrap' },
          h('aside', { className: 'ymc-inbox-list ymc-panel' },
            h('div', { className: 'ymc-panel-head' }, h('h3', null, '等我复核'), h('span', { className: 'ymc-count' }, pending.length)),
            pending.length === 0 ? h('div', { className: 'ymc-side-empty' }, '收件箱空了，可以安心喝茶。') : pending.map((c) => h('button', { type: 'button', key: c.id, className: 'ymc-inbox-item' + (selected && selected.id === c.id ? ' active' : ''), onClick: () => setSelectedId(c.id) },
              h('span', { className: 'ymc-inbox-dot' }), h('div', null, h('strong', null, (c.emotionalPeak === true ? '★ ' : '') + c.title), h('small', null, fmtDate(c.createdAt) + (c.kindHint === 'knowledge' ? ' · 工作教训' : '') + (c.emotionalPeak === true ? ' · 情感峰值' : '') + (c.topic ? ' · ' + c.topic : '')))))), 
          h('div', { className: 'ymc-inbox-main' }, selected
            ? pending.map((c) => h('div', { key: c.id, hidden: c.id !== selected.id }, h(ReviewForm, { candidate: c, notify, onChanged: () => { bump(); res.reload() } })))
            : h('div', { className: 'ymc-panel' }, h(Empty, { mark: '净', title: '没有待复核的候选卡', text: '有新候选时，它们会先躺在这里，等你决定要不要留。'})))),
        h(InboxHistory, { recent: res.data.recent || [], history: res.data.history || [] })
      )
    }


    function InboxHistory({ recent, history }) {
      const STATUS_LABEL = { promoted: '已转正', dropped: '不留', demoted: '已沉底', candidate: '待复核' }
      const ACTION_LABEL = { promote: '转正', drop: '丢弃', demote: '降权', screen: '初筛', morning: '复核', evening: '初筛' }
      return h('section', { className: 'ymc-panel ymc-history' },
        h('div', { className: 'ymc-panel-head' }, h('h3', null, '最近处理'), h('small', null, '候选历史只追加、不抹掉')),
        recent.length === 0 && history.length === 0
          ? h('div', { className: 'ymc-muted-line' }, '还没有处理记录。')
          : h('div', { className: 'ymc-history-grid' },
            recent.length ? h('div', { className: 'ymc-history-col' },
              h('h4', null, '候选卡'),
              recent.map((c, i) => h('div', { className: 'ymc-history-row', key: c.id + c.status + (c.updatedAt || '') + i },
                h(Tag, { tone: c.status === 'promoted' ? 'green' : (c.status === 'dropped' ? 'red' : 'neutral') }, STATUS_LABEL[c.status] || c.status),
                h('span', { className: 'ymc-history-title' }, c.title),
                h('small', null, fmtDate(c.updatedAt || c.createdAt))))) : null,
            history.length ? h('div', { className: 'ymc-history-col' },
              h('h4', null, '巩固日志'),
              history.map((l, i) => h('div', { className: 'ymc-history-row', key: (l.at || l.time || i) + '-' + i },
                h('span', { className: 'ymc-log-action' }, ACTION_LABEL[l.action] || l.action || '记录'),
                h('span', { className: 'ymc-history-title' }, l.note || l.title || l.reason || l.summary || '—'),
                h('small', null, fmtDate(l.at || l.time || l.createdAt))))) : null
          )
      )
    }

    function ReviewForm({ candidate, notify, onChanged }) {
      const c = candidate
      const [kind, setKind] = useState(c.kind || c.kindHint || 'anchor')
      const [title, setTitle] = useState(c.title || '')
      const [body, setBody] = useState(c.body || '')
      const [content, setContent] = useState(c.content || c.body || '')
      const [weight, setWeight] = useState(String(Number(c.weight) || Number(c.weightHint) || 3))
      const [tone, setTone] = useState(c.tone || '')
      const [topic, setTopic] = useState(c.topic || '')
      const [scene, setScene] = useState(c.scene || '')
      const [clues, setClues] = useState((c.clues || []).join('，'))
      const [exempt, setExempt] = useState('')
      const [section, setSection] = useState(c.section || c.topic || '')
      const [tag, setTag] = useState(c.tag || '')
      const [source, setSource] = useState(c.source || '')
      const [useWhen, setUseWhen] = useState(c.useWhen || '')
      const [notWhen, setNotWhen] = useState(c.notWhen || '')
      const [busy, setBusy] = useState(false)
      const [dropOpen, setDropOpen] = useState(false)
      const [reason, setReason] = useState('')
      const [formError, setFormError] = useState('')
      const [fieldErrors, setFieldErrors] = useState({})
      const fid = (name) => 'ymc-rv-' + c.id + '-' + name
      function editField(name, setter) {
        return (e) => {
          setter(e.target.value)
          if (fieldErrors[name]) setFieldErrors((prev) => { const next = { ...prev }; delete next[name]; return next })
        }
      }
      const needsAnchor = kind === 'anchor' || kind === 'both'
      const needsKnowledge = kind === 'knowledge' || kind === 'both'
      async function submit() {
        setFormError('')
        const errs = {}
        if (!title.trim()) errs.title = '标题不能为空。'
        if (needsAnchor && !body.trim()) errs.body = '记忆卡正文不能为空。'
        if (needsKnowledge && !content.trim()) errs.content = '知识条目正文不能为空。'
        const w = Number(weight)
        if (!Number.isInteger(w) || w < 1 || w > 5) errs.weight = '权重需要是 1 到 5 的整数。'
        const first = Object.keys(errs)[0]
        if (first) {
          setFieldErrors(errs)
          requestAnimationFrame(() => { const el = document.getElementById(fid(first)); if (el) { try { el.focus() } catch { /* ignore */ } } })
          return
        }
        setFieldErrors({})
        const payload = { candidateId: c.id, kind, title: title.trim(), body: body.trim(), content: content.trim(), weight: w, tone, topic: topic.trim(), scene: scene.trim(), clues, exempt: exempt || (w === 5 ? 'weight5' : 'none') }
        if (needsKnowledge) Object.assign(payload, { section: section.trim() || '未分类', tag: tag.trim(), source: source.trim(), useWhen: useWhen.trim(), notWhen: notWhen.trim() })
        setBusy(true)
        try {
          const r = await api('/inbox/promote', payload)
          notify((r && r.message) || '已转正。')
          onChanged()
        } catch (e) { setFormError(e.message); notify(e.message, 'error') } finally { setBusy(false) }
      }
      async function drop() {
        setBusy(true); setFormError('')
        try {
          const r = await api('/inbox/drop', { candidateId: c.id, reason: reason.trim() })
          setDropOpen(false)
          notify((r && r.message) || '已标记为不留。')
          onChanged()
        } catch (e) { setFormError(e.message); notify(e.message, 'error') } finally { setBusy(false) }
      }
      return h('div', { className: 'ymc-review ymc-panel' },
        h('div', { className: 'ymc-review-head' },
          h('div', null, h('div', { className: 'ymc-eyebrow' }, c.emotionalPeak === true ? '正在看一张候选 · ★ 情感峰值' : '正在看一张候选'), h('h3', null, c.title)),
          h('div', { className: 'ymc-review-meta' }, h('span', null, '记于 ' + fmtDate(c.createdAt)), c.tone ? h(Tag, null, c.tone) : null, c.topic ? h(Tag, { tone: 'amber' }, c.topic) : null)),
          h('div', { className: 'ymc-original' }, h('span', null, c.kindHint === 'knowledge' ? '工作教训 · 待复核的知识卡胚子' : '候选原文'), h('p', null, c.body || '（空白）'),
            c.emotionalPeak === true && c.peakWhy ? h('p', { style: { marginTop: '8px', opacity: 0.82 } }, '★ 为何要紧：' + c.peakWhy) : null,
            c.kindHint === 'knowledge' && c.evidence ? h('p', { style: { marginTop: '8px', opacity: 0.82 } }, '这次经过：' + c.evidence) : null,
            c.kindHint === 'knowledge' ? h('p', { style: { marginTop: '8px', opacity: 0.78 } }, '这是干活时长出来的教训胚子，能不能入馆由你定：以后还用得上就收成知识卡，只对这一次有用就放下；如果这次没真教训，跳过它就行。') : null),
        h('div', { className: 'ymc-form-grid' },
          h(Field, { label: '收成什么', wide: true, hint: '记忆卡（原锚点卡）适合记住一个人、一件事或一个约定；知识条目适合一条可复用的经验。' },
            h('div', { className: 'ymc-kind-options' }, [['anchor', '记忆卡', '一段值得记住的经历或认识'], ['knowledge', '知识条目', '一条以后用得上的方法或道理'], ['both', '两边都收', '同一件事既作记忆卡，也提炼成知识']].map(([k, label, hint]) => h('button', { type: 'button', key: k, className: 'ymc-kind-btn' + (kind === k ? ' active' : ''), onClick: () => setKind(k), 'aria-pressed': kind === k }, h('strong', null, label), h('small', null, hint))))),
          h(Field, { label: '标题', required: true, wide: true, error: fieldErrors.title }, h('input', { id: fid('title'), value: title, onChange: editField('title', setTitle), maxLength: 240, placeholder: '一句话说清要留什么' })),
          needsAnchor ? h(Field, { label: kind === 'both' ? '锚点正文' : '正文', required: true, wide: true, error: fieldErrors.body }, h('textarea', { id: fid('body'), value: body, onChange: editField('body', setBody), rows: 6 })) : null,
          needsKnowledge ? h(Field, { label: '知识正文', required: true, wide: true, hint: '写清道理本身，以后不看原对话也能用。', error: fieldErrors.content }, h('textarea', { id: fid('content'), value: content, onChange: editField('content', setContent), rows: 5 })) : null,
          needsKnowledge ? h(Field, { label: '知识分区', hint: '例如 绘画、编程、相处' }, h('input', { id: fid('section'), value: section, onChange: (e) => setSection(e.target.value), placeholder: '未分类' })) : null,
          needsKnowledge ? h(Field, { label: '标签' }, h('input', { id: fid('tag'), value: tag, onChange: (e) => setTag(e.target.value) })) : null,
          needsKnowledge ? h(Field, { label: '出处' }, h('input', { id: fid('source'), value: source, onChange: (e) => setSource(e.target.value) })) : null,
          needsKnowledge ? h(Field, { label: '何时适用' }, h('input', { id: fid('useWhen'), value: useWhen, onChange: (e) => setUseWhen(e.target.value), placeholder: '以后遇到什么情况该想起它' })) : null,
          needsKnowledge ? h(Field, { label: '何时不适用' }, h('input', { id: fid('notWhen'), value: notWhen, onChange: (e) => setNotWhen(e.target.value), placeholder: '什么情况下别套用' })) : null,
          h(Field, { label: '重要度', required: true, hint: '1 轻轻记着，5 很重要', error: fieldErrors.weight }, h('select', { id: fid('weight'), value: weight, onChange: editField('weight', setWeight) }, [1, 2, 3, 4, 5].map((n) => h('option', { key: n, value: String(n) }, 'w' + n)))),
          h(Field, { label: '语气', hint: '可以留空' }, h('select', { id: fid('tone'), value: tone, onChange: (e) => setTone(e.target.value) }, ['', '笑', '认真', '生气', '无奈', '撒娇'].map((x) => h('option', { key: x, value: x }, x || '不标语气')))),
          h(Field, { label: '主题', wide: true }, h('input', { id: fid('topic'), value: topic, onChange: (e) => setTopic(e.target.value), list: 'ymc-topic-suggest', placeholder: '它会摆在哪一格书架' })),
          h(Field, { label: '场景', wide: true }, h('input', { id: fid('scene'), value: scene, onChange: (e) => setScene(e.target.value), placeholder: '什么时候、什么场合记下的' })),
          h(Field, { label: '线索词', wide: true, hint: '用逗号分开。以后聊到这些词，更容易想起这张卡。' }, h('input', { id: fid('clues'), value: clues, onChange: (e) => setClues(e.target.value), placeholder: '比如：称呼，名字，项目，爱好' })),
          h(Field, { label: '豁免', hint: weight === '5' ? '不特别选择时，w5 会自动按 weight5 豁免。' : '只有承诺、雷点、身份或 w5 才需要豁免。' }, h('select', { id: fid('exempt'), value: exempt, onChange: (e) => setExempt(e.target.value) }, [['', '默认规则'], ['none', '不豁免'], ['weight5', 'w5 重要'], ['promise', '承诺'], ['redline', '雷点'], ['identity', '身份']].map(([k, label]) => h('option', { key: k, value: k }, label))))),
        formError ? h('div', { className: 'ymc-inline-error', role: 'alert' }, formError) : null,
        h('div', { className: 'ymc-review-actions' },
          h(Btn, { kind: 'primary', busy, onClick: submit }, '转正入馆'),
          h(Btn, { kind: 'danger', disabled: busy, onClick: () => { setReason(''); setDropOpen(true) } }, '不留这张'),
          h('span', { className: 'ymc-muted-line' }, '原始候选记录会保留，只追加最终结论。')),
        dropOpen ? h(Dialog, { title: '这张候选不留了？', subtitle: '只会把它标记为 dropped，不会删掉候选历史，也不会改任何长期卡。', onClose: () => { if (!busy) setDropOpen(false) }, busy },
          h(Field, { label: '不留的原因', hint: '可不填；最多 240 字。' }, h('textarea', { id: fid('dropReason'), rows: 3, value: reason, maxLength: 240, onChange: (e) => setReason(e.target.value), placeholder: '比如：只是一次闲聊，不值得长期记。' })),
          formError ? h('div', { className: 'ymc-inline-error', role: 'alert' }, formError) : null,
          h('div', { className: 'ymc-dialog-actions' }, h(Btn, { kind: 'secondary', disabled: busy, onClick: () => setDropOpen(false) }, '再想想'), h(Btn, { kind: 'danger', busy, onClick: drop }, '确认不留'))) : null)
    }

    /* ------------------------------------------------------------ 回忆测试台 */
    function RecallResult({ r }) {
      const isVector = r.engine === 'vector'
      const unmatched = r.unmatched || (r.ranked || []).filter((it) => !it.selected && it.skipped === 'unmatched')
      const outside = (r.ranked || []).filter((it) => !it.selected && it.skipped === 'outside-selection')
      const groups = [['belowCutoff', '低于相关度门槛', 'below'], ['cooledDown', '仍在冷却里', 'cool'], ['quotaSkipped', '被配额让了位', 'quota'], ['unmatched', '没有命中线索', 'miss'], ['outsideSelection', '过了门槛，但排在名额之外', 'outside']].filter(([key]) => (key === 'unmatched' ? unmatched : key === 'outsideSelection' ? outside : (r[key] || [])).length > 0)
      const funnel = [['active', '在架卡'], ['matched', '线索命中'], ['afterCutoff', '过相关度门槛'], ['afterCooldown', '未在冷却'], ['selected', '最终入选']].map(([k, label], i) => h(React.Fragment, { key: k }, i > 0 ? h('span', { className: 'ymc-funnel-arrow', 'aria-hidden': true }, '→') : null, h('div', { className: 'ymc-funnel-step' }, h('b', null, r.counts[k] ?? 0), h('span', null, label))))
      const topView = r.top.length === 0
        ? h('div', { className: 'ymc-panel' }, h(Empty, { mark: '静', title: '这次它一张也不会想起', text: r.note || '没有卡片过线。可以看看下面的诊断，换个更贴近日常说法的句子再试试。' }))
        : h('div', { className: 'ymc-panel ymc-top-list' },
          h('div', { className: 'ymc-panel-head' }, h('h3', null, '假如真的自动召回，会想起这几张'), h('span', { className: 'ymc-count' }, r.top.length + ' / ' + r.topK)),
          r.top.map((it, i) => {
            const hits = (it.hits || []).map((x) => typeof x === 'string' ? x : (x.term || x.clue || JSON.stringify(x))).join('、')
            return h('article', { key: it.card.id, className: 'ymc-top-card' },
              h('div', { className: 'ymc-top-rank' }, String(i + 1).padStart(2, '0')),
              h('div', { className: 'ymc-top-main' },
                h('div', { className: 'ymc-top-title' }, h('h4', null, it.card.title), h(Tag, { tone: it.card.kind === 'anchor' ? 'amber' : 'blue' }, it.card.kind === 'anchor' ? '记忆卡' : '知识'), it.card.exemptFlag ? h(Tag, { tone: 'green' }, '豁免') : null),
                h('div', { className: 'ymc-top-body' }, clip(it.card.body, 180)),
                h('div', { className: 'ymc-top-meta' }, h('span', null, '主题：' + it.card.topic), h('span', null, '权重 w' + it.card.weight), hits ? h('span', { className: 'ymc-hitline' }, '命中：' + hits) : null),
                h('div', { className: 'ymc-metrics' },
                  h('span', null, h('small', null, '相关度'), h('b', null, fmtNum(Number(it.relevance), 3))),
                  h('span', null, h('small', null, '综合分'), h('b', null, fmtScore(it.score))))))
          }))
      const ruleGrid = [
        ['线索上限', r.rule.clueLimit], ['最低相关度', r.rule.minRelevance], ['本次实际门槛', r.rule.cutoff ?? '—'], ['最高相关度', r.rule.bestRelevance ?? '—'],
        ['冷却分钟', r.rule.cooldownMinutes], ['豁免卡配额', r.rule.exemptQuota], ['同主题配额', r.rule.topicQuota], ['匹配方式', isVector ? '本地向量语义' : (r.rule.strict ? '严格匹配' : '线索匹配')],
      ].map(([label, value]) => h('div', { key: label }, h('small', null, label), h('b', null, value)))
      const diagnostics = groups.map(([key, title, cls]) => {
        const list = key === 'unmatched' ? unmatched : key === 'outsideSelection' ? outside : r[key]
        return h('div', { key, className: 'ymc-diag-group' },
          h('h4', null, title + '（' + list.length + '）'),
          list.map((it) => {
            let why = ''
            if (key === 'belowCutoff') why = '相关度 ' + fmtNum(Number(it.relevance), 3)
            else if (key === 'cooledDown') why = '最近展示 ' + fmtDate(it.lastShownAt)
            else if (key === 'unmatched') why = '线索、主题、标题均未命中'
            else if (key === 'outsideSelection') why = '综合排序在入选名额之外'
            else if (it.reason === 'topic-quota') why = '同主题名额已满'
            else if (it.reason === 'exempt-quota') why = '豁免卡名额已满'
            else why = it.reason || '配额限制'
            return h('div', { key: it.card.id, className: 'ymc-diag-row' },
              h('span', { className: 'ymc-diag-dot ' + cls }),
              h('span', { className: 'ymc-diag-title' }, it.card.title),
              h('small', null, why))
          }))
      })
      return h('div', { className: 'ymc-trial-result' },
        h('div', { className: 'ymc-trial-summary' },
          h('div', null,
            h('span', { className: 'ymc-eyebrow' }, '本次抽到的线索'),
            h('div', { className: 'ymc-tags' }, r.clues.length ? r.clues.map((x) => h('span', { key: x, className: 'ymc-clue active' }, x)) : h('span', { className: 'ymc-muted-line' }, r.note || '没有抽出可用的线索词'))),
          h('span', { className: 'ymc-ro-pill' }, '只算未写 · 只读预演' + (isVector ? ' · 本地向量' : (r.engine === 'keyword-fallback' ? ' · 关键词回退' : '')))),
        h('div', { className: 'ymc-funnel' }, funnel),
        r.warnings && r.warnings.length ? h('p', { className: 'ymc-muted-line' }, r.warnings.join('；')) : null,
        topView,
        h('details', { className: 'ymc-diagnostics ymc-panel' },
          h('summary', null, '这次是怎么判的 · 诊断详情'),
          h('div', { className: 'ymc-rule-grid' }, ruleGrid),
          r.note ? h('p', { className: 'ymc-muted-line' }, r.note) : null,
          diagnostics,
          h('p', { className: 'ymc-muted-line' }, isVector
            ? '当前配置：本地向量语义召回，最多取 ' + r.topK + ' 张，相似度不低于 ' + r.rule.minRelevance + '；结果由语义相似度、冷却和豁免/同主题名额决定，综合分只展示不参与排序。'
            : '当前配置：最多取 ' + r.topK + ' 张，最低相关度 ' + r.rule.minRelevance + '，相关度最高分的 35% 也作为门槛；结果由线索、相关度、冷却、配额和综合分共同决定。')),
        r.evaluated && groups.length === 0 ? h('p', { className: 'ymc-muted-line ymc-after-line' }, '这次没有卡片被门槛、冷却、配额或最终名额挡下。') : null)
    }

    function RecallBench({ notify }) {
      const mi = useModeStore()
      const [query, setQuery] = useState('')
      const [result, setResult] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      async function run(e) {
        if (e && e.preventDefault) e.preventDefault()
        if (!query.trim()) { setError('先写一句想试的话，再预演。'); return }
        setBusy(true); setError('')
      try { setResult(await api('/preview', { query: query.trim(), mode: mi.mode === 'work' ? 'work' : 'companion', ...(mi.sessionId ? { sessionId: mi.sessionId } : {}) })) } catch (err) { setError(err.message); notify(err.message, 'error') } finally { setBusy(false) }
      }
      let preview = null
      if (result !== null && result !== undefined) {
        if (typeof result === 'object' && result.rule && result.counts && Array.isArray(result.top) && Array.isArray(result.clues)) preview = h(RecallResult, { r: result })
        else preview = h('div', { className: 'ymc-inline-error ymc-inline-error-block', role: 'alert' }, '预演返回的数据格式不完整，请再试一次；若一直这样，把这条提示发给维护者。')
      }
      return h('div', { className: 'ymc-page' },
        h(PageHead, { eyebrow: '只预演 · 不动账本', title: '回忆测试台', desc: '拿一句话，看看自动召回这条线会不会想起什么、为什么是它们。' }),
        h('form', { className: 'ymc-trial ymc-panel', onSubmit: run },
          h('label', { className: 'ymc-trial-label', htmlFor: 'ymc-trial-input' }, '假如现在有人对你说：'),
          h('div', { className: 'ymc-trial-row' },
            h('textarea', { id: 'ymc-trial-input', rows: 2, value: query, maxLength: 2000, placeholder: '比如：明天下午回来咱们聊什么？', onChange: (e) => setQuery(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) run(e) } }),
            h(Btn, { kind: 'primary', busy, onClick: run }, '预演一次')),
          h('div', { className: 'ymc-trial-foot' }, h('span', { className: 'ymc-safe-badge' }, '只演一遍'), h('span', null, '只做计算，不写入小账本，不增加“被看到”次数，不影响冷却、用到账、权重和自动唤醒。'), h('kbd', null, 'Ctrl + Enter'), h('span', null, '也可以直接预演'))),
        error ? h('div', { className: 'ymc-inline-error ymc-inline-error-block', role: 'alert' }, error) : null,
        preview || h('div', { className: 'ymc-trial-guide' },
          h('div', { className: 'ymc-guide-card' }, h('span', { className: 'ymc-guide-no' }, '01'), h('h4', null, '先抽线索'), h('p', null, '从句子里找可用的线索词；停用词、没用的虚词会被滤掉。')),
          h('div', { className: 'ymc-guide-card' }, h('span', { className: 'ymc-guide-no' }, '02'), h('h4', null, '相关度排序与门槛'), h('p', null, '关键词模式看线索命中；本地向量模式看语义相似度，过了门槛才进入候选。')),
          h('div', { className: 'ymc-guide-card' }, h('span', { className: 'ymc-guide-no' }, '03'), h('h4', null, '冷却、配额与名额'), h('p', null, '刚展示过的卡会暂时冷却；豁免卡、同主题都有名额限制。向量模式按相似度取前几张，综合分只展示不参与排序。'))))
    }

    /* ------------------------------------------------------------ 挂念账 */
    function noteStyleTags(item, isWork) {
      const s = item && item.style
      if (!s) return []
      const tags = []
      if (s.anyApplied) tags.push(h(Tag, { key: 'note-style', tone: isWork ? 'blue' : 'amber' }, '文风稿'))
      if (s.stale) tags.push(h(Tag, { key: 'note-stale', tone: 'red' }, '原文兜底'))
      else if (s.hasDraft) tags.push(h(Tag, { key: 'note-draft' }, '有新草稿'))
      return tags
    }

    function PendingLedger({ version, notify, bump }) {
      const modeInfo = useModeStore()
      const isWork = modeInfo.mode === 'work'
      const mode = isWork ? 'work' : 'companion'
      const res = useResource('/pending?mode=' + mode, version)
      const [title, setTitle] = useState('')
      const [body, setBody] = useState('')
      const [clues, setClues] = useState('')
      const [busy, setBusy] = useState(false)
      const [closing, setClosing] = useState(null)
      const [resultText, setResultText] = useState('')
      const [remember, setRemember] = useState(true)
      const [formError, setFormError] = useState('')
      const [titleError, setTitleError] = useState('')
      const [resultError, setResultError] = useState('')
      const addLock = useRef(false)
      const closeLock = useRef(false)
      const pendingRequestId = useRef('')
      async function add(e) {
        if (e && e.preventDefault) e.preventDefault()
        if (addLock.current) return
        setFormError('')
        if (!title.trim()) {
          setTitleError('先写一句还挂着什么。')
          requestAnimationFrame(() => { const el = document.getElementById('ymc-pending-title'); if (el) { el.focus(); if (el.scrollIntoView) el.scrollIntoView({ block: 'center' }) } })
          return
        }
        setTitleError('')
        addLock.current = true
        setBusy(true)
        if (!pendingRequestId.current) pendingRequestId.current = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : (Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10))
        const requestId = pendingRequestId.current
        try {
          const r = await api('/pending/add', { title: title.trim(), body: body.trim(), clues: clues.trim(), requestId })
          pendingRequestId.current = ''
          notify((r && r.message) || '已记进挂念账。'); setTitle(''); setBody(''); setClues(''); bump(); res.reload()
        } catch (err) { setFormError(err.message); notify(err.message, 'error') } finally { addLock.current = false; setBusy(false) }
      }
      function openClose(item) { setClosing(item); setResultText(''); setResultError(''); setRemember(true); setFormError(''); closeLock.current = false }
      async function close() {
        if (closeLock.current) return
        if (!resultText.trim()) {
          setResultError('把结果或下文写一句，才算有始有终。')
          requestAnimationFrame(() => { const el = document.getElementById('ymc-pending-result'); if (el) { el.focus(); if (el.scrollIntoView) el.scrollIntoView({ block: 'center' }) } })
          return
        }
        setResultError(''); setFormError('')
        closeLock.current = true
        setBusy(true)
        try {
          const r = await api('/pending/close', { id: closing.id, result: resultText.trim(), remember })
          setClosing(null); notify((r && r.message) || '结果已回写。'); bump(); res.reload()
        } catch (err) { setFormError(err.message); notify(err.message, 'error'); closeLock.current = false } finally { setBusy(false) }
      }
      if (res.loading && !res.data) return h('div', { className: 'ymc-page' }, h(Loading, { text: '正在翻挂念账…' }))
      if (res.error) return h('div', { className: 'ymc-page' }, h(ErrorBox, { message: res.error, onRetry: res.reload }))
      const open = res.data.open || []; const closed = res.data.closed || []; const pcounts = res.data.counts || { open: open.length, closed: closed.length }
      return h('div', { className: 'ymc-page' },
        h(PageHead, { eyebrow: isWork ? '有始有终的待续清单' : '有始有终的备忘录', title: isWork ? '挂念账 · 工作视角' : '挂念账', desc: isWork ? '同一份原始挂念账；已批准的工作文风稿按工作口吻显示，没有批准稿的条目保留原文。原文不改。' : '当时想问、想说、想接着跟进的，先记在这儿；有了下文，回来补一个结果。已批准的陪伴文风稿会按陪伴口吻显示。' }),
        h('div', { className: 'ymc-stats ymc-stats-3' }, h('div', { className: 'ymc-stat' }, h('b', null, pcounts.open), h('span', null, isWork ? '待续' : '还挂着')), h('div', { className: 'ymc-stat' }, h('b', null, pcounts.closed), h('span', null, isWork ? '已有结论' : '已有下文')), h('div', { className: 'ymc-stat ymc-stat-note' }, h('span', null, isWork ? '工作模式显示工作文风稿；未登记或未批准的条目按原文兜底，原文不改写、不合并、不删减。' : '它不是待办清单，也不是工作台——只是替你把没说完的话留着；文风稿只是换副说法，原文仍在。'))),
        res.data && res.data.styleWarning ? h('div', { className: 'ymc-inline-error ymc-inline-error-block', role: 'alert' }, res.data.styleWarning) : null,
        h('form', { className: 'ymc-panel ymc-pending-add', onSubmit: add },
          h('div', { className: 'ymc-panel-head' }, h('h3', null, isWork ? '登记一件待续事项' : '记一件还挂着的'), h('small', null, isWork ? '写清事项与下一步，结论回来补' : '只写这一件，不用完整背景')),
          h('div', { className: 'ymc-form-grid' },
            h(Field, { label: '挂念', required: true, wide: true, error: titleError }, h('input', { id: 'ymc-pending-title', value: title, onChange: (e) => { pendingRequestId.current = ''; setTitle(e.target.value); if (titleError) setTitleError('') }, maxLength: 300, placeholder: '比如：下次问问他那天后来怎么样了' })),
            h(Field, { label: '补充说明', wide: true }, h('textarea', { id: 'ymc-pending-body', rows: 2, value: body, onChange: (e) => { pendingRequestId.current = ''; setBody(e.target.value) }, placeholder: '可以不填。写清为什么挂着、下次从哪接上。' })),
            h(Field, { label: '线索词', hint: '用逗号分开，可留空' }, h('input', { id: 'ymc-pending-clues', value: clues, onChange: (e) => { pendingRequestId.current = ''; setClues(e.target.value) }, placeholder: '话题，名字' }))),
          formError ? h('div', { className: 'ymc-inline-error', role: 'alert' }, formError) : null,
          h('div', { className: 'ymc-review-actions' }, h(Btn, { kind: 'primary', busy, onClick: add }, isWork ? '记进待续事项' : '记下这一念'))),
        h('div', { className: 'ymc-ledger-cols' },
          h('section', { className: 'ymc-ledger-col' },
            h('div', { className: 'ymc-col-title' }, h('span', { className: 'ymc-col-mark open' }), h('h3', null, isWork ? '待续' : '还挂着'), h('span', { className: 'ymc-count' }, pcounts.open)),
            open.length === 0 ? h('div', { className: 'ymc-panel' }, h(Empty, { mark: '空', title: isWork ? '没有待续事项' : '没有还挂着的事', text: isWork ? '当前账本里没有待补结论的事项。' : '心里没有悬着的话，也是件轻松事。' })) : open.map((item) => h('article', { key: item.id, className: 'ymc-pending-card open ymc-panel' },
              h('div', { className: 'ymc-pending-top' }, h('h4', null, item.title), h('time', null, fmtDate(item.openedAt || item.createdAt || item.at))),
              item.body ? h('p', null, item.body) : null,
              h('div', { className: 'ymc-pending-foot' }, h('div', { className: 'ymc-tags' }, noteStyleTags(item, isWork), (item.clues || []).map((x) => h('span', { key: x, className: 'ymc-clue' }, x))), h(Btn, { kind: 'secondary', small: true, onClick: () => openClose(item) }, isWork ? '补写结论' : '补一段结果'))))),
          h('section', { className: 'ymc-ledger-col' },
            h('div', { className: 'ymc-col-title' }, h('span', { className: 'ymc-col-mark closed' }), h('h3', null, isWork ? '已有结论' : '已有下文'), h('span', { className: 'ymc-count' }, pcounts.closed)),
            closed.length === 0 ? h('div', { className: 'ymc-panel' }, h(Empty, { mark: '待', title: isWork ? '还没有已结事项' : '还没有写下文的挂念', text: '了结后会收在这里，留着当时的结果。' })) : closed.slice().reverse().map((item) => h('article', { key: item.id + (item.closedAt || ''), className: 'ymc-pending-card closed ymc-panel' },
              h('div', { className: 'ymc-pending-top' }, h('h4', null, item.title), h(Tag, { tone: 'green' }, isWork ? '已结' : '已了结')),
              item.body ? h('p', { className: 'ymc-muted-line' }, item.body) : null,
              h('div', { className: 'ymc-outcome' }, h('small', null, '下文 · ' + fmtDate(item.closedAt || item.updatedAt)), h('p', null, item.result || '（未填结果）')),
              h('div', { className: 'ymc-pending-foot' }, noteStyleTags(item, isWork), h('small', null, item.candidateId ? '已沉淀候选卡 · ' + item.candidateId : '未沉淀候选卡')))))),
        closing ? h(Dialog, { title: isWork ? '补写这件事的结论' : '给这件事补个下文', subtitle: closing.title, onClose: () => { if (!busy) setClosing(null) }, busy },
          h(Field, { label: isWork ? '结果 / 结论' : '结果 / 下文', required: true, error: resultError }, h('textarea', { id: 'ymc-pending-result', rows: 5, value: resultText, onChange: (e) => { setResultText(e.target.value); if (resultError) setResultError('') }, placeholder: isWork ? '结论是什么？下一步是什么？' : '后来怎么样了？问过了吗？从哪接上了？' })),
          h('label', { className: 'ymc-check ymc-remember' }, h('input', { type: 'checkbox', checked: remember, onChange: (e) => setRemember(e.target.checked) }), '同时沉淀成一张候选卡，等之后复核要不要长期留'),
          formError ? h('div', { className: 'ymc-inline-error', role: 'alert' }, formError) : null,
          h('div', { className: 'ymc-dialog-actions' }, h(Btn, { kind: 'secondary', disabled: busy, onClick: () => setClosing(null) }, isWork ? '先不写' : '还没结束'), h(Btn, { kind: 'primary', busy, onClick: close }, isWork ? '回写结论' : '回写结果'))) : null)
    }

    /* ------------------------------------------------------------ 运行与设置 */
    const GROUP_META = [
      ['control', '核心开关与节奏', '自动整理、自动召回，以及什么时候来提醒你复核。'],
      ['recall', '召回偏好', '每次想起多少、门槛多高、最多占用几个名额。'],
      ['weight', '权重与遗忘', '被用到时加分，长时间没用同样会慢慢沉下去。'],
      ['advanced', '高级与维护', '启动时的索引、备份，以及前置召回规则。'],
    ]
    const FRIENDLY = {
      autoOrganize: ['自动整理', '定时做晚间初筛和日维护；沉默够久且还有候选时，提醒复核。'],
      autoRecall: ['每轮自动预召回', '每次正式回复前，自动想起相关长期卡并放进上下文。'],
      reviewGapHours: ['间隔复核阈值（小时）', '距上一条真人消息这么久、且还有候选等我复核时，自动唤起一次。沉默更久也照常提醒，不设上限；0 为关闭。'],
      eveningHour: ['晚间初筛时间（点）', '每晚到这个小时后 30 分钟做当天初筛，例如 22 → 22:30。'],
    }
    function rowTitle(row) { return (FRIENDLY[row.key] && FRIENDLY[row.key][0]) || row.label }
    function rowDesc(row) { return (FRIENDLY[row.key] && FRIENDLY[row.key][1]) || row.desc }
    function fmtSetting(v) { return typeof v === 'boolean' ? (v ? '开' : '关') : String(v) }

    function Operations({ version, notify, bump, active = true }) {
      const status = useResource('/status', version)
      const settings = useResource('/settings', version)
      const [view, setView] = useState('status')
      const [busyKey, setBusyKey] = useState('')
      const [drafts, setDrafts] = useState({})
      const [actionBusy, setActionBusy] = useState('')
      const [backupLabel, setBackupLabel] = useState('')
      const [confirmReset, setConfirmReset] = useState(false)
      const [actionError, setActionError] = useState('')
      const [refreshedAt, setRefreshedAt] = useState('')
      const dirtyDrafts = useRef({})
      const actionLock = useRef(false)
      const draftsRef = useRef({})
      useEffect(() => { if (status.data) setRefreshedAt(new Date().toISOString()) }, [status.data])
      useEffect(() => {
        if (!active || view !== 'status') return undefined
        const t = setInterval(() => { status.reload(); settings.reload() }, 30000)
        return () => clearInterval(t)
      }, [view, active])
      useEffect(() => {
        if (settings.data) {
          const next = {}
          settings.data.rows.forEach((r) => {
            const server = String(r.value)
            const draft = draftsRef.current[r.key]
            const stillDirty = !!dirtyDrafts.current[r.key] && draft !== undefined && String(draft).trim() !== server
            if (stillDirty) next[r.key] = draft
            else { delete dirtyDrafts.current[r.key]; next[r.key] = server }
          })
          draftsRef.current = next
          setDrafts(next)
        }
      }, [settings.data])
      function changeDraft(key, value) {
        const row = ((settings.data && settings.data.rows) || []).find((r) => r.key === key)
        const server = row ? String(row.value) : ''
        if (String(value).trim() === server) delete dirtyDrafts.current[key]
        else dirtyDrafts.current[key] = true
        const next = { ...draftsRef.current, [key]: value }
        draftsRef.current = next
        setDrafts(next)
      }
      async function commit(row, value) {
        setBusyKey(row.key); setActionError('')
        try {
          const r = await api('/settings/set', { key: row.key, value })
          delete dirtyDrafts.current[row.key]
          notify((r && r.message) || '设置已保存。'); bump(); settings.reload()
        } catch (e) { setActionError(e.message); notify(e.message, 'error') } finally { setBusyKey('') }
      }
      async function resetOne(row) {
        setBusyKey(row.key); setActionError('')
        try {
          const r = await api('/settings/reset-one', { key: row.key })
          delete dirtyDrafts.current[row.key]
          notify((r && r.message) || '已恢复默认。'); bump(); settings.reload()
        } catch (e) { setActionError(e.message); notify(e.message, 'error') } finally { setBusyKey('') }
      }
      async function resetAll() {
        setBusyKey('__all'); setActionError('')
        try {
          const r = await api('/settings/reset-all', {})
          dirtyDrafts.current = {}; draftsRef.current = {}
          setConfirmReset(false); notify((r && r.message) || '已清空覆盖项。'); bump(); settings.reload()
        } catch (e) { setActionError(e.message); notify(e.message, 'error') } finally { setBusyKey(''); setConfirmReset(false) }
      }
      async function runAction(name, body) {
        if (actionLock.current) return
        const endpoints = { backup: '/actions/backup', 'screen-now': '/actions/screen-now', rebuild: '/actions/rebuild-index' }
        const endpoint = endpoints[name]
        if (!endpoint) { setActionError('不认识的维护动作：' + name); return }
        actionLock.current = true
        setActionBusy(name); setActionError('')
        try {
          const r = await api(endpoint, body || {})
          notify((r && r.message) || '完成。'); if (name === 'backup') setBackupLabel(''); bump(); status.reload()
        } catch (e) { setActionError(e.message); notify(e.message, 'error') } finally { actionLock.current = false; setActionBusy('') }
      }
      if (status.loading && !status.data && !settings.data) return h('div', { className: 'ymc-page' }, h(Loading, { text: '正在查看运行状态…' }))
      if (status.error && !status.data) return h('div', { className: 'ymc-page' }, h(ErrorBox, { message: status.error, onRetry: status.reload }))
      if (settings.error && !settings.data) return h('div', { className: 'ymc-page' }, h(ErrorBox, { message: settings.error, onRetry: settings.reload }))
      const s = status.data || {}; const auto = (s && s.automation) || {}; const counts = (s && s.counts) || {}; const state = auto.state || {}
      const settingRows = (settings.data && settings.data.rows) || []
      const overrideKeys = Object.keys((settings.data && settings.data.overrides) || {})
      return h('div', { className: 'ymc-page' },
        h(PageHead, { eyebrow: '仪表与设置', title: '运行与设置', desc: '先看它现在好不好、在等什么；需要时再调常用设置，不必记参数名。' },
          h('div', { className: 'ymc-segment ymc-segment' },
            h('button', { type: 'button', className: view === 'status' ? 'on' : '', 'aria-pressed': view === 'status', onClick: () => setView('status') }, '运行状态'),
            h('button', { type: 'button', className: view === 'settings' ? 'on' : '', 'aria-pressed': view === 'settings', onClick: () => setView('settings') }, '设置' + (overrideKeys.length ? ' · ' + overrideKeys.length : '')))),
        actionError ? h('div', { className: 'ymc-inline-error ymc-inline-error-block', role: 'alert' }, actionError) : null,
        view === 'status' ? h(StatusView, { s, auto, counts, state, refreshedAt, backupLabel, setBackupLabel, actionBusy, runAction, version, notify, bump }) : h(SettingsView, { rows: settingRows, overrideKeys, drafts, onDraftChange: changeDraft, busyKey, commit, resetOne, setConfirmReset, data: settings.data }),
        confirmReset ? h(Dialog, { title: '恢复全部初始设置？', subtitle: '会清空 ' + overrideKeys.length + ' 个覆盖项：' + (overrideKeys.join('、') || '无'), onClose: () => { if (!busyKey) setConfirmReset(false) }, busy: busyKey === '__all' },
          h('p', { className: 'ymc-dialog-copy' }, '只清空 config.json 里的覆盖项，不改插件初始配置，也不删卡片或账本。当前单独调过的间隔复核等设置都会回到初始值。'),
          h('div', { className: 'ymc-dialog-actions' }, h(Btn, { kind: 'secondary', disabled: busyKey === '__all', onClick: () => setConfirmReset(false) }, '先不改'), h(Btn, { kind: 'danger', busy: busyKey === '__all', onClick: resetAll }, '清空覆盖项并恢复初始'))) : null)
    }

    function JournalRecent() {
      const modeInfo = useModeStore()
      const isWork = modeInfo.mode === 'work'
      const mode = isWork ? 'work' : 'companion'
      const res = useResource('/journal?limit=5&mode=' + mode, 0)
      const days = (res.data && res.data.days) || []
      return h('section', { className: 'ymc-panel ymc-events-panel ymc-journal-panel' },
        h('div', { className: 'ymc-panel-head' }, h('h3', null, '小账本 · ' + (isWork ? '工作视角' : '陪伴视角')), h('small', null, '最近 ' + days.length + ' 天 · 已批准文风稿按当前模式显示，未批准条目读原文')),
        h('p', { className: 'ymc-muted-line' }, isWork ? '工作模式：按天、按时间读账本；已批准的工作文风稿按工作口吻显示，未批准条目保留原文；不合并、不改事实。' : '陪伴模式：按原来的天读账本；已批准的陪伴文风稿按陪伴口吻显示，未批准条目保留原文。'),
        res.data && res.data.styleWarning ? h('div', { className: 'ymc-inline-error ymc-inline-error-block', role: 'alert' }, res.data.styleWarning) : null,
        res.loading && !res.data ? h('p', { className: 'ymc-muted-line' }, '正在翻小账本…') : null,
        res.error ? h('div', { className: 'ymc-form-error', role: 'alert' }, '小账本暂时没取出来：' + res.error) : null,
        !res.loading && !res.error && !days.length ? h('p', { className: 'ymc-muted-line' }, '还没有小账本记录。') : null,
        days.length ? h('div', { className: 'ymc-journal-days' }, days.map((d) => h('article', { key: d.day, className: 'ymc-journal-day' },
          h('h4', null, d.day),
          Array.isArray(d.entries) ? d.entries.map((e) => h('p', { key: e.index, className: 'ymc-journal-line' }, (e.prefix || '') + (e.text || e.raw || ''), e.style && e.style.applied ? h(Tag, { tone: isWork ? 'blue' : 'amber' }, '文风稿') : (e.style && e.style.stale ? h(Tag, { tone: 'red' }, '原文兜底') : null))) : (d.markdown || '').split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#')).map((l, i) => h('p', { key: i, className: 'ymc-journal-line' }, l.replace(/^- /, '')))))) : null,
        h('div', { className: 'ymc-style-editor-actions' }, h(Btn, { kind: 'secondary', small: true, onClick: () => res.reload(), disabled: res.loading }, res.loading ? '正在读…' : '刷新小账本')))
    }

    function StatusView({ s, auto, counts, state, refreshedAt, backupLabel, setBackupLabel, actionBusy, runAction, version, notify, bump }) {
      const modeInfo = useModeStore()
      const isWork = modeInfo.mode === 'work'
      const recentEvents = auto.events || []
      const schemaOk = s.schemaVersion === s.expectedSchemaVersion
      const organize = auto.autoOrganize === true
      const recall = auto.autoRecall === true
      const hasError = !!auto.lastError
      const healthy = schemaOk && !hasError && organize && recall
      const paused = !organize && !recall
      const healthTitle = !schemaOk ? '记忆核心版本不一致，需要看看' : hasError ? '记忆核心最近报过错，需要看一眼' : paused ? '自动功能都关着，记忆核心在等你手动使用' : (!organize || !recall) ? '记忆核心部分自动功能已关闭' : '记忆核心正在运行'
      const healthPill = paused && schemaOk && !hasError ? '已暂停' : (!organize || !recall) && schemaOk && !hasError ? '部分关闭' : healthy ? '运行正常' : '需要留意'
      const healthDesc = !schemaOk ? '页面预期版本和当前数据版本不一致，先检查重载后的插件版本，详情见下方。' : hasError ? '最近一次自动动作报过错，错误详情见下方；后续成功运行会清除瞬时错误。' : paused ? '自动整理和自动预召回都已关闭，数据仍可手动查看和复核。' : (!organize || !recall) ? '仍有自动功能在运行，但' + (!organize ? '自动整理已关闭' : '自动预召回已关闭') + '。下面的状态会分别标明。' : '数据根、定时检查和自动召回都已接上。关掉 DSH 时定时任务不会在后台跑，下次打开再继续。'
      const gapText = Number(auto.reviewGapHours) > 0 ? '沉默超过 ' + auto.reviewGapHours + ' 小时且有候选时复核' : '间隔复核已关闭'
      return h(React.Fragment, null,
        h('section', { className: 'ymc-health ymc-panel' + (healthy ? '' : ' warn') },
          h('div', { className: 'ymc-health-icon' }, h('span', { className: 'ymc-pulse' }), '忆'),
          h('div', { className: 'ymc-health-main' }, h('h3', null, healthTitle), h('p', null, healthDesc), h('p', null, '页面状态更新于 ' + fmtDate(refreshedAt, true) + '，停留在本页时每 30 秒自动刷新。')),
          h('span', { className: 'ymc-health-pill' }, healthPill)),
        h('div', { className: 'ymc-stats ymc-stats-6' },
          h('div', { className: 'ymc-stat ymc-stat-click' }, h('b', null, counts.active ?? '—'), h('span', null, '在架长期卡'), h('small', null, '记忆卡 ' + (counts.anchors ?? 0) + ' · 知识 ' + (counts.knowledge ?? 0) + ' · schema v' + (s.schemaVersion ?? '—'))),
          h('div', { className: 'ymc-stat' }, h('b', null, counts.pendingReview ?? '—'), h('span', null, '待复核候选'), h('small', null, '只在你回来复核时处理')),
          h('div', { className: 'ymc-stat' }, h('b', null, counts.pendingOpen ?? '—'), h('span', null, '还挂着的挂念'), h('small', null, '有下文后会收进挂念账')),
          h('div', { className: 'ymc-stat' }, h('b', null, counts.journalDays ?? '—'), h('span', null, '天小账本'), h('small', null, '按天追加；已批准文风稿按当前模式显示')),
          h('div', { className: 'ymc-stat' }, h('b', null, counts.candidates ?? '—'), h('span', null, '累计候选卡'), h('small', null, '待定 ' + (counts.candidatesOpen ?? 0) + ' 张'))),
        h('div', { className: 'ymc-ops-grid' },
          h('section', { className: 'ymc-panel' },
            h('div', { className: 'ymc-panel-head' }, h('h3', null, '自动化'), h('small', null, '在 DSH 运行期间执行')),
            h('div', { className: 'ymc-auto-list' },
              h('div', { className: 'ymc-auto-row' }, h('span', { className: 'ymc-led ' + (auto.autoOrganize ? 'on' : 'off') }), h('div', null, h('strong', null, '自动整理'), h('p', null, auto.autoOrganize ? '开 · 每晚 ' + auto.eveningHour + ':30 初筛；' + gapText : '关 · 不会自动初筛或提醒复核')),
              h('div', { className: 'ymc-auto-row' }, h('span', { className: 'ymc-led ' + (auto.autoRecall ? 'on' : 'off') }), h('div', null, h('strong', null, '自动预召回'), h('p', null, auto.autoRecall ? '开 · 每轮回复前最多取回 ' + auto.recallTopK + ' 张长期卡' : '关 · 每轮不会自动注入长期记忆')))),
            h('div', { className: 'ymc-next-box' }, h('div', { className: 'ymc-next-title' }, '下一次复核提醒'), h('p', null, (auto.gap && auto.gap.reason) || '等待运行信息…'),
              auto.gap && auto.gap.eligibleAt ? h('small', null, '最早可提醒时间：' + fmtDate(auto.gap.eligibleAt) + (auto.gap.ready ? '（已到时间）' : '')) : null,
              auto.gap && auto.gap.enabled && (counts.pendingReview || 0) > 0 && !auto.gap.alreadyWoke ? h('small', null, '前提：DSH 正在运行、主对话可用；每分钟检查一次。') : null)),
          h('section', { className: 'ymc-panel' },
            h('div', { className: 'ymc-panel-head' }, h('h3', null, '最近一次运行'), h('small', null, '时间按本机时区显示')),
            h('dl', { className: 'ymc-run-list' },
              h('div', null, h('dt', null, '最近一次自动预召回'), h('dd', null, fmtDate(auto.lastAutoRecallAt, true), auto.lastAutoRecallHits !== null && auto.lastAutoRecallHits !== undefined ? h('small', null, '取回 ' + valText(auto.lastAutoRecallHits) + ' 张') : null)),
              h('div', null, h('dt', null, '最近一次定时整理'), h('dd', null, fmtDate(auto.lastRoutineAt || state.lastRunAt, true), (auto.lastRoutineActions || []).length ? h('small', null, routineActionText(auto.lastRoutineActions)) : null)),
              h('div', null, h('dt', null, '最近一次真人对话'), h('dd', null, fmtDate(state.lastConversationAt, true))),
              h('div', null, h('dt', null, '上次间隔复核唤醒'), h('dd', null, fmtDate(state.lastGapWakeAt, true))),
              h('div', null, h('dt', null, '上次初筛 / 日维护'), h('dd', null, (state.lastEveningDay || '—') + ' / ' + (state.lastMaintenanceDay || '—'))),
              auto.lastError ? h('div', { className: 'ymc-run-error' }, h('dt', null, '最近报错'), h('dd', null, auto.lastError.message || valText(auto.lastError), auto.lastError.at ? h('small', null, ' · ' + fmtDate(auto.lastError.at, true)) : null)) : null),
            h('div', { className: 'ymc-root-line' }, h('span', null, '数据根'), h('code', null, s.dataRoot || '—')),
            h('small', { className: 'ymc-muted-line' }, '配置覆盖文件：' + ((s.config && s.config.path) || '—'))),
          h('section', { className: 'ymc-panel' },
            h('div', { className: 'ymc-panel-head' }, h('h3', null, '维护动作'), h('small', null, '只动新库')),
            h('div', { className: 'ymc-action-row' }, h('label', { htmlFor: 'ymc-backup-label' }, '备份备注'), h('input', { id: 'ymc-backup-label', value: backupLabel, maxLength: 40, placeholder: '可不填，例如：改前端之前', onChange: (e) => setBackupLabel(e.target.value) }), h(Btn, { kind: 'primary', busy: actionBusy === 'backup', onClick: () => runAction('backup', { label: backupLabel }) }, '立即备份新库')),
            h('p', { className: 'ymc-muted-line' }, '备份只读当前 E 盘新库，把新快照放进库内 backups；只增不删，不覆盖旧备份，也不会碰工作区里的日常镜像。'),
            h('div', { className: 'ymc-action-sep' }),
            h('div', { className: 'ymc-action-row ymc-action-inline' }, h('div', null, h('strong', null, '手动初筛'), h('p', { className: 'ymc-muted-line' }, '现在替今天做一次初筛：只读当天小账本和候选，提名今天的、带过往期的，不改长期卡、不自动转正；同一天只登记一次，不会重复写日志。')), h(Btn, { kind: 'secondary', busy: actionBusy === 'screen-now', onClick: () => runAction('screen-now') }, '手动初筛')),
            h('div', { className: 'ymc-action-sep' }),
            h('div', { className: 'ymc-action-row ymc-action-inline' }, h('div', null, h('strong', null, '重建派生索引'), h('p', { className: 'ymc-muted-line' }, '按现有卡片重算主题簇与线索索引；不改原文，不转正也不删除任何卡。')), h(Btn, { kind: 'secondary', busy: actionBusy === 'rebuild', onClick: () => runAction('rebuild') }, '重建索引'))),
          h(BackupManager, { version, notify, bump }),
          h(JournalRecent),
          h('section', { className: 'ymc-panel ymc-events-panel' },
            h('div', { className: 'ymc-panel-head' }, h('h3', null, '最近自动事件'), h('small', null, recentEvents.length ? '保留最近 ' + recentEvents.length + ' 条 · 新的在前 · 重启后仍在' : '重启后仍在')),
            recentEvents.length === 0 ? h('p', { className: 'ymc-muted-line' }, '还没有自动事件。发生自动召回、定时整理、心跳冒泡或手动初筛后会记在这里，重开客户端也还能查到。') : h('div', { className: 'ymc-event-list' }, recentEvents.map((ev, i) => h('div', { key: (ev.at || '') + i, className: 'ymc-event' }, h('span', { className: 'ymc-event-dot' }), h('div', null, h('strong', null, eventLabel(ev.type || ev.kind || ev.action)), h('small', null, fmtDate(ev.at || ev.time, true)), eventDetail(ev) ? h('p', null, eventDetail(ev)) : null))))))))
    }

    function fmtBytes(n) {
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '—'
      if (n < 1024) return n + ' B'
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
      return (n / 1024 / 1024).toFixed(2) + ' MB'
    }

    function BackupManager({ version, notify, bump }) {
      const res = useResource('/backups', version)
      const [verifying, setVerifying] = useState('')
      const [checks, setChecks] = useState({})
      const [target, setTarget] = useState('')
      const [phrase, setPhrase] = useState('')
      const [restoreBusy, setRestoreBusy] = useState(false)
      const [restoreError, setRestoreError] = useState('')
      const restoreLock = useRef(false)
      const rows = (res.data && Array.isArray(res.data.backups)) ? res.data.backups : []
      const canRestore = phrase.trim() === '恢复' && !!target && !restoreBusy

      async function verify(name) {
        if (verifying || restoreBusy) return
        setVerifying(name)
        setChecks((prev) => ({ ...prev, [name]: { busy: true } }))
        try {
          const r = await api('/actions/verify-backup', { name })
          setChecks((prev) => ({ ...prev, [name]: { busy: false, ok: !!r.ok, message: r.message || '', checkedHashes: r.checkedHashes || 0, legacy: !!r.legacy, issues: r.issues || [] } }))
          notify(r.message || '校验完成。', r.ok ? 'ok' : 'error')
        } catch (e) {
          setChecks((prev) => ({ ...prev, [name]: { busy: false, ok: false, error: e.message } }))
          notify(e.message, 'error')
        } finally { setVerifying('') }
      }

      function askRestore(name) {
        setTarget(name); setPhrase(''); setRestoreError('')
      }
      function closeRestore() {
        if (restoreBusy) return
        setTarget(''); setRestoreError('')
      }
      async function doRestore() {
        if (restoreLock.current || !canRestore) return
        restoreLock.current = true
        setRestoreBusy(true); setRestoreError('')
        try {
          const r = await api('/actions/restore-backup', { name: target, confirm: '恢复' })
          setTarget(''); setPhrase('')
          notify(r.message || '已从备份恢复。')
          bump()
        } catch (e) {
          setRestoreError(e.message)
          notify('恢复没有完成：' + e.message, 'error')
          res.reload()
        } finally { restoreLock.current = false; setRestoreBusy(false) }
      }

      let listBody
      if (res.loading && !res.data) listBody = h('p', { className: 'ymc-muted-line' }, '正在数 backups 里的快照…')
      else if (res.error && !res.data) listBody = h('div', { className: 'ymc-backup-loaderror', role: 'alert' }, h('span', null, res.error), h(Btn, { kind: 'secondary', small: true, onClick: res.reload }, '重试'))
      else if (!rows.length) listBody = h('p', { className: 'ymc-muted-line' }, 'backups 里还没有快照。点上面「立即备份新库」，或等自动备份落一份，就会列在这里。')
      else listBody = h('div', { className: 'ymc-backup-list' }, rows.map((b) => {
        const v = checks[b.name]
        const badVerify = !!(v && (v.error || v.ok === false))
        const resultText = v && !v.busy ? (v.error || v.message || '') : ''
        return h('div', { key: b.name, className: 'ymc-backup-row' + ((b.error || badVerify) ? ' warn' : '') },
          h('div', { className: 'ymc-backup-main' },
            h('div', { className: 'ymc-backup-title' }, h('strong', null, b.label ? b.label : '未命名快照'), h('small', null, fmtDate(b.createdAt, true))),
            h('code', { className: 'ymc-backup-name' }, b.name),
            h('small', { className: 'ymc-backup-meta' }, (b.files === null || b.files === undefined ? '文件数未知' : b.files + ' 个文件') + ' · ' + fmtBytes(b.bytes) + ' · ' + (b.legacy ? '旧快照（无 sha256 指纹，仅核对存在与大小）' : b.hasHashes ? '带 sha256 指纹' : '无哈希指纹')),
            b.error ? h('p', { className: 'ymc-backup-warn', role: 'alert' }, '快照自检有问题：' + b.error) : null,
            v && v.busy ? h('p', { className: 'ymc-backup-result' }, '正在逐文件核对内容指纹…') : null,
            resultText ? h('p', { className: 'ymc-backup-result' + (badVerify ? ' bad' : ' good'), role: 'status' }, resultText, v && v.ok && v.checkedHashes ? '（应核 ' + v.checkedHashes + ' 个指纹）' : '') : null),
          h('div', { className: 'ymc-backup-actions' },
            h(Btn, { kind: 'secondary', small: true, busy: verifying === b.name, disabled: restoreBusy || (!!verifying && verifying !== b.name), onClick: () => verify(b.name) }, '校验指纹'),
            h(Btn, { kind: 'danger', small: true, disabled: restoreBusy || !!verifying || !!b.error, onClick: () => askRestore(b.name), title: '会把整个记忆库恢复到这份快照' }, '从此快照恢复…')))
      }))

      return h(React.Fragment, null,
        h('section', { className: 'ymc-panel ymc-backups-panel' },
          h('div', { className: 'ymc-panel-head' }, h('h3', null, '备份列表'), h('small', null, rows.length ? '共 ' + rows.length + ' 份 · 新的在前 · 只增不删' : '只增不删')),
          h('p', { className: 'ymc-muted-line ymc-backup-intro' }, '每一份都可以先「校验指纹」，再决定要不要恢复。旧的 rc.5 之前快照没有 sha256 指纹，只能核对文件存在与大小，会单独标出来。'),
          listBody),
        target ? h(Dialog, { title: '把整个记忆库恢复到这份快照？', subtitle: '快照：' + target, onClose: closeRestore, busy: restoreBusy, wide: true },
          h('div', { className: 'ymc-restore-danger' },
            h('strong', null, '这不是只撤回一张卡，是整库回退。'),
            h('p', null, '恢复后，长期卡、候选、挂念账、小账本、派生索引、权重与配置都会回到这份快照当时的样子；快照之后新增的业务文件会被移走，快照之后改过的内容会被覆盖。'),
            h('p', null, '动手前会自动先留一份名叫「恢复前自动」的安全备份，backups 里的旧快照一份不删，工作区里的日常镜像也不碰。万一恢复后复核不一致，程序会尝试自动回滚。')),
          h('div', { className: 'ymc-restore-confirm' },
            h('label', { htmlFor: 'ymc-restore-confirm-input' }, '请手动输入「恢复」两个字，确认你知道这是整库回退：'),
            h('input', { id: 'ymc-restore-confirm-input', type: 'text', value: phrase, placeholder: '恢复', autoComplete: 'off', disabled: restoreBusy, onChange: (e) => setPhrase(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter') doRestore() } })),
          restoreError ? h('div', { className: 'ymc-inline-error ymc-inline-error-block', role: 'alert' }, restoreError) : null,
          h('p', { className: 'ymc-muted-line' }, restoreBusy ? '正在留安全备份并逐文件恢复，别关客户端…' : '确认之前，当前记忆库一个字都不会动。'),
          h('div', { className: 'ymc-dialog-actions' },
            h(Btn, { kind: 'secondary', disabled: restoreBusy, onClick: closeRestore }, '先不恢复'),
            h(Btn, { kind: 'danger', busy: restoreBusy, disabled: !canRestore, onClick: doRestore }, '确认整库恢复'))) : null)
    }

    function SettingsView({ rows, overrideKeys, drafts, onDraftChange, busyKey, commit, resetOne, setConfirmReset, data }) {
      const overrides = (data && data.overrides) || {}
      function renderRow(row) {
        const overridden = Object.prototype.hasOwnProperty.call(overrides, row.key)
        const busy = busyKey === row.key
        if (row.kind === 'enum') {
          const labels = { keyword: '关键词（keyword）', vector: '本地向量（vector）' }
          return h('div', { key: row.key, className: 'ymc-setting-row' + (overridden || row.changed ? ' changed' : '') },
            h('div', { className: 'ymc-setting-text' }, h('div', { className: 'ymc-setting-title' }, h('strong', null, rowTitle(row)), overridden ? h(Tag, { tone: 'amber' }, '已调') : null), h('p', null, rowDesc(row)), h('small', null, '可选 ' + (row.options || []).join(' / ') + ' · 初始 ' + fmtSetting(row.base))),
            h('div', { className: 'ymc-setting-ctl' }, overridden ? h('button', { type: 'button', className: 'ymc-link ymc-link-small', disabled: busy, onClick: () => resetOne(row) }, '恢复默认') : null,
              h('select', { 'aria-label': rowTitle(row), value: String(row.value), disabled: busy, onChange: (e) => commit(row, e.target.value) }, (row.options || []).map((o) => h('option', { key: o, value: o }, labels[o] || o)))))
        }
        if (row.kind === 'bool') {
          return h('div', { key: row.key, className: 'ymc-setting-row' + (overridden || row.changed ? ' changed' : '') },
            h('div', { className: 'ymc-setting-text' }, h('div', { className: 'ymc-setting-title' }, h('strong', null, rowTitle(row)), overridden ? h(Tag, { tone: 'amber' }, '已调') : null), h('p', null, rowDesc(row)), h('small', null, '初始：' + fmtSetting(row.base))),
            h('div', { className: 'ymc-setting-ctl' }, overridden ? h('button', { type: 'button', className: 'ymc-link ymc-link-small', disabled: busy, onClick: () => resetOne(row) }, '恢复默认') : null,
              h('button', { type: 'button', role: 'switch', 'aria-checked': row.value, 'aria-label': rowTitle(row), disabled: busy, className: 'ymc-switch' + (row.value ? ' on' : ''), onClick: () => commit(row, !row.value) }, h('span', null))))
        }
        const raw = drafts[row.key] !== undefined ? drafts[row.key] : String(row.value)
        const dirty = raw.trim() !== String(row.value)
        return h('div', { key: row.key, className: 'ymc-setting-row' + (overridden || row.changed ? ' changed' : '') },
          h('div', { className: 'ymc-setting-text' }, h('div', { className: 'ymc-setting-title' }, h('strong', null, rowTitle(row)), overridden ? h(Tag, { tone: 'amber' }, '已调') : null), h('p', null, rowDesc(row)), h('small', null, '范围 ' + row.min + ' ~ ' + row.max + ' · 初始 ' + fmtSetting(row.base))),
          h('div', { className: 'ymc-setting-ctl' },
            overridden ? h('button', { type: 'button', className: 'ymc-link ymc-link-small', disabled: busy, onClick: () => resetOne(row) }, '恢复默认') : null,
            h('div', { className: 'ymc-number-wrap' }, h('input', { type: 'number', value: raw, min: row.min, max: row.max, step: row.kind === 'int' ? 1 : 'any', 'aria-label': rowTitle(row), disabled: busy, onChange: (e) => onDraftChange(row.key, e.target.value) }), h('span', null, row.key === 'reviewGapHours' ? '小时' : row.key === 'eveningHour' ? '点' : row.key === 'recallCooldownMinutes' ? '分钟' : row.key === 'decayDays' || row.key === 'demoteDays' ? '天' : '')),
            h(Btn, { kind: dirty ? 'primary' : 'secondary', small: true, disabled: !dirty || busy, onClick: () => commit(row, raw.trim()) }, '保存')))
      }
      const commonRows = rows.filter((r) => FRIENDLY[r.key])
      const foldedRows = rows.filter((r) => !FRIENDLY[r.key])
      return h(React.Fragment, null,
        h('div', { className: 'ymc-settings-banner' }, h('div', null, h('strong', null, '当前有 ' + overrideKeys.length + ' 个覆盖项'), h('span', null, overrideKeys.length ? '：' + overrideKeys.join('、') : ' · 全部沿用插件初始值')), h('small', null, '改动只写当前这份记忆库的配置覆盖，不改插件初始文件。这里每改一项只刷新那一行；其他还没保存的输入不会被覆盖。')),
        h('section', { className: 'ymc-settings-group' },
          h('div', { className: 'ymc-settings-grouphead' }, h('h3', null, '常用设置'), h('p', null, '最常调的四项放在这里。其余按组收在下面，需要时再展开。')),
          h('div', { className: 'ymc-panel ymc-settings-list' }, commonRows.map(renderRow))),
        GROUP_META.map(([groupKey, title, hint]) => {
          const list = foldedRows.filter((r) => r.group === groupKey)
          if (!list.length) return null
          const changedInGroup = list.filter((r) => Object.prototype.hasOwnProperty.call(overrides, r.key)).length
          return h('details', { key: groupKey, className: 'ymc-settings-group ymc-settings-fold' },
            h('summary', null, h('span', { className: 'ymc-fold-title' }, title), h('small', null, list.length + ' 项' + (changedInGroup ? ' · 已调 ' + changedInGroup + ' 项' : '') + ' · 展开 / 收起'), h('p', null, hint)),
            h('div', { className: 'ymc-panel ymc-settings-list' }, list.map(renderRow)))
        }),
        h('div', { className: 'ymc-settings-foot' }, h('div', null, h('strong', null, '想全部退回初始值？'), h('p', null, '只清空覆盖项，不删卡、不删账本；也可以逐项“恢复默认”。当前单独调过的间隔复核等设置都会回到初始值。')), h(Btn, { kind: 'danger', disabled: overrideKeys.length === 0, onClick: () => setConfirmReset(true) }, '恢复全部初始设置')))
    }

    /* ------------------------------------------------------------ 壳与样式 */
    const CSS = `
    .ymc-root{--ymc-bg:var(--dsw-alias-bg-base,#f6f3ec);--ymc-panel:var(--dsw-alias-bg-layer-1,#fffdf8);--ymc-panel2:var(--dsw-alias-bg-layer-2,#f5f0e6);--ymc-ink:var(--dsw-alias-label-primary,#27231e);--ymc-dim:var(--dsw-alias-label-primary-dimmed,#766d61);--ymc-line:var(--dsw-alias-border-l2,rgba(120,100,70,.20));--ymc-line-soft:var(--dsw-alias-border-l1,rgba(120,100,70,.12));--ymc-accent:var(--dsw-alias-brand-primary,#95703a);--ymc-accent-ink:var(--dsw-alias-brand-text,#75542a);--ymc-on:var(--dsw-alias-label-on-color,#fffaf0);--ymc-ok:var(--dsw-alias-state-success-primary,#2f8f61);--ymc-warn:var(--dsw-alias-state-warn-primary,#b27619);--ymc-danger:var(--dsw-alias-state-error-primary,#b8433b);--ymc-blue:var(--dsw-alias-state-business-primary,#426c9b);--ymc-shadow:0 12px 34px rgba(38,28,12,.13);height:100%;overflow:auto;scrollbar-gutter:stable;background:var(--ymc-bg);color:var(--ymc-ink);font-family:var(--dsw-font-family,var(--dsh-font-family-text,system-ui,sans-serif));padding-top:var(--dsh-frame-top-clearance,0px);box-sizing:border-box;scrollbar-color:var(--dsw-alias-scrollbar-bg-l1,var(--ymc-line)) transparent;position:relative}
    .ymc-root *{box-sizing:border-box}.ymc-root button,.ymc-root input,.ymc-root textarea,.ymc-root select{font:inherit}.ymc-root button{cursor:pointer}.ymc-root button:disabled{cursor:not-allowed;opacity:.55}.ymc-root :focus-visible{outline:2px solid var(--ymc-accent);outline-offset:2px}
    .ymc-shell{max-width:1240px;margin:0 auto;padding:30px 34px 70px}.ymc-masthead{display:flex;align-items:center;justify-content:space-between;gap:20px;margin-bottom:22px}.ymc-brand{display:flex;align-items:center;gap:14px}.ymc-seal{width:48px;height:48px;border-radius:14px;display:grid;place-items:center;background:var(--ymc-accent);color:var(--ymc-on);font:700 24px/1 ui-serif,"Songti SC","SimSun",serif;box-shadow:inset 0 0 0 2px rgba(255,248,230,.28)}.ymc-brand h1{margin:0;font:700 25px/1.25 ui-serif,"Songti SC","SimSun",serif;letter-spacing:.04em}.ymc-brand p{margin:5px 0 0;color:var(--ymc-dim);font-size:12px;letter-spacing:.02em}.ymc-headright{text-align:right;display:flex;flex-direction:column;gap:6px;align-items:flex-end}.ymc-connect{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--ymc-dim)}.ymc-connect i{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--ymc-ok)}.ymc-connect.bad i{background:var(--ymc-danger)}.ymc-headright code{font-size:11px;color:var(--ymc-dim);background:var(--ymc-panel2);border:1px solid var(--ymc-line-soft);padding:3px 8px;border-radius:6px;max-width:330px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .ymc-tabs{display:flex;gap:4px;border-bottom:1px solid var(--ymc-line);margin-bottom:28px;overflow-x:auto;scrollbar-width:none}.ymc-tabs::-webkit-scrollbar{display:none}.ymc-tab{position:relative;border:0;background:transparent;color:var(--ymc-dim);padding:11px 15px 13px;display:flex;align-items:center;gap:8px;white-space:nowrap;border-radius:9px 9px 0 0;font-size:13.5px;transition:background .15s,color .15s}.ymc-tab:hover{background:var(--dsw-alias-interactive-bg-hover,var(--ymc-panel2));color:var(--ymc-ink)}.ymc-tab.on{color:var(--ymc-accent-ink);font-weight:650}.ymc-tab.on:after{content:"";position:absolute;left:13px;right:13px;bottom:-1px;height:2.5px;border-radius:3px 3px 0 0;background:var(--ymc-accent)}.ymc-tab-glyph{width:23px;height:23px;border-radius:7px;display:grid;place-items:center;font:600 12px/1 ui-serif,"Songti SC",serif;background:var(--ymc-panel2);color:var(--ymc-dim)}.ymc-tab.on .ymc-tab-glyph{background:var(--ymc-accent);color:var(--ymc-on)}.ymc-tab-badge{min-width:19px;height:19px;border-radius:10px;padding:0 5px;display:inline-grid;place-items:center;background:var(--ymc-accent);color:var(--ymc-on);font-size:10.5px;font-weight:700}
    .ymc-page{animation:ymc-rise .22s ease-out}@keyframes ymc-rise{from{opacity:.25;transform:translateY(4px)}to{opacity:1;transform:none}}.ymc-page-head{display:flex;align-items:flex-end;justify-content:space-between;gap:20px;margin-bottom:22px;flex-wrap:wrap}.ymc-eyebrow{font-size:11px;letter-spacing:.13em;text-transform:uppercase;color:var(--ymc-accent-ink);font-weight:650;margin-bottom:7px}.ymc-page-title{margin:0;font:700 30px/1.27 ui-serif,"Songti SC","SimSun",serif;letter-spacing:.02em}.ymc-page-desc{margin:9px 0 0;color:var(--ymc-dim);font-size:13.5px;line-height:1.65;max-width:720px}.ymc-page-tools{display:flex;align-items:center;gap:10px}
    .ymc-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-bottom:20px}.ymc-stats-3{grid-template-columns:minmax(120px,.55fr) minmax(120px,.55fr) minmax(200px,1.6fr)}.ymc-stats-6{grid-template-columns:repeat(5,minmax(0,1fr))}.ymc-stat{background:var(--ymc-panel);border:1px solid var(--ymc-line-soft);border-radius:14px;padding:15px 17px;display:flex;flex-direction:column;gap:3px;min-width:0}.ymc-stat b{font:700 25px/1.1 ui-serif,"Songti SC",serif;color:var(--ymc-ink);font-variant-numeric:tabular-nums}.ymc-stat span{font-size:12.5px;color:var(--ymc-dim)}.ymc-stat small{font-size:11px;color:var(--ymc-dim);margin-top:4px;line-height:1.45}.ymc-stat-note{justify-content:center;background:transparent;border-style:dashed}.ymc-stat-note span{font-size:12.5px;line-height:1.7}
    .ymc-toolbar{display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin-bottom:10px}.ymc-search{display:flex;align-items:center;gap:7px;background:var(--ymc-panel);border:1px solid var(--ymc-line);border-radius:10px;padding:0 11px;flex:1 1 260px;max-width:440px;color:var(--ymc-dim)}.ymc-search span{font-size:21px;line-height:1;transform:translateY(-1px)}.ymc-search input{border:0;outline:0;background:transparent;color:var(--ymc-ink);padding:9px 0;width:100%;font-size:13px}.ymc-toolbar select{background:var(--ymc-panel);color:var(--ymc-ink);border:1px solid var(--ymc-line);border-radius:10px;padding:9px 10px;font-size:12.5px;max-width:190px}.ymc-check{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--ymc-dim);cursor:pointer;user-select:none}.ymc-check input{accent-color:var(--ymc-accent);width:15px;height:15px}.ymc-segment{display:inline-flex;background:var(--ymc-panel2);border:1px solid var(--ymc-line-soft);border-radius:10px;padding:3px;gap:2px}.ymc-segment button{border:0;background:transparent;color:var(--ymc-dim);font-size:12px;padding:6px 11px;border-radius:7px;white-space:nowrap}.ymc-segment button.on{background:var(--ymc-panel);color:var(--ymc-ink);box-shadow:0 1px 3px rgba(0,0,0,.08);font-weight:600}.ymc-result-line{font-size:12px;color:var(--ymc-dim);margin:4px 2px 20px;display:flex;align-items:center;gap:6px}.ymc-result-line b{color:var(--ymc-ink)}.ymc-link{border:0;background:transparent;color:var(--ymc-accent-ink);padding:0;font-size:12px;text-decoration:underline;text-underline-offset:3px}.ymc-link-small{font-size:11.5px;white-space:nowrap;margin-right:3px}
    .ymc-shelf{margin-bottom:25px}.ymc-shelf-head{display:flex;align-items:center;gap:10px;margin-bottom:9px}.ymc-shelf-head h3{margin:0;font:650 15px/1.3 ui-serif,"Songti SC",serif;letter-spacing:.02em}.ymc-shelf-line{height:1px;flex:1;background:var(--ymc-line-soft)}.ymc-shelf-head small{font-size:11px;color:var(--ymc-dim)}.ymc-books{display:grid;grid-template-columns:repeat(auto-fill,minmax(235px,1fr));gap:11px}.ymc-book{position:relative;text-align:left;background:var(--ymc-panel);border:1px solid var(--ymc-line-soft);border-left:3px solid var(--ymc-accent);border-radius:5px 12px 12px 5px;padding:13px 15px 12px 17px;color:var(--ymc-ink);display:flex;flex-direction:column;gap:8px;min-height:154px;transition:transform .15s,box-shadow .15s,border-color .15s;overflow:hidden}.ymc-book.knowledge{border-left-color:var(--ymc-blue)}.ymc-book:hover{transform:translateY(-2px);box-shadow:0 7px 18px rgba(35,25,10,.09);border-color:var(--ymc-line)}.ymc-book-top{display:flex;align-items:center;gap:7px;min-height:20px}.ymc-book-kind{display:inline-grid;place-items:center;width:21px;height:21px;border-radius:6px;background:var(--ymc-panel2);color:var(--ymc-accent-ink);font:600 10px/1 ui-serif,"Songti SC",serif}.ymc-book.knowledge .ymc-book-kind{color:var(--ymc-blue)}.ymc-book-topic{font-size:11px;color:var(--ymc-dim);flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ymc-used-dot{font-size:9.5px;padding:2px 6px;border-radius:8px;color:var(--ymc-ok);background:color-mix(in srgb,var(--ymc-ok) 12%,transparent);white-space:nowrap}.ymc-book h4{margin:0;font:650 15px/1.45 ui-serif,"Songti SC",serif;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.ymc-book p{margin:0;color:var(--ymc-dim);font-size:12px;line-height:1.64;flex:1;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.ymc-book-foot{margin-top:auto;display:flex;align-items:center;gap:7px;flex-wrap:wrap;font-size:10px;color:var(--ymc-dim);min-height:17px}.ymc-wdot{font-weight:700;color:var(--ymc-accent-ink);font-family:ui-monospace,monospace}.ymc-em{color:var(--ymc-ok);font-weight:600}.ymc-clue-mini{opacity:.82}
    .ymc-panel{background:var(--ymc-panel);border:1px solid var(--ymc-line-soft);border-radius:15px;padding:19px 20px}.ymc-panel-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:13px}.ymc-panel-head h3{margin:0;font:650 15px/1.4 ui-serif,"Songti SC",serif}.ymc-panel-head small{font-size:11px;color:var(--ymc-dim);text-align:right}.ymc-count{display:inline-grid;place-items:center;min-width:23px;height:23px;border-radius:12px;padding:0 7px;background:var(--ymc-panel2);color:var(--ymc-dim);font-size:11px;font-weight:650}.ymc-muted-line{color:var(--ymc-dim);font-size:12px;line-height:1.65;margin:0}.ymc-state{padding:50px 25px;text-align:center;color:var(--ymc-dim);display:flex;align-items:center;justify-content:center;gap:10px;font-size:13px;min-height:200px}.ymc-spinner{width:16px;height:16px;border:2px solid var(--ymc-line);border-top-color:var(--ymc-accent);border-radius:50%;display:inline-block;animation:ymc-spin .8s linear infinite}@keyframes ymc-spin{to{transform:rotate(360deg)}}.ymc-errorbox{flex-direction:column}.ymc-error-title{font-weight:650;color:var(--ymc-danger)}.ymc-errorbox>div:nth-child(2){max-width:640px;line-height:1.7}.ymc-empty{padding:33px 22px;text-align:center;display:flex;flex-direction:column;align-items:center;gap:8px}.ymc-empty-mark{width:43px;height:43px;border-radius:50%;display:grid;place-items:center;border:1px dashed var(--ymc-line);color:var(--ymc-accent-ink);font:600 17px/1 ui-serif,"Songti SC",serif;background:var(--ymc-panel2);margin-bottom:3px}.ymc-empty h3{margin:0;font:650 16px/1.45 ui-serif,"Songti SC",serif}.ymc-empty p{margin:0;max-width:440px;color:var(--ymc-dim);font-size:12.5px;line-height:1.7}
    .ymc-btn{border:1px solid transparent;border-radius:9px;padding:8px 14px;font-size:12.5px;font-weight:600;line-height:1.35;transition:filter .15s,background .15s,transform .1s;white-space:nowrap}.ymc-btn:not(:disabled):active{transform:translateY(1px)}.ymc-btn-primary{background:var(--ymc-accent);color:var(--ymc-on)}.ymc-btn-primary:hover{filter:brightness(1.08)}.ymc-btn-secondary{background:var(--ymc-panel);border-color:var(--ymc-line);color:var(--ymc-ink)}.ymc-btn-secondary:hover{background:var(--dsw-alias-interactive-bg-hover,var(--ymc-panel2))}.ymc-btn-ghost{background:transparent;color:var(--ymc-dim)}.ymc-btn-ghost:hover{background:var(--ymc-panel2);color:var(--ymc-ink)}.ymc-btn-danger{background:transparent;border-color:color-mix(in srgb,var(--ymc-danger) 42%,transparent);color:var(--ymc-danger)}.ymc-btn-danger:hover{background:color-mix(in srgb,var(--ymc-danger) 9%,transparent)}.ymc-btn-small{padding:5px 10px;font-size:11.5px;border-radius:7px}.ymc-tag{display:inline-flex;align-items:center;white-space:nowrap;font-size:10.5px;font-weight:600;padding:2px 8px;border-radius:7px;background:var(--ymc-panel2);color:var(--ymc-dim);border:1px solid transparent}.ymc-tag-amber{color:var(--ymc-accent-ink);background:color-mix(in srgb,var(--ymc-accent) 13%,transparent)}.ymc-tag-blue{color:var(--ymc-blue);background:color-mix(in srgb,var(--ymc-blue) 12%,transparent)}.ymc-tag-green{color:var(--ymc-ok);background:color-mix(in srgb,var(--ymc-ok) 12%,transparent)}.ymc-tag-red{color:var(--ymc-danger);background:color-mix(in srgb,var(--ymc-danger) 11%,transparent)}.ymc-tags{display:flex;flex-wrap:wrap;gap:6px}.ymc-clue{font-size:11px;padding:3px 9px;border-radius:9px;background:var(--ymc-panel2);color:var(--ymc-dim);border:1px solid var(--ymc-line-soft)}.ymc-clue.active{color:var(--ymc-accent-ink);background:color-mix(in srgb,var(--ymc-accent) 11%,transparent);border-color:transparent}
    .ymc-backdrop{position:fixed;inset:0;z-index:1000;background:rgba(20,18,14,.46);backdrop-filter:blur(2px);display:flex;align-items:center;justify-content:center;padding:26px;animation:ymc-fade .15s ease-out}@keyframes ymc-fade{from{opacity:0}to{opacity:1}}.ymc-dialog{background:var(--ymc-panel);color:var(--ymc-ink);border:1px solid var(--ymc-line);border-radius:18px;width:min(520px,100%);max-height:calc(100vh - 52px);display:flex;flex-direction:column;box-shadow:var(--ymc-shadow);overflow:hidden;outline:none}.ymc-dialog-wide{width:min(760px,100%)}.ymc-dialog-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;padding:20px 23px 15px;border-bottom:1px solid var(--ymc-line-soft)}.ymc-dialog-head h3{margin:0;font:650 20px/1.45 ui-serif,"Songti SC",serif}.ymc-dialog-head p{font-size:11px;color:var(--ymc-dim);margin:5px 0 0;word-break:break-all}.ymc-x{width:29px;height:29px;border:0;border-radius:8px;background:transparent;color:var(--ymc-dim);font-size:23px;line-height:1;flex:none}.ymc-x:hover{background:var(--ymc-panel2);color:var(--ymc-ink)}.ymc-dialog-body{padding:19px 23px 21px;overflow-y:auto}.ymc-dialog-actions{display:flex;justify-content:flex-end;gap:9px;margin-top:18px;flex-wrap:wrap}.ymc-dialog-copy{font-size:13px;line-height:1.8;color:var(--ymc-dim);margin:0 0 5px}
    .ymc-detail-tags{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px}.ymc-paper{white-space:pre-wrap;line-height:1.95;font-size:14.5px;font-family:ui-serif,"Songti SC","SimSun",serif;background:var(--ymc-panel2);border:1px solid var(--ymc-line-soft);border-left:3px solid var(--ymc-accent);border-radius:4px 12px 12px 4px;padding:19px 21px;overflow-wrap:anywhere}.ymc-meta-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 25px;margin:17px 0 0}.ymc-meta-grid>div{display:grid;grid-template-columns:76px minmax(0,1fr);gap:8px;padding:7px 0;border-bottom:1px dashed var(--ymc-line-soft);font-size:12px}.ymc-meta-grid dt{color:var(--ymc-dim)}.ymc-meta-grid dd{margin:0;overflow-wrap:anywhere}.ymc-detail-section{margin-top:16px}.ymc-detail-section h4,.ymc-history h4{margin:0 0 8px;font-size:11.5px;color:var(--ymc-dim);font-weight:600;letter-spacing:.04em}.ymc-detail-foot{display:flex;flex-wrap:wrap;gap:8px 19px;margin-top:19px;padding-top:14px;border-top:1px solid var(--ymc-line-soft);font-size:11.5px;color:var(--ymc-dim)}.ymc-detail-foot b{color:var(--ymc-ink);font-weight:650}
    .ymc-inbox-wrap{display:grid;grid-template-columns:minmax(220px,290px) minmax(0,1fr);gap:15px;align-items:start}.ymc-inbox-list{padding:12px 10px 10px;min-height:180px}.ymc-inbox-list .ymc-panel-head{padding:0 7px 9px}.ymc-side-empty{font-size:12px;color:var(--ymc-dim);padding:17px 8px;line-height:1.7}.ymc-inbox-item{display:flex;align-items:flex-start;gap:8px;width:100%;text-align:left;border:1px solid transparent;background:transparent;color:var(--ymc-ink);padding:10px 9px;border-radius:10px;margin-bottom:3px}.ymc-inbox-item:hover{background:var(--dsw-alias-interactive-bg-hover,var(--ymc-panel2))}.ymc-inbox-item.active{background:color-mix(in srgb,var(--ymc-accent) 9%,var(--ymc-panel));border-color:color-mix(in srgb,var(--ymc-accent) 25%,transparent)}.ymc-inbox-dot{width:6px;height:6px;border-radius:50%;background:var(--ymc-accent);margin-top:6px;flex:none}.ymc-inbox-item strong{display:block;font-size:12.5px;line-height:1.55;font-weight:600}.ymc-inbox-item small{display:block;color:var(--ymc-dim);font-size:10.5px;margin-top:4px}.ymc-review{padding:20px 22px}.ymc-review-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px}.ymc-review-head h3{margin:0;font:650 20px/1.45 ui-serif,"Songti SC",serif;max-width:580px}.ymc-review-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--ymc-dim);padding-top:4px}.ymc-original{background:var(--ymc-panel2);border-radius:11px;padding:12px 15px;margin-bottom:18px}.ymc-original>span{font-size:10.5px;color:var(--ymc-dim);letter-spacing:.06em}.ymc-original p{margin:5px 0 0;font-size:13px;line-height:1.8;white-space:pre-wrap;overflow-wrap:anywhere}.ymc-form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 16px}.ymc-field{display:flex;flex-direction:column;gap:6px;min-width:0}.ymc-field-wide{grid-column:1/-1}.ymc-field-label{font-size:12px;font-weight:600;color:var(--ymc-ink)}.ymc-req{font-style:normal;color:var(--ymc-accent)}.ymc-field input[type=text],.ymc-field input:not([type]),.ymc-field textarea,.ymc-field select,.ymc-dialog-body input:not([type=checkbox]),.ymc-dialog-body textarea,.ymc-pending-add input,.ymc-pending-add textarea,.ymc-action-row input{width:100%;background:var(--ymc-bg);color:var(--ymc-ink);border:1px solid var(--ymc-line);border-radius:9px;padding:9px 11px;font-size:12.5px;line-height:1.6;outline:none;transition:border-color .15s,box-shadow .15s}.ymc-field textarea,.ymc-dialog-body textarea,.ymc-pending-add textarea{resize:vertical;min-height:66px}.ymc-field input:focus,.ymc-field textarea:focus,.ymc-field select:focus,.ymc-dialog-body input:focus,.ymc-dialog-body textarea:focus,.ymc-pending-add input:focus,.ymc-pending-add textarea:focus,.ymc-action-row input:focus{outline:none;border-color:var(--ymc-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--ymc-accent) 15%,transparent)}.ymc-field-hint{font-size:11px;color:var(--ymc-dim);line-height:1.55}.ymc-kind-options{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}.ymc-kind-btn{text-align:left;background:var(--ymc-bg);border:1px solid var(--ymc-line);border-radius:10px;padding:10px 11px;color:var(--ymc-ink);display:flex;flex-direction:column;gap:4px}.ymc-kind-btn strong{font-size:12.5px}.ymc-kind-btn small{font-size:10.5px;color:var(--ymc-dim);line-height:1.5}.ymc-kind-btn:hover{border-color:var(--ymc-accent)}.ymc-kind-btn.active{border-color:var(--ymc-accent);background:color-mix(in srgb,var(--ymc-accent) 8%,var(--ymc-panel));box-shadow:inset 0 0 0 1px var(--ymc-accent)}.ymc-kind-btn.active strong{color:var(--ymc-accent-ink)}.ymc-inline-error{color:var(--ymc-danger);font-size:12px;line-height:1.6;margin-top:11px;background:color-mix(in srgb,var(--ymc-danger) 8%,transparent);padding:8px 11px;border-radius:8px}.ymc-inline-error-block{margin:0 0 15px}.ymc-review-actions{display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin-top:17px;padding-top:15px;border-top:1px solid var(--ymc-line-soft)}.ymc-review-actions .ymc-muted-line{margin-left:4px}.ymc-history{margin-top:15px}.ymc-history-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:22px}.ymc-history-row{display:flex;align-items:baseline;gap:8px;padding:6px 0;border-bottom:1px dashed var(--ymc-line-soft);font-size:11.5px}.ymc-history-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ymc-history-row small{color:var(--ymc-dim);font-size:10px;white-space:nowrap}.ymc-log-action{color:var(--ymc-accent-ink);font-weight:600;white-space:nowrap}
    .ymc-trial{padding:22px 24px 19px;margin-bottom:17px}.ymc-trial-label{display:block;font:600 13px/1.5 ui-serif,"Songti SC",serif;margin-bottom:9px}.ymc-trial-row{display:flex;gap:11px;align-items:stretch}.ymc-trial-row textarea{flex:1;resize:vertical;min-height:55px;background:var(--ymc-bg);color:var(--ymc-ink);border:1px solid var(--ymc-line);border-radius:11px;padding:11px 13px;line-height:1.65;font-size:13.5px;outline:none}.ymc-trial-row textarea:focus{border-color:var(--ymc-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--ymc-accent) 14%,transparent)}.ymc-trial-row .ymc-btn{align-self:flex-end;padding:10px 19px}.ymc-trial-foot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:var(--ymc-dim);margin-top:11px;line-height:1.65}.ymc-safe-badge{font-weight:650;font-size:10px;padding:2px 7px;border-radius:7px;color:var(--ymc-ok);border:1px solid color-mix(in srgb,var(--ymc-ok) 35%,transparent);background:color-mix(in srgb,var(--ymc-ok) 8%,transparent);white-space:nowrap}.ymc-trial-foot kbd{font-size:10px;border:1px solid var(--ymc-line);border-radius:5px;padding:1px 5px;background:var(--ymc-panel2);margin-left:3px}.ymc-trial-guide{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.ymc-guide-card{background:var(--ymc-panel);border:1px solid var(--ymc-line-soft);border-radius:14px;padding:17px}.ymc-guide-no{font:700 11px/1 ui-monospace,monospace;color:var(--ymc-accent);letter-spacing:.08em}.ymc-guide-card h4{margin:9px 0 6px;font:650 15px/1.4 ui-serif,"Songti SC",serif}.ymc-guide-card p{margin:0;color:var(--ymc-dim);font-size:12px;line-height:1.75}.ymc-trial-summary{display:flex;justify-content:space-between;align-items:flex-start;gap:15px;flex-wrap:wrap;margin-bottom:13px}.ymc-ro-pill{font-size:10.5px;color:var(--ymc-ok);border:1px solid color-mix(in srgb,var(--ymc-ok) 30%,transparent);background:color-mix(in srgb,var(--ymc-ok) 7%,transparent);border-radius:8px;padding:4px 9px;white-space:nowrap}.ymc-funnel{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-bottom:16px}.ymc-funnel-step{background:var(--ymc-panel);border:1px solid var(--ymc-line-soft);border-radius:11px;padding:8px 15px;display:flex;align-items:baseline;gap:8px;min-width:92px}.ymc-funnel-step b{font:700 19px/1 ui-serif,"Songti SC",serif;font-variant-numeric:tabular-nums}.ymc-funnel-step span{font-size:10.5px;color:var(--ymc-dim)}.ymc-funnel-arrow{color:var(--ymc-dim);font-size:12px;opacity:.58}.ymc-top-list{margin-bottom:14px}.ymc-top-card{display:flex;gap:13px;padding:14px 0;border-top:1px solid var(--ymc-line-soft)}.ymc-top-rank{font:700 17px/1.3 ui-serif,"Songti SC",serif;color:var(--ymc-accent);min-width:30px;opacity:.8;font-variant-numeric:tabular-nums}.ymc-top-main{flex:1;min-width:0}.ymc-top-title{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-bottom:6px}.ymc-top-title h4{margin:0;font:650 15px/1.45 ui-serif,"Songti SC",serif}.ymc-top-body{font-size:12.5px;color:var(--ymc-dim);line-height:1.75;margin-bottom:8px}.ymc-top-meta{display:flex;flex-wrap:wrap;gap:5px 13px;font-size:11px;color:var(--ymc-dim)}.ymc-hitline{color:var(--ymc-accent-ink)}.ymc-metrics{display:flex;gap:7px;margin-top:10px;flex-wrap:wrap}.ymc-metrics span{display:inline-flex;align-items:center;gap:6px;background:var(--ymc-panel2);border-radius:7px;padding:4px 8px;font-size:10px;color:var(--ymc-dim)}.ymc-metrics b{font-size:11.5px;color:var(--ymc-ink);font-variant-numeric:tabular-nums}.ymc-diagnostics summary{cursor:pointer;font-size:12.5px;font-weight:600;color:var(--ymc-ink);outline:none}.ymc-rule-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px;margin:15px 0 12px}.ymc-rule-grid>div{background:var(--ymc-panel2);border-radius:9px;padding:8px 10px;display:flex;flex-direction:column;gap:4px}.ymc-rule-grid small{font-size:10px;color:var(--ymc-dim)}.ymc-rule-grid b{font-size:12px;font-weight:650;overflow-wrap:anywhere}.ymc-diag-group{margin-top:14px}.ymc-diag-group h4{font-size:11.5px;margin:0 0 7px;color:var(--ymc-ink)}.ymc-diag-row{display:flex;align-items:center;gap:8px;padding:5px 0;font-size:11.5px;border-bottom:1px dashed var(--ymc-line-soft)}.ymc-diag-dot{width:6px;height:6px;border-radius:50%;flex:none}.ymc-diag-dot.below{background:var(--ymc-warn)}.ymc-diag-dot.cool{background:var(--ymc-blue)}.ymc-diag-dot.quota{background:var(--ymc-dim)}.ymc-diag-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ymc-diag-row small{font-size:10.5px;color:var(--ymc-dim);white-space:nowrap}.ymc-diagnostics>.ymc-muted-line{margin-top:12px}.ymc-after-line{margin:2px 4px}
    .ymc-pending-add{margin-bottom:22px}.ymc-ledger-cols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:20px;align-items:start}.ymc-col-title{display:flex;align-items:center;gap:8px;margin-bottom:10px}.ymc-col-title h3{margin:0;font:650 15px/1.4 ui-serif,"Songti SC",serif;flex:1}.ymc-col-mark{width:7px;height:7px;border-radius:50%}.ymc-col-mark.open{background:var(--ymc-accent)}.ymc-col-mark.closed{background:var(--ymc-ok);opacity:.75}.ymc-pending-card{margin-bottom:10px;padding:15px 17px;border-left:3px solid transparent}.ymc-pending-card.open{border-left-color:var(--ymc-accent)}.ymc-pending-card.closed{border-left-color:var(--ymc-ok);background:color-mix(in srgb,var(--ymc-panel) 92%,var(--ymc-ok))}.ymc-pending-top{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}.ymc-pending-top h4{margin:0;font:650 14.5px/1.55 ui-serif,"Songti SC",serif}.ymc-pending-top time{font-size:10.5px;color:var(--ymc-dim);white-space:nowrap;padding-top:3px}.ymc-pending-card>p{font-size:12.5px;line-height:1.78;color:var(--ymc-ink);margin:8px 0 0;white-space:pre-wrap;overflow-wrap:anywhere}.ymc-pending-foot{display:flex;align-items:center;justify-content:space-between;gap:9px;flex-wrap:wrap;margin-top:12px}.ymc-pending-foot small{font-size:10.5px;color:var(--ymc-dim)}.ymc-outcome{margin-top:11px;background:var(--ymc-panel2);border-radius:9px;padding:9px 11px}.ymc-outcome small{font-size:10px;color:var(--ymc-dim)}.ymc-outcome p{margin:4px 0 0;font-size:12.5px;line-height:1.78;white-space:pre-wrap;overflow-wrap:anywhere}.ymc-remember{margin-top:14px;align-items:flex-start;line-height:1.65}
    .ymc-health{display:flex;align-items:center;gap:14px;margin-bottom:14px;padding:17px 19px}.ymc-health.warn{border-color:color-mix(in srgb,var(--ymc-danger) 40%,var(--ymc-line))}.ymc-health-icon{width:41px;height:41px;border-radius:13px;background:var(--ymc-accent);color:var(--ymc-on);display:grid;place-items:center;position:relative;font:600 18px/1 ui-serif,"Songti SC",serif;flex:none}.ymc-pulse{position:absolute;right:-2px;top:-2px;width:10px;height:10px;border-radius:50%;background:var(--ymc-ok);border:2px solid var(--ymc-panel);box-sizing:content-box}.ymc-inbox-wrap>*,.ymc-ops-grid>*,.ymc-ledger-cols>*,.ymc-history-grid>*{min-width:0}.ymc-health-main{flex:1;min-width:0}.ymc-health-main h3{margin:0;font:650 16px/1.45 ui-serif,"Songti SC",serif}.ymc-health-main p{margin:4px 0 0;font-size:11.5px;line-height:1.65;color:var(--ymc-dim)}.ymc-health-pill{font-size:11px;color:var(--ymc-ok);border:1px solid color-mix(in srgb,var(--ymc-ok) 35%,transparent);background:color-mix(in srgb,var(--ymc-ok) 8%,transparent);border-radius:9px;padding:4px 10px;font-weight:600;white-space:nowrap}.ymc-stats-6{grid-template-columns:repeat(5,minmax(0,1fr))}.ymc-ops-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:15px;align-items:start}.ymc-ops-grid .ymc-events-panel{grid-column:1/-1}.ymc-auto-list{display:flex;flex-direction:column;gap:10px;margin-bottom:14px}.ymc-auto-row{display:flex;gap:10px;align-items:flex-start}.ymc-led{width:8px;height:8px;border-radius:50%;margin-top:6px;flex:none}.ymc-led.on{background:var(--ymc-ok);box-shadow:0 0 0 3px color-mix(in srgb,var(--ymc-ok) 13%,transparent)}.ymc-led.off{background:var(--ymc-dim);opacity:.5}.ymc-auto-row strong{font-size:12.5px}.ymc-auto-row p{margin:3px 0 0;font-size:11.5px;color:var(--ymc-dim);line-height:1.65}.ymc-next-box{background:var(--ymc-panel2);border-radius:11px;padding:11px 13px}.ymc-next-title{font-size:10.5px;letter-spacing:.06em;color:var(--ymc-accent-ink);font-weight:650;margin-bottom:4px}.ymc-next-box p{margin:0;font-size:12.5px;line-height:1.7}.ymc-next-box small{display:block;font-size:10.5px;color:var(--ymc-dim);margin-top:5px;line-height:1.55}.ymc-run-list{margin:0}.ymc-run-list>div{display:grid;grid-template-columns:138px minmax(0,1fr);gap:11px;padding:8px 0;border-bottom:1px dashed var(--ymc-line-soft);align-items:baseline}.ymc-run-list dt{font-size:11.5px;color:var(--ymc-dim)}.ymc-run-list dd{margin:0;font-size:12px;line-height:1.55;overflow-wrap:anywhere}.ymc-run-list dd small{display:block;font-size:10.5px;color:var(--ymc-dim);margin-top:2px}.ymc-run-list .ymc-run-error dd{color:var(--ymc-danger)}.ymc-root-line{display:flex;gap:9px;align-items:center;margin:14px 0 5px;font-size:11px;color:var(--ymc-dim);flex-wrap:wrap}.ymc-root-line code{font-size:11px;background:var(--ymc-panel2);padding:3px 7px;border-radius:6px;color:var(--ymc-ink)}.ymc-action-row{display:flex;align-items:flex-end;gap:8px;flex-wrap:wrap}.ymc-action-row label{display:flex;flex-direction:column;gap:5px;flex:1;min-width:140px;font-size:11px;color:var(--ymc-dim)}.ymc-action-row input{padding:7px 10px;background:var(--ymc-panel2)}.ymc-action-inline{align-items:center;justify-content:space-between}.ymc-action-inline>div{flex:1;min-width:190px}.ymc-action-inline strong{font-size:12.5px}.ymc-action-inline p{margin-top:4px}.ymc-action-sep{height:1px;background:var(--ymc-line-soft);margin:15px 0}.ymc-event-list{display:flex;flex-direction:column;gap:0}.ymc-event{display:flex;gap:9px;align-items:flex-start;padding:8px 0;border-bottom:1px dashed var(--ymc-line-soft)}.ymc-event:last-child{border-bottom:0;padding-bottom:0}.ymc-event-dot{width:6px;height:6px;border-radius:50%;background:var(--ymc-accent);margin-top:6px;flex:none;opacity:.75}.ymc-event strong{font-size:12px;margin-right:7px}.ymc-event small{font-size:10.5px;color:var(--ymc-dim)}.ymc-event p{margin:4px 0 0;font-size:11.5px;line-height:1.65;color:var(--ymc-dim)}
    .ymc-settings-fold>summary{cursor:pointer;list-style:none;padding:9px 12px;border-radius:11px;background:var(--ymc-panel);border:1px solid var(--ymc-line-soft);display:grid;grid-template-columns:auto 1fr;gap:3px 12px;align-items:center}.ymc-settings-fold>summary::-webkit-details-marker{display:none}.ymc-settings-fold>summary::before{content:'＋';color:var(--ymc-accent-ink);font-weight:700}.ymc-settings-fold[open]>summary::before{content:'－'}.ymc-fold-title{font:650 15px/1.4 ui-serif,"Songti SC",serif}.ymc-settings-fold>summary>small{text-align:right;color:var(--ymc-dim);font-size:11px}.ymc-settings-fold>summary>p{grid-column:2;margin:0;color:var(--ymc-dim);font-size:11.5px;line-height:1.6}.ymc-settings-fold[open]>summary{margin-bottom:8px;border-color:var(--ymc-accent)}
    .ymc-settings-banner{display:flex;justify-content:space-between;align-items:center;gap:10px 20px;flex-wrap:wrap;background:color-mix(in srgb,var(--ymc-accent) 7%,var(--ymc-panel));border:1px solid color-mix(in srgb,var(--ymc-accent) 22%,var(--ymc-line));border-radius:12px;padding:11px 15px;margin-bottom:19px;font-size:12px}.ymc-settings-banner strong{font-weight:650}.ymc-settings-banner span{color:var(--ymc-accent-ink)}.ymc-settings-banner small{font-size:11px;color:var(--ymc-dim);line-height:1.6}.ymc-settings-group{margin-bottom:21px}.ymc-settings-grouphead{margin-bottom:8px}.ymc-settings-grouphead h3{margin:0;font:650 16px/1.4 ui-serif,"Songti SC",serif}.ymc-settings-grouphead p{margin:3px 0 0;font-size:11.5px;color:var(--ymc-dim);line-height:1.6}.ymc-settings-list{padding:3px 19px}.ymc-setting-row{display:flex;align-items:center;justify-content:space-between;gap:20px;padding:14px 0;border-bottom:1px dashed var(--ymc-line-soft)}.ymc-setting-row:last-child{border-bottom:0}.ymc-setting-row.changed{background:linear-gradient(90deg,transparent,transparent)}.ymc-setting-text{flex:1;min-width:0}.ymc-setting-title{display:flex;align-items:center;gap:7px;flex-wrap:wrap}.ymc-setting-title strong{font-size:13px}.ymc-setting-text p{margin:4px 0 0;font-size:11.5px;line-height:1.68;color:var(--ymc-dim);max-width:650px}.ymc-setting-text small{display:block;font-size:10.5px;color:var(--ymc-dim);margin-top:4px;opacity:.86}.ymc-setting-ctl{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex:none;flex-wrap:wrap}.ymc-switch{width:38px;height:22px;border-radius:12px;border:0;background:var(--dsw-alias-border-l3,#b7b0a3);padding:3px;transition:background .15s;flex:none}.ymc-switch span{display:block;width:16px;height:16px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.2);transition:transform .17s ease}.ymc-switch.on{background:var(--ymc-ok)}.ymc-switch.on span{transform:translateX(16px)}.ymc-number-wrap{display:flex;align-items:center;gap:4px;font-size:11px;color:var(--ymc-dim)}.ymc-number-wrap input{width:92px!important;padding:6px 8px!important;text-align:right;font-variant-numeric:tabular-nums}.ymc-settings-foot{display:flex;justify-content:space-between;align-items:center;gap:15px;flex-wrap:wrap;background:var(--ymc-panel);border:1px solid var(--ymc-line-soft);border-radius:13px;padding:15px 18px}.ymc-settings-foot strong{font-size:12.5px}.ymc-settings-foot p{margin:4px 0 0;font-size:11.5px;color:var(--ymc-dim);line-height:1.65}
    .ymc-toast{position:fixed;right:26px;bottom:25px;z-index:1200;max-width:min(420px,calc(100vw - 40px));background:var(--ymc-ink);color:var(--ymc-bg);border-radius:12px;padding:11px 16px;font-size:12.5px;line-height:1.65;box-shadow:0 9px 25px rgba(0,0,0,.22);animation:ymc-rise .18s ease-out}.ymc-toast.error{background:var(--ymc-danger);color:#fff}
    .ymc-library-modes{display:flex;align-items:center;gap:12px 16px;flex-wrap:wrap;margin-bottom:14px}.ymc-library-modes .ymc-segment{background:var(--ymc-panel);border-color:var(--ymc-line-soft);padding:4px;gap:4px;border-radius:12px}.ymc-library-modes .ymc-segment button{padding:8px 14px;font-size:12.5px;border-radius:8px;font-weight:600}.ymc-library-modes .ymc-segment button.on{background:var(--ymc-ink);color:var(--ymc-bg);box-shadow:none;font-weight:650}.ymc-library-mode-note{color:var(--ymc-dim);font-size:11.5px;line-height:1.6}.ymc-visual{display:flex;flex-direction:column;gap:14px;min-width:0}.ymc-visual-bar{display:flex;justify-content:space-between;align-items:center;gap:14px 22px;flex-wrap:wrap}.ymc-visual-intro{flex:1;min-width:260px}.ymc-visual-kicker{display:inline-flex;align-items:center;gap:7px;font-size:10.5px;font-weight:700;letter-spacing:.12em;color:var(--ymc-accent-ink)}.ymc-visual-kicker:before{content:"";width:6px;height:6px;border-radius:50%;background:var(--ymc-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--ymc-accent) 14%,transparent)}.ymc-visual-intro p{margin:5px 0 0;color:var(--ymc-dim);font-size:12px;line-height:1.7}.ymc-visual-search{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.ymc-sky-search{flex:none;width:270px;max-width:100%;background:var(--ymc-panel)}.ymc-visual-count{font-size:11.5px;color:var(--ymc-dim);white-space:nowrap}.ymc-sky{position:relative;height:clamp(540px,78vh,920px);min-height:540px;border-radius:18px;overflow:hidden;background:#070c18;box-shadow:0 14px 36px rgba(8,12,24,.23),inset 0 0 0 1px rgba(158,184,226,.14);isolation:isolate}.ymc-sky:after{content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;box-shadow:inset 0 0 70px rgba(3,7,16,.7);z-index:1}.ymc-sky-canvas{display:block;width:100%;height:100%;touch-action:none;outline:none}.ymc-sky-canvas:focus-visible{box-shadow:inset 0 0 0 2px rgba(255,224,165,.9)}.ymc-sky-legend{position:absolute;left:16px;top:15px;z-index:2;display:flex;align-items:center;gap:6px 15px;flex-wrap:wrap;pointer-events:none;color:rgba(217,227,244,.76);font-size:10.5px;line-height:1.4;text-shadow:0 1px 4px rgba(0,0,0,.8)}.ymc-sky-legend span{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}.ymc-legend-dot{display:inline-block;width:7px;height:7px;border-radius:50%}.ymc-legend-dot.gold,.ymc-legend-dot.companion{background:#ffd896;box-shadow:0 0 7px rgba(255,207,126,.85)}.ymc-legend-dot.blue,.ymc-legend-dot.work{background:#7ec4ff;box-shadow:0 0 7px rgba(104,184,255,.85)}.ymc-legend-dot.shared{background:#e0cdff;box-shadow:0 0 7px rgba(200,168,255,.85)}.ymc-sky-zoom{position:absolute;right:14px;top:12px;z-index:3;display:flex;align-items:center;gap:4px;padding:4px;border-radius:11px;background:rgba(8,15,29,.68);border:1px solid rgba(171,198,232,.18);backdrop-filter:blur(5px)}.ymc-sky-zoom button{min-width:32px;height:29px;padding:0 8px;border:0;border-radius:7px;background:transparent;color:rgba(231,238,250,.9);font-size:12px;line-height:1}.ymc-sky-zoom button:hover{background:rgba(166,195,235,.16)}.ymc-sky-zoom-read{min-width:38px;padding:0 4px;text-align:center;color:rgba(225,235,250,.76);font-size:10.5px;font-variant-numeric:tabular-nums;line-height:1;user-select:none}.ymc-sky-hint{position:absolute;left:17px;right:17px;bottom:13px;z-index:2;color:rgba(203,216,238,.72);font-size:10.5px;line-height:1.55;pointer-events:none;text-shadow:0 1px 4px rgba(0,0,0,.9);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ymc-sky-focus{position:absolute;left:50%;top:14px;transform:translateX(-50%);z-index:2;display:inline-flex;align-items:center;gap:7px;pointer-events:none;white-space:nowrap;padding:6px 11px;border-radius:999px;background:rgba(8,15,29,.72);border:1px solid rgba(244,210,146,.28);color:#ffe8bf;font-size:11.5px;line-height:1;letter-spacing:.035em;backdrop-filter:blur(6px);text-shadow:0 1px 5px rgba(0,0,0,.65)}.ymc-sky-focus i{display:inline-block;width:6px;height:6px;border-radius:50%;flex:none}.ymc-sky-focus i.warm,.ymc-sky-focus i.companion{background:#ffd896;box-shadow:0 0 8px rgba(255,207,126,.9)}.ymc-sky-focus i.cool,.ymc-sky-focus i.work{background:#7ec4ff;box-shadow:0 0 8px rgba(104,184,255,.9)}.ymc-sky-focus i.shared{background:#e0cdff;box-shadow:0 0 8px rgba(200,168,255,.9)}.ymc-sky-focus small{padding-left:7px;margin-left:1px;border-left:1px solid rgba(226,205,170,.25);color:rgba(215,224,239,.75);font-size:10.5px;letter-spacing:.02em}@media(max-width:620px){.ymc-sky-focus{top:48px;padding:5px 10px;font-size:10.5px}}@media(max-width:900px){.ymc-library-mode-note{flex-basis:100%}.ymc-visual-count{text-align:left}.ymc-sky{height:clamp(400px,62vh,560px)}}@media(max-width:620px){.ymc-library-modes .ymc-segment{width:100%;justify-content:space-between}.ymc-library-modes .ymc-segment button{flex:1;padding-left:7px;padding-right:7px;font-size:12px}.ymc-visual-search{width:100%;align-items:flex-start;flex-direction:column}.ymc-sky-search{width:100%}.ymc-sky{height:430px;min-height:430px;border-radius:14px}.ymc-sky-legend{left:12px;right:12px;top:11px;font-size:10px;gap:4px 10px}.ymc-sky-zoom{top:auto;bottom:36px;right:10px}.ymc-sky-hint{left:12px;right:12px;bottom:10px;font-size:10px;white-space:normal;max-height:2.8em}}.ymc-library-tools{margin-bottom:14px}.ymc-overview{display:flex;flex-direction:column;gap:24px}.ymc-overview-cta{display:flex;justify-content:space-between;align-items:center;gap:18px;flex-wrap:wrap;background:linear-gradient(120deg,var(--ymc-panel2),var(--ymc-panel));border:1px solid var(--ymc-line-soft);border-radius:15px;padding:17px 20px}.ymc-overview-cta strong{font:650 15px/1.4 ui-serif,"Songti SC",serif}.ymc-overview-cta p{margin:5px 0 0;max-width:680px;color:var(--ymc-dim);font-size:12px;line-height:1.7}.ymc-overview-section{min-width:0}.ymc-overview-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:10px}.ymc-overview-head h3{margin:0;font:650 16px/1.35 ui-serif,"Songti SC",serif}.ymc-overview-head span{font-size:11px;color:var(--ymc-dim)}.ymc-overview-note{margin:0;padding:19px 20px;border:1px dashed var(--ymc-line);border-radius:12px;color:var(--ymc-dim);font-size:12.5px;line-height:1.7;background:var(--ymc-panel)}.ymc-topic-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(155px,1fr));gap:9px}.ymc-topic-tile{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;border:1px solid var(--ymc-line-soft);border-radius:11px;background:var(--ymc-panel);color:var(--ymc-ink);padding:10px 12px;text-align:left;transition:border-color .15s,transform .15s,box-shadow .15s}.ymc-topic-tile:hover{border-color:var(--ymc-line);transform:translateY(-1px);box-shadow:0 4px 12px rgba(35,25,10,.06)}.ymc-topic-name{font-size:12.5px;font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ymc-topic-count{color:var(--ymc-dim);font-size:10.5px;white-space:nowrap;flex:none}.ymc-topic-count b{color:var(--ymc-accent-ink);font-size:12px}.ymc-result-rich{gap:8px;flex-wrap:wrap}.ymc-result-spacer{flex:1}.ymc-result-rich .ymc-link{margin-right:6px}.ymc-inline-loading{display:flex;align-items:center;gap:8px;color:var(--ymc-dim);font-size:12px;margin:0 2px 12px}.ymc-catalog-body{transition:opacity .18s}.ymc-catalog-body.ymc-soft-loading{opacity:.52;pointer-events:none}.ymc-pager-bar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-top:26px;padding-top:17px;border-top:1px solid var(--ymc-line-soft)}.ymc-pager{display:flex;align-items:center;gap:5px;flex-wrap:wrap}.ymc-page-arrow,.ymc-page-num{min-width:32px;height:33px;border:1px solid var(--ymc-line-soft);border-radius:8px;background:var(--ymc-panel);color:var(--ymc-ink);font-size:12px;padding:0 10px;display:inline-grid;place-items:center}.ymc-page-arrow:hover:not(:disabled),.ymc-page-num:hover:not(:disabled){background:var(--ymc-panel2);border-color:var(--ymc-line)}.ymc-page-num{padding:0 7px}.ymc-page-num.on{background:var(--ymc-accent);border-color:var(--ymc-accent);color:var(--ymc-on);font-weight:700}.ymc-page-gap{color:var(--ymc-dim);font-size:12px;padding:0 2px}.ymc-page-size{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--ymc-dim);white-space:nowrap}.ymc-page-size select{border:1px solid var(--ymc-line);border-radius:8px;background:var(--ymc-panel);color:var(--ymc-ink);padding:6px 8px;font-size:12px}@media(max-width:620px){.ymc-overview-cta{padding:15px 16px}.ymc-overview-cta .ymc-btn{white-space:normal}.ymc-topic-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.ymc-pager-bar{justify-content:center}.ymc-result-spacer{display:none}.ymc-library-tools .ymc-search{flex-basis:100%;max-width:none}.ymc-library-tools select{flex:1 1 auto;min-width:0}}
    @media(max-width:900px){.ymc-shell{padding:24px 22px 60px}.ymc-tabs{flex-wrap:wrap;overflow-x:visible;row-gap:2px;margin-bottom:20px}.ymc-tab{padding-left:11px;padding-right:11px}.ymc-stats-6{grid-template-columns:repeat(3,minmax(0,1fr))}.ymc-inbox-wrap{grid-template-columns:minmax(0,1fr)}.ymc-inbox-list{display:grid;grid-template-columns:minmax(0,1fr);max-height:none}.ymc-ops-grid{grid-template-columns:minmax(0,1fr)}.ymc-trial-guide{grid-template-columns:minmax(0,1fr)}.ymc-ledger-cols{grid-template-columns:minmax(0,1fr)}}
    @media(max-width:620px){.ymc-shell{padding:18px 15px 55px}.ymc-headright{display:none}.ymc-stats,.ymc-stats-6,.ymc-stats-3{grid-template-columns:repeat(2,minmax(0,1fr))}.ymc-page-title{font-size:25px}.ymc-form-grid{grid-template-columns:1fr}.ymc-kind-options{grid-template-columns:1fr}.ymc-detail-foot{gap:7px 12px}.ymc-trial-row{flex-direction:column}.ymc-trial-row .ymc-btn{align-self:flex-start}.ymc-setting-row{align-items:flex-start;flex-direction:column;gap:10px}.ymc-setting-ctl{justify-content:flex-start}.ymc-history-grid{grid-template-columns:minmax(0,1fr)}.ymc-health{align-items:flex-start}.ymc-health-pill{display:none}.ymc-backdrop{padding:12px}.ymc-dialog-head{padding:17px 17px 12px}.ymc-dialog-body{padding:16px 17px 18px}.ymc-meta-grid{grid-template-columns:1fr}.ymc-funnel-step{flex:1;min-width:78px;padding:7px 10px}.ymc-funnel-arrow{display:none}.ymc-rule-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
    @media(prefers-reduced-motion:reduce){.ymc-root *{animation:none!important;transition:none!important}}
    .ymc-tabpanel[hidden]{display:none!important}.ymc-field-error{font-size:11.5px;line-height:1.55;color:var(--ymc-danger);font-weight:600}
    .ymc-guide-reopen{border:1px solid var(--ymc-line-soft);background:transparent;color:var(--ymc-dim);font-size:11px;line-height:1.4;padding:3px 9px;border-radius:8px;transition:background .15s,color .15s}.ymc-guide-reopen:hover{background:var(--ymc-panel2);color:var(--ymc-ink)}
    .ymc-ob-backdrop,.ymc-ob-backdrop *{box-sizing:border-box}
    .ymc-ob-backdrop{position:fixed;inset:0;z-index:1500;display:grid;place-items:center;padding:26px;background:rgba(8,12,24,.66);backdrop-filter:blur(7px);animation:ymc-ob-fade .24s ease-out both;font-family:var(--dsw-font-family,var(--dsh-font-family-text,system-ui,sans-serif));color:#2b251e;text-align:left}
    .ymc-ob-card{width:min(1040px,100%);height:min(710px,calc(100vh - 48px));display:grid;grid-template-columns:308px minmax(0,1fr);border-radius:24px;overflow:hidden;background:#fbf7ef;box-shadow:0 32px 90px rgba(4,8,19,.5),0 0 0 1px rgba(255,232,190,.22);position:relative;animation:ymc-ob-rise .46s cubic-bezier(.2,.75,.25,1) both;outline:none}
    .ymc-ob-aside{position:relative;overflow:hidden;background:radial-gradient(circle at 18% 10%,rgba(255,208,132,.18),transparent 35%),radial-gradient(circle at 92% 88%,rgba(126,168,255,.16),transparent 38%),linear-gradient(158deg,#0c1328 0%,#161b37 54%,#1c1a2d 100%);color:#f7edd9;isolation:isolate}
    .ymc-ob-aside:before{content:"";position:absolute;inset:0;background:radial-gradient(ellipse at 48% 48%,rgba(120,149,217,.15),transparent 58%);pointer-events:none;z-index:-1}
    .ymc-ob-sky{position:absolute;inset:0;pointer-events:none;z-index:-1}.ymc-ob-sky i{position:absolute;display:block;width:3px;height:3px;border-radius:50%;background:#ffe4ae;box-shadow:0 0 9px 2px rgba(255,218,150,.48);opacity:.55;animation:ymc-ob-twinkle 4.8s ease-in-out infinite}
    .ymc-ob-sky i:nth-child(1){left:13%;top:8%;animation-delay:-.6s}.ymc-ob-sky i:nth-child(2){left:79%;top:13%;width:2px;height:2px;animation-delay:-2.2s}.ymc-ob-sky i:nth-child(3){left:92%;top:7%;animation-delay:-1.3s}.ymc-ob-sky i:nth-child(4){left:36%;top:4%;width:2px;height:2px;animation-delay:-3.1s}.ymc-ob-sky i:nth-child(5){left:68%;top:27%;width:2px;height:2px;animation-delay:-1.8s}.ymc-ob-sky i:nth-child(6){left:15%;top:36%;animation-delay:-3.8s}.ymc-ob-sky i:nth-child(7){left:86%;top:41%;animation-delay:-.9s}.ymc-ob-sky i:nth-child(8){left:46%;top:32%;width:2px;height:2px;animation-delay:-2.9s}.ymc-ob-sky i:nth-child(9){left:73%;top:63%;width:2px;height:2px;animation-delay:-.3s}.ymc-ob-sky i:nth-child(10){left:91%;top:73%;width:4px;height:4px;background:#cfe0ff;box-shadow:0 0 12px 3px rgba(155,196,255,.42);animation-delay:-2.4s}.ymc-ob-sky i:nth-child(11){left:21%;top:82%;width:2px;height:2px;animation-delay:-4.1s}.ymc-ob-sky i:nth-child(12){left:58%;top:9%;width:2px;height:2px;animation-delay:-3.5s}.ymc-ob-sky i:nth-child(13){left:8%;top:64%;width:2px;height:2px;animation-delay:-1.1s}.ymc-ob-sky i:nth-child(14){left:38%;top:67%;width:2px;height:2px;animation-delay:-2.6s}
    .ymc-ob-aside-in{height:100%;display:flex;flex-direction:column;padding:32px 28px 27px;position:relative;z-index:1}
    .ymc-ob-brand{display:flex;align-items:center;gap:12px}.ymc-ob-seal{width:43px;height:43px;border-radius:13px;display:grid;place-items:center;background:linear-gradient(145deg,#d7b06c,#9b6f35);color:#fff9e9;font:700 22px/1 ui-serif,"Songti SC","SimSun",serif;box-shadow:inset 0 0 0 2px rgba(255,247,220,.25),0 5px 17px rgba(0,0,0,.22);flex:none}.ymc-ob-brand strong{display:block;font:700 21px/1.3 ui-serif,"Songti SC","SimSun",serif;letter-spacing:.08em;color:#fff6e3}.ymc-ob-brand span:not(.ymc-ob-seal){display:block;margin-top:3px;font-size:10.5px;letter-spacing:.17em;color:#bcb4c7}
    .ymc-ob-tagline{margin:25px 0 0;font:600 17px/1.85 ui-serif,"Songti SC","SimSun",serif;letter-spacing:.035em;color:#ebdcc0}.ymc-ob-steps{margin-top:25px;display:flex;flex-direction:column;gap:4px}
    .ymc-ob-step{display:flex;align-items:center;gap:11px;width:100%;padding:8px 9px;border-radius:11px;border:1px solid transparent;background:transparent;color:#a8a5b9;font-family:inherit;font-size:13px;font-weight:500;line-height:1.4;text-align:left;cursor:pointer;transition:background .18s,color .18s,border-color .18s}
    .ymc-ob-step i{font:600 10px/1 ui-monospace,monospace;font-style:normal;width:25px;height:25px;display:grid;place-items:center;border-radius:8px;background:rgba(255,255,255,.055);color:#908da8;flex:none;transition:background .18s,color .18s}
    .ymc-ob-step:hover{color:#f6e9d0;background:rgba(255,224,166,.07)}.ymc-ob-step.on{color:#fff4d9;background:rgba(255,222,158,.11);border-color:rgba(255,224,166,.23);font-weight:650}.ymc-ob-step.on i{color:#2a2031;background:linear-gradient(145deg,#ffe3a4,#e8b965);box-shadow:0 0 16px rgba(244,202,126,.25)}.ymc-ob-step.done{color:#d2c39d}.ymc-ob-step.done i{color:#e6c88d;background:rgba(255,222,158,.10)}
    .ymc-ob-step:focus-visible,.ymc-ob-close:focus-visible,.ymc-ob-btn:focus-visible{outline:2px solid #d9a856;outline-offset:2px}
    .ymc-ob-aside-foot{margin-top:auto;padding-top:22px;border-top:1px solid rgba(255,255,255,.09)}.ymc-ob-aside-foot span{display:block;font:500 12px/1.8 ui-serif,"Songti SC",serif;color:#d8c8ae;letter-spacing:.03em}.ymc-ob-aside-foot small{display:block;margin-top:7px;font-size:9.5px;line-height:1.6;color:#89869e;letter-spacing:.02em}
    .ymc-ob-main{position:relative;min-width:0;display:flex;flex-direction:column;height:100%;padding:36px 36px 26px;background:radial-gradient(circle at 100% 0,rgba(211,174,108,.15),transparent 31%),radial-gradient(circle at 0 100%,rgba(142,172,214,.09),transparent 30%),#fbf7ef}
    .ymc-ob-close{position:absolute;z-index:2;top:18px;right:20px;width:33px;height:33px;border-radius:50%;border:1px solid rgba(146,115,74,.21);background:rgba(255,255,255,.42);color:#85745e;font:400 22px/1 system-ui,sans-serif;cursor:pointer;display:grid;place-items:center;transition:background .18s,color .18s}.ymc-ob-close:hover{background:#f1e6d3;color:#4d3a22}
    .ymc-ob-content{flex:1;min-height:0;overflow-y:auto;scrollbar-gutter:stable;padding-right:6px}
    .ymc-ob-eyebrow{font:700 10.5px/1.5 ui-monospace,monospace;letter-spacing:.13em;color:#a17338;margin-bottom:12px}.ymc-ob-title{margin:0;padding-right:28px;font:700 clamp(28px,3vw,35px)/1.38 ui-serif,"Songti SC","SimSun",serif;letter-spacing:.025em;color:#261f18;text-wrap:balance}.ymc-ob-lead{margin:13px 0 0;max-width:590px;color:#65594b;font-size:13.5px;line-height:1.88;letter-spacing:.01em}
    .ymc-ob-points{margin-top:22px;display:flex;flex-direction:column;gap:13px}.ymc-ob-point{display:grid;grid-template-columns:37px minmax(0,1fr);gap:13px;align-items:start}.ymc-ob-glyph{width:36px;height:36px;display:grid;place-items:center;border-radius:11px;border:1px solid rgba(165,126,68,.25);background:linear-gradient(150deg,#fff9ed,#f1e6d3);color:#996c33;font:700 15px/1 ui-serif,"Songti SC","SimSun",serif;box-shadow:0 3px 9px rgba(112,80,35,.06)}.ymc-ob-point h3{margin:1px 0 3px;color:#352b20;font:650 13.5px/1.55 inherit;letter-spacing:.015em}.ymc-ob-point p{margin:0;color:#6e6254;font-size:12.5px;line-height:1.76}
    .ymc-ob-note{margin-top:19px;padding:10px 14px;background:rgba(178,137,77,.085);border-left:2px solid #c9a56a;border-radius:0 9px 9px 0;color:#835f2f;font-size:12px;line-height:1.72}
    .ymc-ob-nav{flex:none;display:flex;align-items:center;justify-content:space-between;gap:14px;padding-top:17px;margin-top:12px;border-top:1px solid #e9decb}.ymc-ob-dots{display:flex;align-items:center;gap:5px}.ymc-ob-dots i{width:6px;height:6px;border-radius:4px;background:#d7c9b1;transition:width .24s ease,background .24s ease}.ymc-ob-dots i.on{width:19px;background:#a17338}.ymc-ob-arrows{display:flex;align-items:center;gap:8px;margin-left:auto}
    .ymc-ob-btn{border:1px solid transparent;border-radius:11px;padding:9px 15px;font-family:inherit;font-size:12.5px;font-weight:600;line-height:1.4;white-space:nowrap;cursor:pointer;transition:background .18s,transform .18s,box-shadow .18s}.ymc-ob-btn:active{transform:translateY(1px)}.ymc-ob-prev{background:transparent;color:#7d6b54;border-color:rgba(151,120,77,.23)}.ymc-ob-prev:hover{background:#f2e8d8;color:#473721}.ymc-ob-next{background:#2a221a;color:#fff5df;padding-inline:18px;box-shadow:0 5px 14px rgba(62,44,22,.16)}.ymc-ob-next:hover{background:#3b2d1d;transform:translateY(-1px)}.ymc-ob-finish{background:linear-gradient(135deg,#a47a3d,#85602e);box-shadow:0 6px 17px rgba(132,93,44,.25)}
    .ymc-ob-content::-webkit-scrollbar{width:7px}.ymc-ob-content::-webkit-scrollbar-thumb{background:#ddcfb8;border-radius:8px}.ymc-ob-content::-webkit-scrollbar-track{background:transparent}
    @keyframes ymc-ob-fade{from{opacity:0}to{opacity:1}}@keyframes ymc-ob-rise{from{opacity:0;transform:translateY(15px) scale(.982)}to{opacity:1;transform:none}}@keyframes ymc-ob-page{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}@keyframes ymc-ob-twinkle{0%,100%{opacity:.35;transform:scale(.9)}50%{opacity:.9;transform:scale(1.12)}}.ymc-ob-content{animation:ymc-ob-page .32s ease-out both}
    @media(max-height:720px){.ymc-ob-card{height:calc(100vh - 28px)}.ymc-ob-main{padding-top:27px;padding-bottom:19px}.ymc-ob-points{margin-top:15px;gap:10px}.ymc-ob-note{margin-top:13px}.ymc-ob-tagline{margin-top:17px}.ymc-ob-steps{margin-top:16px}.ymc-ob-aside-in{padding-top:25px}}
    @media(max-width:760px){.ymc-ob-backdrop{padding:10px}.ymc-ob-card{display:block;height:auto;max-height:calc(100vh - 20px);overflow-y:auto;border-radius:18px;width:min(620px,100%)}.ymc-ob-aside{min-height:0}.ymc-ob-aside-in{padding:19px 20px 13px;display:block}.ymc-ob-seal{width:35px;height:35px;border-radius:11px;font-size:18px}.ymc-ob-brand strong{font-size:18px}.ymc-ob-tagline,.ymc-ob-aside-foot{display:none}.ymc-ob-steps{margin-top:13px;flex-direction:row;flex-wrap:wrap;gap:5px}.ymc-ob-step{width:auto;padding:5px 8px 5px 6px;font-size:11px;gap:6px;border-radius:9px}.ymc-ob-step i{width:21px;height:21px;font-size:9px;border-radius:7px}.ymc-ob-sky i:nth-child(n+6){display:none}.ymc-ob-main{height:auto;padding:23px 21px 19px;display:block}.ymc-ob-close{top:14px;right:14px;width:30px;height:30px}.ymc-ob-content{overflow:visible;padding-right:0}.ymc-ob-title{font-size:27px;line-height:1.42;padding-right:22px}.ymc-ob-lead{font-size:13px;line-height:1.82}.ymc-ob-points{margin-top:17px;gap:12px}.ymc-ob-point{grid-template-columns:34px minmax(0,1fr);gap:11px}.ymc-ob-glyph{width:33px;height:33px;border-radius:10px}.ymc-ob-note{font-size:11.5px}.ymc-ob-dots{display:none}.ymc-ob-nav{margin-top:16px;padding-top:14px}.ymc-ob-arrows{width:100%;justify-content:flex-end}.ymc-ob-btn{padding:10px 15px}}
    @media(max-width:620px){.ymc-headright{display:flex}.ymc-headright .ymc-connect,.ymc-headright>code{display:none}}
    @media(prefers-reduced-motion:reduce){.ymc-ob-backdrop,.ymc-ob-backdrop *{animation:none!important;transition:none!important}}
    /* 备份列表与手动初筛 */
    .ymc-backups-panel,.ymc-events-panel{grid-column:1/-1}
    .ymc-backup-intro{margin-bottom:10px}
    .ymc-backup-list{display:flex;flex-direction:column;gap:8px}
    .ymc-backup-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 12px;border:1px solid var(--ymc-line-soft);border-radius:12px;background:color-mix(in srgb,var(--ymc-panel2) 55%,transparent)}
    .ymc-backup-row.warn{border-color:color-mix(in srgb,var(--ymc-danger) 38%,var(--ymc-line-soft))}
    .ymc-backup-main{min-width:0;display:flex;flex-direction:column;gap:3px}
    .ymc-backup-title{display:flex;align-items:baseline;gap:9px;flex-wrap:wrap}
    .ymc-backup-title strong{font-size:13px}
    .ymc-backup-title small,.ymc-backup-meta{color:var(--ymc-dim);font-size:11.5px;line-height:1.5}
    .ymc-backup-name{font:11px/1.5 ui-monospace,monospace;color:var(--ymc-dim);word-break:break-all}
    .ymc-backup-warn,.ymc-backup-result{margin:2px 0 0;font-size:12px;line-height:1.6;color:var(--ymc-dim)}
    .ymc-backup-result.good{color:var(--ymc-ok)}
    .ymc-backup-result.bad,.ymc-backup-warn{color:var(--ymc-danger)}
    .ymc-backup-actions{display:flex;gap:7px;flex-wrap:wrap;justify-content:flex-end;flex:none}
    .ymc-backup-loaderror{display:flex;align-items:center;justify-content:space-between;gap:10px;color:var(--ymc-danger);font-size:12.5px}
    .ymc-restore-danger{border:1px solid color-mix(in srgb,var(--ymc-danger) 34%,var(--ymc-line-soft));background:color-mix(in srgb,var(--ymc-danger) 7%,transparent);border-radius:12px;padding:12px 14px;font-size:12.5px;line-height:1.72}
    .ymc-restore-danger strong{display:block;margin-bottom:4px;color:var(--ymc-danger)}
    .ymc-restore-danger p{margin:4px 0 0}
    .ymc-restore-confirm{margin-top:13px;display:flex;flex-direction:column;gap:6px}
    .ymc-restore-confirm label{font-size:12.5px;font-weight:600;line-height:1.6}
    .ymc-restore-confirm input{box-sizing:border-box;width:180px;max-width:100%;border:1px solid var(--ymc-line);border-radius:9px;padding:8px 10px;background:var(--ymc-panel);color:var(--ymc-ink);font:inherit;font-size:13px;outline:none}
    .ymc-restore-confirm input:focus{border-color:var(--ymc-danger);box-shadow:0 0 0 2px color-mix(in srgb,var(--ymc-danger) 16%,transparent)}
    @media(max-width:620px){.ymc-backup-row{align-items:flex-start;flex-direction:column}.ymc-backup-actions{justify-content:flex-start}}
    .ymc-form-error{margin:8px 0;padding:8px 10px;border-radius:9px;background:color-mix(in srgb,var(--ymc-danger) 9%,transparent);border:1px solid color-mix(in srgb,var(--ymc-danger) 28%,transparent);color:var(--ymc-danger);font-size:12px;line-height:1.65}
    .ymc-maint-box{margin:16px 0 4px;padding:14px 15px;border:1px solid var(--ymc-line-soft);border-radius:13px;background:var(--ymc-panel2)}
    .ymc-maint-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px}
    .ymc-maint-head h4{margin:0;font-size:13.5px}
    .ymc-maint-note{margin:0 0 9px;padding:9px 11px;border-radius:9px;background:color-mix(in srgb,var(--ymc-ok) 9%,transparent);border:1px solid color-mix(in srgb,var(--ymc-ok) 24%,transparent);font-size:12px;line-height:1.75}
    .ymc-maint-hint{font-size:12px;color:var(--ymc-dim);line-height:1.7;margin:6px 0}
    .ymc-maint-actions{display:flex;gap:7px;flex-wrap:wrap;margin-top:10px}
    .ymc-maint-form{display:flex;flex-direction:column;gap:10px;margin-top:12px}
    .ymc-maint-center{display:flex;flex-direction:column;gap:8px}
    .ymc-maint-sub{margin:10px 0 2px;font-size:12.5px}
    .ymc-maint-cards,.ymc-maint-loglist{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:7px}
    .ymc-maint-cards li{padding:9px 11px;border:1px solid var(--ymc-line-soft);border-radius:10px;background:var(--ymc-panel)}
    .ymc-maint-cards b{display:block;font-size:12.5px;line-height:1.65;overflow-wrap:anywhere}
    .ymc-maint-cards small,.ymc-maint-loglist small{display:block;margin-top:2px;color:var(--ymc-dim);font-size:11px;line-height:1.6;overflow-wrap:anywhere}
    .ymc-maint-history{margin-top:12px}
    .ymc-maint-history summary{cursor:pointer;font-size:12px;font-weight:600;color:var(--ymc-accent-ink)}
    .ymc-maint-history ul{margin-top:8px}
    .ymc-maint-history li,.ymc-maint-loglist li{padding:8px 10px;border:1px solid var(--ymc-line-soft);border-radius:9px;background:var(--ymc-panel);font-size:11.5px;line-height:1.65}
    .ymc-maint-log b{font-size:12.5px;line-height:1.65;overflow-wrap:anywhere}
    .ymc-maint-inline{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-top:6px}
    .ymc-maint-inline input:not([type=checkbox]){flex:1 1 180px;min-width:0;width:auto;background:var(--ymc-panel2);border:1px solid var(--ymc-line);border-radius:8px;padding:6px 9px;font:inherit;font-size:12px;color:var(--ymc-ink);outline:none}
    .ymc-maint-inline input:not([type=checkbox]):focus{border-color:var(--ymc-accent)}
    .ymc-maint-check{display:flex;align-items:center;gap:5px;font-size:11.5px;color:var(--ymc-ink)}
    .ymc-maint-box .ymc-btn:disabled{opacity:.55;cursor:not-allowed}
    .ymc-maint-snaps{margin-top:12px;padding-top:10px;border-top:1px dashed var(--ymc-line-soft)}
    /* 双模式：顶部切换、启动选择、图书馆三视图 */
    .ymc-mode-dock{position:fixed;z-index:1600;top:8px;left:50%;transform:translateX(-50%);display:flex;gap:3px;padding:4px;border-radius:999px;background:rgba(30,24,17,.82);border:1px solid rgba(255,255,255,.16);box-shadow:0 8px 24px rgba(15,10,4,.28);backdrop-filter:blur(10px);-webkit-app-region:no-drag;font-family:var(--dsw-font-family,var(--dsh-font-family-text,system-ui,sans-serif));max-width:calc(100vw - 180px)}
    .ymc-mode-dock-btn{display:inline-flex;align-items:center;gap:6px;border:1px solid transparent;border-radius:999px;padding:6px 14px;font:600 12px/1.3 inherit;cursor:pointer;white-space:nowrap;transition:background .18s,color .18s,box-shadow .18s;color:#e6dccb;background:transparent}
    .ymc-mode-dock-btn:hover:not(:disabled){background:rgba(255,255,255,.12)}
    .ymc-mode-dock-btn:disabled{opacity:.6;cursor:wait}
    .ymc-mode-dock-btn .ymc-mode-dot{width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.55}
    .ymc-mode-dock-btn.companion.on{background:linear-gradient(135deg,#ffe2b3,#f2bf78);color:#4b3015;box-shadow:0 2px 8px rgba(0,0,0,.22)}
    .ymc-mode-dock-btn.work.on{background:linear-gradient(135deg,#a9c8ff,#6b95e6);color:#0d1b36;box-shadow:0 2px 8px rgba(0,0,0,.22)}
    .ymc-mode-dock-btn.on .ymc-mode-dot{opacity:1}
    .ymc-mode-chooser-backdrop{position:fixed;inset:0;z-index:1501;display:grid;place-items:center;padding:22px;background:radial-gradient(ellipse at 50% 38%,rgba(255,236,205,.18),rgba(8,12,22,.79) 62%);backdrop-filter:blur(7px);animation:ymc-fade .2s ease-out;font-family:var(--dsw-font-family,var(--dsh-font-family-text,system-ui,sans-serif));color:#251d14;text-align:left}
    .ymc-mode-chooser{position:relative;width:min(650px,100%);background:linear-gradient(160deg,#fffaf1,#f5e8d5);border:1px solid rgba(145,108,63,.22);border-radius:24px;padding:34px 34px 26px;box-shadow:0 26px 70px rgba(4,8,18,.5);box-sizing:border-box}
    .ymc-mode-chooser-x{position:absolute;top:16px;right:18px;width:32px;height:32px;border-radius:50%;border:1px solid rgba(146,115,74,.22);background:rgba(255,255,255,.45);color:#85745e;font:400 22px/1 system-ui;cursor:pointer;display:grid;place-items:center}
    .ymc-mode-chooser-x:hover:not(:disabled){background:#f0e2cc;color:#4d3a22}
    .ymc-mode-chooser-kicker{font-size:11px;font-weight:700;letter-spacing:.14em;color:#9a6b2d}
    .ymc-mode-chooser h2{margin:9px 0 0;font:650 26px/1.35 ui-serif,"Songti SC",serif;color:#2d2216}
    .ymc-mode-chooser-lead{margin:9px 0 20px;font-size:13px;line-height:1.8;color:#74604c}
    .ymc-mode-chooser-grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
    .ymc-mode-choice{display:flex;flex-direction:column;align-items:flex-start;gap:6px;padding:20px 19px;border-radius:17px;border:1px solid transparent;cursor:pointer;text-align:left;font-family:inherit;transition:transform .16s,box-shadow .16s;min-height:132px}
    .ymc-mode-choice:hover:not(:disabled){transform:translateY(-2px);box-shadow:0 12px 26px rgba(40,26,10,.18)}
    .ymc-mode-choice:disabled{opacity:.65;cursor:wait}
    .ymc-mode-choice.companion{background:linear-gradient(150deg,#ffe9c7,#f5c98e);color:#4d3014;border-color:rgba(166,111,45,.26)}
    .ymc-mode-choice.work{background:linear-gradient(150deg,#1b2c48,#101b2f);color:#dce8ff;border-color:rgba(122,163,230,.35)}
    .ymc-mode-choice-mark{display:grid;place-items:center;width:36px;height:36px;border-radius:11px;font:700 17px/1 ui-serif,"Songti SC",serif;background:rgba(255,255,255,.45);color:#6a4318}
    .ymc-mode-choice.work .ymc-mode-choice-mark{background:rgba(150,190,255,.18);color:#cbe0ff}
    .ymc-mode-choice strong{font-size:17px;font-weight:650;margin-top:3px}
    .ymc-mode-choice small{font-size:11.5px;line-height:1.6;opacity:.83}
    .ymc-mode-chooser-note{margin:16px 0 0;font-size:11.5px;line-height:1.7;color:#8c7860}
    .ymc-mode-err,.ymc-mode-toast{border-radius:11px;background:#f7e3dc;color:#8a3329;border:1px solid rgba(176,78,63,.25);padding:9px 12px;font-size:12px;line-height:1.65}
    .ymc-mode-err{margin-top:12px}
    .ymc-mode-toast{position:fixed;z-index:1601;top:58px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:10px;max-width:min(520px,calc(100vw - 32px));box-shadow:0 8px 22px rgba(20,12,4,.2);font-family:var(--dsw-font-family,var(--dsh-font-family-text,system-ui,sans-serif))}
    .ymc-mode-toast button{border:0;background:transparent;color:inherit;font:600 11.5px inherit;cursor:pointer;text-decoration:underline;white-space:nowrap}
    .ymc-view-tabs{display:flex;align-items:center;gap:10px 14px;flex-wrap:wrap;margin-bottom:12px}
    .ymc-view-tabs .ymc-segment{background:var(--ymc-panel);border:1px solid var(--ymc-line-soft);padding:4px;gap:4px;border-radius:12px}
    .ymc-view-tabs .ymc-segment button{padding:8px 15px;font-size:12.5px;border-radius:8px;font-weight:600}
    .ymc-view-tabs .ymc-segment button.on{background:var(--ymc-accent-ink);color:var(--ymc-on);box-shadow:none;font-weight:700}
    .ymc-view-note{font-size:11.5px;color:var(--ymc-dim);line-height:1.6}
    .ymc-badges{display:inline-flex;gap:4px;flex-wrap:wrap;margin-left:4px}
    .ymc-badge{display:inline-flex;align-items:center;border-radius:999px;padding:1px 7px;font-size:10px;line-height:1.65;font-weight:650;white-space:nowrap;border:1px solid transparent}
    .ymc-badge.shared{background:color-mix(in srgb,var(--ymc-accent) 14%,transparent);color:var(--ymc-accent-ink);border-color:color-mix(in srgb,var(--ymc-accent) 30%,transparent)}
    .ymc-badge.fallback{background:color-mix(in srgb,var(--ymc-warn) 14%,transparent);color:var(--ymc-warn);border-color:color-mix(in srgb,var(--ymc-warn) 32%,transparent)}
    .ymc-badge.style{background:color-mix(in srgb,var(--ymc-blue) 14%,transparent);color:var(--ymc-blue);border-color:color-mix(in srgb,var(--ymc-blue) 30%,transparent)}
    .ymc-style-box{margin-top:16px;padding:14px 15px;border-radius:14px;border:1px solid var(--ymc-line-soft);background:var(--ymc-panel2)}
    .ymc-style-box h4{margin:0 0 8px;font-size:13px;font-weight:650;color:var(--ymc-ink)}
    .ymc-style-box p{margin:4px 0;font-size:11.5px;line-height:1.7;color:var(--ymc-dim)}
    .ymc-style-version{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:9px 11px;border-radius:10px;border:1px solid var(--ymc-line-soft);background:var(--ymc-panel);margin-top:9px}
    .ymc-style-version-main{min-width:0;flex:1 1 240px}
    .ymc-style-version-main strong{display:block;font-size:12.5px;color:var(--ymc-ink)}
    .ymc-style-version-main small{display:block;margin-top:2px;font-size:11px;line-height:1.6;color:var(--ymc-dim);overflow-wrap:anywhere}
    .ymc-style-editor{margin-top:6px;display:flex;flex-direction:column;gap:10px}
    .ymc-style-editor input,.ymc-style-editor textarea{width:100%;box-sizing:border-box;background:var(--ymc-panel2);border:1px solid var(--ymc-line);border-radius:9px;padding:8px 10px;font:inherit;font-size:12.5px;color:var(--ymc-ink);outline:none}
    .ymc-style-editor textarea{min-height:120px;resize:vertical;line-height:1.7}
    .ymc-style-editor input:focus,.ymc-style-editor textarea:focus{border-color:var(--ymc-accent)}
    .ymc-style-editor label{display:flex;flex-direction:column;gap:5px;font-size:11.5px;font-weight:600;color:var(--ymc-dim)}
    .ymc-style-editor-actions{display:flex;gap:8px;flex-wrap:wrap}
    .ymc-journal-days{display:flex;flex-direction:column;gap:10px;margin:10px 0}
    .ymc-journal-day{padding:11px 13px;border:1px solid var(--ymc-line-soft);border-radius:12px;background:var(--ymc-panel2)}
    .ymc-journal-day h4{margin:0 0 6px;font-size:12px;font-weight:700;color:var(--ymc-accent-ink);letter-spacing:.04em}
    .ymc-journal-line{margin:3px 0;font-size:12px;line-height:1.75;color:var(--ymc-ink);overflow-wrap:anywhere;white-space:pre-wrap}
    @media(max-width:640px){.ymc-mode-chooser{padding:26px 20px 20px}.ymc-mode-chooser-grid{grid-template-columns:1fr}.ymc-mode-choice{min-height:104px;padding:14px 15px}.ymc-mode-dock{top:6px;max-width:calc(100vw - 24px)}.ymc-mode-dock-btn{padding:5px 10px;font-size:11px}}
    `

    function App() {
      const [tab, setTab] = useState('library')
      const [version, setVersion] = useState(0)
      const [toast, setToast] = useState(null)
      const shell = useResource('/status', version)
      const bump = () => setVersion((v) => v + 1)
      const notify = (message, kind = 'ok') => setToast({ message: String(message || ''), kind, at: Date.now() })
      useEffect(() => { if (!toast) return undefined; const t = setTimeout(() => setToast(null), 5200); return () => clearTimeout(t) }, [toast])
      const counts = (shell.data && shell.data.counts) || {}
      const badge = (key) => {
        if (key === 'inbox' && counts.pendingReview > 0) return counts.pendingReview
        if (key === 'pending' && counts.pendingOpen > 0) return counts.pendingOpen
        return null
      }
      return h('div', { className: 'ymc-root' },
        h('style', null, CSS),
        h('div', { className: 'ymc-shell' },
          h('header', { className: 'ymc-masthead' },
            h('div', { className: 'ymc-brand' }, h('div', { className: 'ymc-seal', 'aria-hidden': true }, '忆'), h('div', null, h('h1', null, '记忆核心'), h('p', null, '把值得留的收好，把还没说完的记住。'))),
            h('div', { className: 'ymc-headright' },
              h('span', { className: 'ymc-connect' + (shell.error ? ' bad' : '') }, h('i'), shell.error ? '本地记忆库接口未连上' : '已接上本地记忆库'),
              h('code', { title: (shell.data && shell.data.dataRoot) || '' }, (shell.data && shell.data.dataRoot) || '等待数据根…'),
              h('button', { type: 'button', className: 'ymc-guide-reopen', onClick: requestGuide, title: '重新打开给新朋友的使用指引' }, '使用指引'))),
          h('nav', { className: 'ymc-tabs', role: 'tablist', 'aria-label': '记忆核心栏目' }, TABS.map(([key, label, glyph], index) => {
            const b = badge(key)
            const onKeyDown = (e) => {
              let next = null
              if (e.key === 'ArrowRight') next = (index + 1) % TABS.length
              else if (e.key === 'ArrowLeft') next = (index - 1 + TABS.length) % TABS.length
              else if (e.key === 'Home') next = 0
              else if (e.key === 'End') next = TABS.length - 1
              if (next === null) return
              e.preventDefault(); setTab(TABS[next][0])
              const id = 'ymc-tab-' + TABS[next][0]
              requestAnimationFrame(() => { const el = document.getElementById(id); if (el) el.focus() })
            }
            return h('button', { key, id: 'ymc-tab-' + key, type: 'button', role: 'tab', 'aria-selected': tab === key, 'aria-controls': 'ymc-panel-' + key, tabIndex: tab === key ? 0 : -1, className: 'ymc-tab' + (tab === key ? ' on' : ''), onClick: () => setTab(key), onKeyDown }, h('span', { className: 'ymc-tab-glyph', 'aria-hidden': true }, glyph), label, b ? h('span', { className: 'ymc-tab-badge' }, b) : null)
          })),
          h('main', { className: 'ymc-panels' }, TABS.map(([key]) => h('div', { key, id: 'ymc-panel-' + key, role: 'tabpanel', 'aria-labelledby': 'ymc-tab-' + key, hidden: tab !== key },
            key === 'library' ? h(Library, { version, notify, bump }) : null,
            key === 'inbox' ? h(Inbox, { version, notify, bump }) : null,
            key === 'recall' ? h(RecallBench, { notify }) : null,
            key === 'pending' ? h(PendingLedger, { version, notify, bump }) : null,
            key === 'ops' ? h(Operations, { version, notify, bump, active: tab === 'ops' }) : null)))),
        toast ? h('div', { className: 'ymc-toast' + (toast.kind === 'error' ? ' error' : ''), role: toast.kind === 'error' ? 'alert' : 'status' }, toast.message) : null)
    }

    class PanelBoundary extends React.Component {
      constructor(props) { super(props); this.state = { error: null, info: null } }
      static getDerivedStateFromError(error) { return { error } }
      componentDidCatch(error, info) { this.setState({ info }); try { console.error('[记忆核心] 页面渲染失败', error, info) } catch (_) {} }
      render() {
        if (!this.state.error) return this.props.children
        const detail = String((this.state.error && (this.state.error.stack || this.state.error.message)) || this.state.error || '未知错误')
        return h('div', { role: 'alert', style: { padding: '32px', fontFamily: 'ui-monospace, monospace', color: '#8b1a1a', whiteSpace: 'pre-wrap', lineHeight: 1.7, overflow: 'auto', height: '100%', boxSizing: 'border-box' } },
          h('h2', { style: { fontFamily: 'sans-serif', marginTop: 0 } }, '记忆核心页面遇到了一个错误'),
          h('p', { style: { fontFamily: 'sans-serif' } }, '这不是你的记忆库坏了：数据没有被改动。请把下面这段文字发给插件维护者。'),
          h('pre', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, detail),
          h('p', { style: { fontFamily: 'sans-serif' } }, '出错的组件位置：'),
          h('pre', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, String((this.state.info && this.state.info.componentStack) || '(无组件栈)')))
      }
    }
    const BoundaryApp = () => h(PanelBoundary, null, h(App))
    const OverlayApp = () => h(PanelBoundary, null, h(OnboardingGuide))

    return {
      inject: ['slots'],
      __test: { GUIDE_KEY, GUIDE_EVENT, GUIDE_PAGES, starWheelView, starFocusView, STAR_CORE_GAP, spreadStarCores, buildStarLayout, starHoverHalo, starFlowPlan, starFlowAt, starDriftAt, starDriftMotes: STAR_DRIFT_MOTES, starCoreAlpha, starMistProfile, starMistLayers, STAR_TONE_RGB, starBucket, starToneOf, starToneRgb, starBucketProfile },
      apply(ctx) {
        const modeTheme = createModeTheme(ctx)
        if (typeof ctx.effect === 'function') {
          try {
            ctx.effect(() => () => {
              try { modeTheme.dispose() } catch (_) { /* ignore */ }
            })
          } catch (_) { /* ignore */ }
        }
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: '记忆核心' }, GlyphBook))
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, BoundaryApp))
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: PANEL_ID + '-onboarding', order: 20 }, OverlayApp))
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: PANEL_ID + '-modes', order: 19 }, () => h(PanelBoundary, null, h(ModeRuntime, { ctx, themeApi: modeTheme, layerInstance: LAYER_INSTANCE }))))
      },
    }
  },
})
