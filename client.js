/**
 * Relay Hub — Client half.
 *
 * Four surfaces, one data source:
 *   - `sidebar.panellist` + `main` keyed panel: the full accounts/credits page.
 *   - `conversation.composer.dock`: a compact always-on strip under the composer;
 *     clicking it opens a popover listing every account.
 *   - `settings.section`: per-source address and API key, which accounts show,
 *     and the plugin's own language.
 *
 * Keys live in the Host credential store; this file never sees one.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-relay-hub',
  factory(require) {
    const React = require('react')
    // Portals keep the strip's popover out of the docked composer's clipped box.
    // Read it defensively: a missing export must degrade to an inline overlay, not
    // crash the whole slot entry.
    let createPortal = null
    try {
      const ReactDOM = require('react-dom')
      if (ReactDOM !== null && typeof ReactDOM.createPortal === 'function') createPortal = ReactDOM.createPortal
    } catch {
      createPortal = null
    }
    const h = React.createElement
    const { useState, useEffect, useMemo, useCallback, useRef } = React

    const BASE = '/api/relay-hub'
    const PANEL_ID = 'relay-hub'

    // ── shared request helper ────────────────────────────────────────────────
    // The Host route requires the custom header: a cross-origin form or a bare
    // navigation cannot send it, so this doubles as a cheap CSRF guard.
    async function request(path, options) {
      const init = options ?? {}
      const response = await fetch(`${BASE}${path}`, {
        method: init.method ?? 'GET',
        headers: {
          'x-relay-hub': '1',
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        credentials: 'same-origin',
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (!response.ok) {
        const reason = payload && typeof payload.reason === 'string' ? payload.reason : `HTTP ${response.status}`
        throw new Error(reason)
      }
      return payload
    }

    // ── messages ─────────────────────────────────────────────────────────────
    // The plugin carries its own two tables so a pinned language and the GUI
    // locale never fight over which string wins.
    const MESSAGES = {
      en: {
        'app.title': 'Relay Hub',
        'app.subtitle': 'Accounts and credits from your relay gateways.',

        'panel.refresh': 'Refresh',
        'panel.refreshing': 'Refreshing…',
        'panel.loading': 'Loading…',
        'panel.updated': 'Updated {time}',
        'panel.summary': '{count} accounts visible',
        'panel.summaryCredits': '{credits} credits',
        'panel.summaryUnknown': '{count} unknown',
        'panel.hint': 'Hide or show accounts in Settings → Relay Hub.',
        'panel.emptyAll': 'No gateways are enabled. Open Settings → Relay Hub to add one.',
        'panel.off': 'Turn off',
        'panel.on': 'Turn on',
        'panel.offSection': 'Turned off',
        'panel.offHint': 'A gateway that is turned off is neither polled nor counted. Turn it back on to resume.',
        'panel.offEmpty': 'Every gateway is turned off.',
        'panel.toggleFailed': 'Could not change this gateway: {reason}',

        'strip.loading': 'Relay…',
        'strip.summary': '{totals} · {count} accounts',
        'strip.summaryOne': '{totals} · 1 account',
        'strip.openHint': 'Click to see every account',
        'strip.credits': '{credits} credits',
        'strip.unknownSuffix': '+{count}?',

        'status.ok': 'ok',
        'status.empty': 'no accounts',
        'status.unauthorized': 'key rejected',
        'status.not-running': 'not running',
        'status.not-our-service': 'wrong service',
        'status.disabled': 'disabled',
        'status.error': 'error',
        'status.low': 'low',
        'status.exhausted': 'exhausted',
        'status.cooling': 'cooling',
        'status.unknown': 'unknown',

        'source.notRunning': 'Gateway not reachable. Check the address in Settings.',
        'source.unauthorized': 'No API key stored, or the stored key was rejected.',
        'source.empty': 'The gateway reports no accounts.',
        'source.disabled': 'Disabled in Settings.',
        'source.wrongService': 'Something else answers on this port.',
        'source.nothing': 'Nothing to show.',
        'source.credits': '{credits} credits',
        'source.creditLine': '{credits} · {count} accounts',
        'source.creditLineUnknown': '{credits} · {count} accounts · {unknown} unknown',

        'popover.title': 'Relay Hub',
        'popover.close': 'Close',
        'popover.loading': 'Loading…',
        'popover.openPanel': 'Open the panel',
        'popover.total': 'Total',
        'popover.credits': '{credits} credits',
        'popover.unknownNote': '{count} account(s) have no recorded balance yet.',
        'popover.empty': 'No accounts to show. Check the keys in Settings.',

        'settings.title': 'Relay Hub',
        'settings.subtitle': 'Accounts and credits from your relay gateways.',
        'settings.gateways': 'Gateways',
        'settings.gatewaysHint':
          'Only endpoints that answer from the gateway\u2019s own records are read: DeepSeek official /user/balance, WorkBuddy /status, Qoder and Trae /credits/summary. Nothing here forces an upstream credit refresh.',
        'settings.address': 'Address',
        'settings.apiKey': 'API key',
        'settings.keyStored': 'a key is stored',
        'settings.noKey': 'no key stored',
        'settings.keyKeepHint': 'leave empty to keep the stored key',
        'settings.keyPasteHint': 'paste the gateway API key',
        'settings.keyPasteOfficial': 'paste the official API key (sk-...)',
        'settings.enabled': 'Enabled',
        'settings.test': 'Test',
        'settings.testing': 'Testing…',

        'settings.display': 'Display',
        'settings.displayHint':
          'The composer strip sits under the message box; the panel is a sidebar entry.',
        'settings.showStrip': 'Show the composer strip',
        'settings.refreshInterval': 'Refresh interval (seconds)',
        'settings.language': 'Language',
        'settings.languageHint': 'Follow the GUI language, or pin this plugin to one language.',
        'settings.languageAuto': 'Follow the GUI',

        'settings.accounts': 'Accounts shown',
        'settings.accountsHint':
          'Uncheck an account to hide it from the panel and the strip. The list is read from the gateways, so load it once and check again after adding accounts.',
        'settings.loadAccounts': 'Load accounts',
        'settings.reloadAccounts': 'Reload accounts',
        'settings.loadingAccounts': 'Loading…',
        'settings.noAccounts': 'No accounts reported.',
        'settings.noAccountsHint': 'No accounts reported. Check each gateway address and key first.',

        'settings.keyNote':
          'API keys are stored in the credential store and never written to plugin configuration. Leaving a key field empty keeps the stored key.',

        'settings.save': 'Save',
        'settings.saving': 'Saving…',
        'settings.discard': 'Discard changes',
        'settings.saved':
          'Saved. The plugin reloads to apply the new addresses; refresh the page if a row stays stale.',
        'settings.savedKeyErrors': 'Saved, but some keys failed: {errors}',
        'settings.testOk': '{id}: reachable, {count} accounts, {credits}.',
        'settings.testCredits': '{credits} credits',
        'settings.loading': 'Loading…',

        'reason.noAddress': 'no address',
        'reason.notRunning': 'not running',
        'reason.wrongService': 'wrong service',
        'reason.noKey': 'no API key configured',
        'reason.keyRejected': 'key rejected',
        'reason.http': 'HTTP {code}',
      },
      zh: {
        'app.title': '反代账号总览',
        'app.subtitle': '各反代网关的账号与积分。',

        'panel.refresh': '刷新',
        'panel.refreshing': '刷新中…',
        'panel.loading': '加载中…',
        'panel.updated': '更新于 {time}',
        'panel.summary': '显示 {count} 个账号',
        'panel.summaryCredits': '{credits} 积分',
        'panel.summaryUnknown': '{count} 个未知',
        'panel.hint': '在「设置 → 反代账号总览」里选择显示哪些账号。',
        'panel.emptyAll': '没有启用任何网关。打开「设置 → 反代账号总览」添加。',
        'panel.off': '停用',
        'panel.on': '启用',
        'panel.offSection': '已停用',
        'panel.offHint': '停用后不再查询该网关，也不计入合计与常驻条。',
        'panel.offEmpty': '所有网关都已停用。',
        'panel.toggleFailed': '切换这个网关失败：{reason}',

        'strip.loading': '读取中…',
        'strip.summary': '{totals} · {count} 个账号',
        'strip.summaryOne': '{totals} · 1 个账号',
        'strip.openHint': '点击查看全部账号',
        'strip.credits': '{credits} 积分',
        'strip.unknownSuffix': '+{count}?',

        'status.ok': '正常',
        'status.empty': '无账号',
        'status.unauthorized': '密钥无效',
        'status.not-running': '未启动',
        'status.not-our-service': '服务不匹配',
        'status.disabled': '已停用',
        'status.error': '错误',
        'status.low': '偏低',
        'status.exhausted': '已耗尽',
        'status.cooling': '冷却中',
        'status.unknown': '未知',

        'source.notRunning': '网关连不上，请检查设置里的地址。',
        'source.unauthorized': '没有保存 API 密钥，或保存的密钥已被拒绝。',
        'source.empty': '网关报告没有任何账号。',
        'source.disabled': '已在设置里停用。',
        'source.wrongService': '这个端口上应答的不是该网关。',
        'source.nothing': '没有可显示的内容。',
        'source.credits': '{credits} 积分',
        'source.creditLine': '{credits} · {count} 个账号',
        'source.creditLineUnknown': '{credits} · {count} 个账号 · {unknown} 个未知',

        'popover.title': '反代账号总览',
        'popover.close': '关闭',
        'popover.loading': '加载中…',
        'popover.openPanel': '打开面板',
        'popover.total': '合计',
        'popover.credits': '{credits} 积分',
        'popover.unknownNote': '有 {count} 个账号尚无余额记录。',
        'popover.empty': '没有可显示的账号。请先在设置里检查密钥。',

        'settings.title': '反代账号总览',
        'settings.subtitle': '各反代网关的账号与积分。',
        'settings.gateways': '网关',
        'settings.gatewaysHint':
          '只读取网关自身记录里已有的数据：DeepSeek 官方 /user/balance，WorkBuddy /status，Qoder 与 Trae /credits/summary。不会触发任何上游积分刷新。',
        'settings.address': '地址',
        'settings.apiKey': 'API 密钥',
        'settings.keyStored': '已保存密钥',
        'settings.noKey': '未保存密钥',
        'settings.keyKeepHint': '留空则保留已保存的密钥',
        'settings.keyPasteHint': '粘贴网关的 API 密钥',
        'settings.keyPasteOfficial': '粘贴官方 API Key（sk- 开头）',
        'settings.enabled': '启用',
        'settings.test': '测试',
        'settings.testing': '测试中…',

        'settings.display': '显示',
        'settings.displayHint': '常驻条在输入框下方；面板是侧栏的一个入口。',
        'settings.showStrip': '显示输入框下方的常驻条',
        'settings.refreshInterval': '刷新间隔（秒）',
        'settings.language': '语言',
        'settings.languageHint': '跟随界面语言，或给本插件固定一种语言。',
        'settings.languageAuto': '跟随界面',

        'settings.accounts': '显示的账号',
        'settings.accountsHint':
          '取消勾选即从面板和常驻条隐藏。账号列表从网关读取，新增账号后请重新加载一次。',
        'settings.loadAccounts': '加载账号',
        'settings.reloadAccounts': '重新加载账号',
        'settings.loadingAccounts': '加载中…',
        'settings.noAccounts': '没有报告任何账号。',
        'settings.noAccountsHint': '没有报告任何账号。请先检查各网关地址与密钥。',

        'settings.keyNote':
          'API 密钥保存在凭据库中，不会写入插件配置。密钥输入框留空则保留原有密钥。',

        'settings.save': '保存',
        'settings.saving': '保存中…',
        'settings.discard': '放弃修改',
        'settings.saved': '已保存。插件会重载以应用新地址；若某行仍显示旧值请刷新页面。',
        'settings.savedKeyErrors': '已保存，但部分密钥失败：{errors}',
        'settings.testOk': '{id}：可连通，{count} 个账号，{credits}。',
        'settings.testCredits': '{credits} 积分',
        'settings.loading': '加载中…',

        'reason.noAddress': '未填写地址',
        'reason.notRunning': '未启动',
        'reason.wrongService': '服务不匹配',
        'reason.noKey': '未配置 API 密钥',
        'reason.keyRejected': '密钥被拒绝',
        'reason.http': 'HTTP {code}',
      },
    }

    const LANGUAGES = ['auto', 'zh', 'en']

    /** Fill `{hole}` placeholders; an unknown hole stays visible rather than vanishing. */
    function format(template, values) {
      if (values === undefined || values === null) return template
      return String(template).replace(/\{(\w+)\}/g, (whole, name) =>
        values[name] === undefined ? whole : String(values[name]))
    }

    function normalizeLanguage(value) {
      return typeof value === 'string' && LANGUAGES.includes(value) ? value : 'auto'
    }

    // The GUI locale is read from the optional `locale` service. `auto` follows
    // it; a pinned mode ignores it. Kept in a module variable so slot `label`
    // thunks — which run outside any component — can resolve it too.
    let guiLocale

    /** Read the active locale id from the locale service in whichever shape it offers. */
    function readLocale(locale) {
      if (locale === undefined || locale === null) return undefined
      try {
        const snapshot = typeof locale.getSnapshot === 'function' ? locale.getSnapshot() : undefined
        const active = snapshot?.locale ?? snapshot?.id ?? (typeof snapshot === 'string' ? snapshot : undefined)
        if (typeof active === 'string') return active
        if (typeof locale.getLocale === 'function') {
          const value = locale.getLocale()
          if (typeof value === 'string') return value
        }
      } catch {
        return undefined
      }
      return undefined
    }

    function resolveLanguage(pinned) {
      const mode = normalizeLanguage(pinned)
      if (mode === 'zh' || mode === 'en') return mode
      if (typeof guiLocale === 'string' && guiLocale.toLowerCase().startsWith('zh')) return 'zh'
      return 'en'
    }

    function translate(language, key, values) {
      const template = MESSAGES[language]?.[key] ?? MESSAGES.en[key] ?? key
      return format(template, values)
    }

    // The pinned language lives in plugin config, so it arrives with a snapshot.
    // This tiny store lets every surface pick up a change without prop drilling.
    const languageStore = {
      pinned: 'auto',
      listeners: new Set(),
    }

    function setPinnedLanguage(value) {
      const next = normalizeLanguage(value)
      if (languageStore.pinned === next) return
      languageStore.pinned = next
      for (const listener of languageStore.listeners) listener(next)
    }

    /**
     * The translator for the current surface. Re-renders on a language change
     * and when the GUI locale switches under `auto`.
     */
    function useTranslate() {
      const [pinned, setPinned] = useState(languageStore.pinned)
      const [localeTick, setLocaleTick] = useState(0)

      useEffect(() => {
        languageStore.listeners.add(setPinned)
        return () => { languageStore.listeners.delete(setPinned) }
      }, [])

      // `locale` is optional; without it `auto` stays on the boot-time value.
      useEffect(() => {
        const locale = serviceCtx?.get?.('locale')
        if (locale === undefined || locale === null || typeof locale.subscribe !== 'function') return undefined
        let active = true
        const sync = () => {
          if (!active) return
          // Re-read the locale itself: the service has already switched by the
          // time it notifies, so a boot-time copy would pin `auto` to the old one.
          const next = readLocale(locale)
          if (typeof next === 'string') guiLocale = next
          setLocaleTick(value => value + 1)
        }
        const unsubscribe = locale.subscribe(sync)
        sync()
        return () => { active = false; if (typeof unsubscribe === 'function') unsubscribe() }
      }, [])

      const language = useMemo(
        () => resolveLanguage(pinned),
        [pinned, localeTick],
      )

      const t = useCallback((key, values) => translate(language, key, values), [language])
      return { t, language }
    }

    // ── styles (theme tokens only; no literal surface colours) ───────────────
    const S = {
      surface: {
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: '10px',
      },
      page: {
        height: '100%',
        overflowY: 'auto',
        padding: '24px 28px 64px',
        color: 'var(--dsw-alias-label-primary)',
        boxSizing: 'border-box',
      },
      header: {
        display: 'flex',
        alignItems: 'baseline',
        gap: '12px',
        flexWrap: 'wrap',
        marginBottom: '4px',
      },
      title: { fontSize: '17px', fontWeight: 600, margin: 0 },
      muted: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      toolbar: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        flexWrap: 'wrap',
        margin: '14px 0 20px',
      },
      button: (disabled, primary) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        padding: '5px 12px',
        borderRadius: '7px',
        border: `1px solid ${primary ? 'transparent' : 'var(--dsw-alias-border-l2)'}`,
        background: primary ? 'var(--dsw-alias-brand-primary)' : 'transparent',
        color: primary ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        lineHeight: '18px',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        whiteSpace: 'nowrap',
      }),
      sourceCard: {
        padding: '14px 16px',
        marginBottom: '12px',
      },
      sourceHead: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        flexWrap: 'wrap',
        marginBottom: '10px',
      },
      sourceName: { fontSize: '13px', fontWeight: 600 },
      // The turned-off box is a footnote, not a card: no dot, no columns, one row
      // per gateway with a single button, so several off pools cost one screen band.
      offBox: {
        background: 'transparent',
        borderStyle: 'dashed',
      },
      offHead: {
        display: 'flex',
        alignItems: 'baseline',
        gap: '10px',
        flexWrap: 'wrap',
        marginBottom: '2px',
      },
      offRow: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '7px 0',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
        fontSize: '12px',
      },
      offName: { fontSize: '12px', fontWeight: 600 },
      dot: (color) => ({
        width: '7px',
        height: '7px',
        borderRadius: '50%',
        background: color,
        flex: '0 0 auto',
      }),
      badge: (color) => ({
        padding: '1px 7px',
        borderRadius: '999px',
        border: `1px solid ${color}`,
        color,
        fontSize: '11px',
        lineHeight: '16px',
        whiteSpace: 'nowrap',
      }),
      row: {
        display: 'grid',
        gridTemplateColumns: 'minmax(120px, 1.3fr) 76px 92px 88px 1fr',
        alignItems: 'center',
        gap: '10px',
        padding: '7px 0',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
        fontSize: '12px',
      },
      num: { textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
      empty: {
        padding: '10px 0',
        fontSize: '12px',
        color: 'var(--dsw-alias-label-secondary)',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
      },
      // composer strip: one compact pill, right-aligned under the composer
      stripTrack: {
        display: 'flex',
        justifyContent: 'flex-end',
        alignItems: 'center',
        width: '100%',
        boxSizing: 'border-box',
        padding: '0 2px 2px',
      },
      strip: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        maxWidth: '100%',
        padding: '2px 10px',
        borderRadius: '999px',
        border: '1px solid var(--dsw-alias-border-l1)',
        fontSize: '11px',
        lineHeight: '16px',
        color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        cursor: 'pointer',
        background: 'transparent',
        fontFamily: 'inherit',
        textAlign: 'left',
        boxSizing: 'border-box',
      },
      stripValue: {
        color: 'var(--dsw-alias-label-primary)',
        fontVariantNumeric: 'tabular-nums',
      },
      // the popover
      popoverLayer: {
        position: 'fixed',
        inset: '0',
        zIndex: 60,
      },
      popover: {
        position: 'fixed',
        zIndex: 61,
        width: '440px',
        maxWidth: 'calc(100vw - 24px)',
        maxHeight: '60vh',
        overflowY: 'auto',
        padding: '12px 14px',
        borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-overlay)',
        color: 'var(--dsw-alias-label-primary)',
        boxShadow: '0 10px 30px var(--dsw-alias-border-l1)',
        boxSizing: 'border-box',
        fontSize: '12px',
      },
      popoverHead: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        marginBottom: '10px',
      },
      popoverTitle: { fontSize: '13px', fontWeight: 600 },
      popoverClose: {
        marginLeft: 'auto',
        padding: '2px 8px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '11px',
        cursor: 'pointer',
        fontFamily: 'inherit',
      },
      popoverGroup: {
        marginTop: '10px',
        paddingTop: '10px',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
      },
      // The pool name must read as a section header, not as another account row:
      // account names sit at 12px with no fill, so the header gets a filled band,
      // a hairline, and uppercase tracking to separate the two levels.
      popoverGroupHead: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        marginBottom: '4px',
        padding: '5px 9px',
        borderRadius: '6px',
        background: 'var(--dsw-alias-bg-layer-2)',
      },
      popoverGroupName: {
        fontSize: '11px',
        fontWeight: 700,
        letterSpacing: '0.06em',
        textTransform: 'uppercase',
        color: 'var(--dsw-alias-label-primary)',
      },
      popoverGroupRows: { paddingLeft: '9px' },
      popoverFoot: {
        display: 'flex',
        alignItems: 'center',
        gap: '10px',
        marginTop: '12px',
        paddingTop: '10px',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
      },
      // settings page
      section: { marginBottom: '26px', maxWidth: '760px' },
      sectionTitle: { fontSize: '13px', fontWeight: 600, margin: '0 0 3px' },
      sectionHint: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', margin: '0 0 12px', lineHeight: '1.6' },
      field: { marginBottom: '12px' },
      label: { display: 'block', fontSize: '12px', marginBottom: '4px' },
      input: {
        width: '100%',
        padding: '6px 9px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        boxSizing: 'border-box',
        fontFamily: 'inherit',
      },
      select: {
        padding: '5px 9px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        fontFamily: 'inherit',
      },
      inline: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      notice: (kind) => ({
        marginTop: '12px',
        padding: '8px 11px',
        borderRadius: '7px',
        fontSize: '12px',
        lineHeight: '1.55',
        border: `1px solid ${kind === 'error' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-state-success-primary)'}`,
        color: kind === 'error' ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-primary)',
      }),
      checkbox: { display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', cursor: 'pointer' },
    }

    const STATE_COLOR = {
      ok: 'var(--dsw-alias-state-success-primary)',
      low: 'var(--dsw-alias-state-warn-primary)',
      exhausted: 'var(--dsw-alias-state-error-primary)',
      disabled: 'var(--dsw-alias-state-error-primary)',
      cooling: 'var(--dsw-alias-state-warn-primary)',
      unknown: 'var(--dsw-alias-state-idle-primary)',
    }

    const SOURCE_COLOR = {
      ok: 'var(--dsw-alias-state-success-primary)',
      empty: 'var(--dsw-alias-state-idle-primary)',
      unauthorized: 'var(--dsw-alias-state-error-primary)',
      'not-running': 'var(--dsw-alias-state-idle-primary)',
      'not-our-service': 'var(--dsw-alias-state-warn-primary)',
      disabled: 'var(--dsw-alias-state-idle-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
    }

    // Aggregating several gates into one dot needs an order: the strip reports the
    // worst state it saw, so a single dead gateway cannot hide behind healthy ones.
    const SEVERITY = {
      ok: 0,
      empty: 1,
      'not-running': 2,
      disabled: 2,
      'not-our-service': 3,
      unauthorized: 4,
      error: 4,
    }

    const REALM_LABEL = { cn: 'CN', global: 'INTL' }

    function formatCredits(value) {
      if (value === null || value === undefined) return '—'
      const rounded = Math.round(value * 10) / 10
      return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
    }

    /** Money keeps its currency mark; credits stay a bare count. */
    const CURRENCY_MARK = { CNY: '¥', USD: '$' }

    function formatMoney(currency, value) {
      if (value === null || value === undefined) return '—'
      const rounded = Math.round(value * 100) / 100
      const amount = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2)
      return `${CURRENCY_MARK[currency] ?? `${currency} `}${amount}`
    }

    /** One row's balance in its own unit: `¥110` for money, `500` for credits. */
    function formatBalance(account) {
      return account.unit === 'money'
        ? formatMoney(account.currency, account.remain)
        : formatCredits(account.remain)
    }

    /**
     * Fold a set of account rows into totals.
     *
     * Credits and money never share a sum: `credits` counts abstract gateway
     * credits, `money` holds one entry per currency. Adding the two would print a
     * number that corresponds to nothing.
     */
    function totalsOfAccounts(accounts) {
      let credits = 0
      let hasCredits = false
      let unknown = 0
      const money = new Map()
      for (const account of accounts) {
        if (account.remain === null || account.remain === undefined) { unknown += 1; continue }
        if (account.unit === 'money') {
          const currency = account.currency ?? 'CNY'
          money.set(currency, (money.get(currency) ?? 0) + account.remain)
          continue
        }
        credits += account.remain
        hasCredits = true
      }
      return {
        credits: hasCredits ? Math.round(credits * 10) / 10 : null,
        money: [...money].map(([currency, value]) => ({ currency, value: Math.round(value * 100) / 100 })),
        unknown,
      }
    }

    /**
     * Render the `totals` object exactly as the server sends it
     * (`{ remain, money: [{ currency, remain }] }`). The `/test` reply and any
     * raw `/overview` payload use that shape, while local folding uses
     * `totalsOfAccounts`, which names its fields `credits`/`value`.
     */
    function describeServerTotals(totals, t, creditsKey) {
      const credits = totals?.remain ?? null
      const money = (totals?.money ?? []).map(entry => ({ currency: entry.currency, value: entry.remain }))
      return describeTotals({ credits, money }, t, creditsKey)
    }

    /**
     * `882.4 积分 · ¥110` — the money part is omitted when nothing is money, and
     * the credits part is omitted when every visible row is money.
     *
     * `t` is the translator and `creditsKey` names the message that wraps the
     * bare credit count, so the fragment follows the active language.
     */
    function describeTotals(totals, t, creditsKey) {
      const parts = []
      if (totals.credits !== null) {
        parts.push(t(creditsKey, { credits: formatCredits(totals.credits) }))
      }
      for (const entry of totals.money) parts.push(formatMoney(entry.currency, entry.value))
      return parts.join(' · ')
    }

    // ── one shared snapshot for every surface ────────────────────────────────
    // The panel, the strip and the popover are mounted independently and can be
    // on screen at the same time; a per-component poller would multiply every
    // request. This module-level store owns the only timer and the only in-flight
    // request, and fans the result out to whoever is subscribed.
    const store = {
      snapshot: { loading: true, data: null, error: null },
      listeners: new Set(),
      inflight: null,
      timer: null,
      seconds: 0,
    }

    function publish(next) {
      store.snapshot = next
      for (const listener of store.listeners) listener(next)
    }

    /** Pull the snapshot; concurrent callers share one request unless a refresh is forced. */
    function pull(force) {
      if (store.inflight !== null && force !== true) return store.inflight
      const task = (async () => {
        try {
          const data = await request(`/overview${force === true ? '?refresh=1' : ''}`)
          setPinnedLanguage(data?.config?.language)
          publish({ loading: false, data, error: null })
          armTimer()
          return data
        } catch (error) {
          publish({ loading: false, data: null, error: String(error?.message ?? error) })
          return null
        } finally {
          store.inflight = null
        }
      })()
      store.inflight = task
      return task
    }

    /** (Re)arm the interval; re-armed only when the configured interval changes. */
    function armTimer() {
      const seconds = Math.max(15, Number(store.snapshot.data?.config?.refreshSeconds ?? 60))
      if (store.timer !== null && store.seconds === seconds) return
      if (store.timer !== null) clearInterval(store.timer)
      store.seconds = seconds
      store.timer = setInterval(() => {
        // A hidden page has no reader; stop paying for polls until it returns.
        if (typeof document !== 'undefined' && document.hidden) return
        void pull(false)
      }, seconds * 1000)
    }

    function disarmTimer() {
      if (store.timer === null) return
      clearInterval(store.timer)
      store.timer = null
      store.seconds = 0
    }

    /**
     * Subscribe to the shared snapshot. `enabled === false` unsubscribes without
     * clearing the last snapshot, so a surface that hides itself keeps its data.
     */
    function useOverview(enabled = true) {
      const [snapshot, setSnapshot] = useState(store.snapshot)

      useEffect(() => {
        if (!enabled) return undefined
        store.listeners.add(setSnapshot)
        // Another surface may have loaded while this one was mounting.
        setSnapshot(store.snapshot)
        if (store.timer === null) armTimer()
        if (store.snapshot.data === null && store.inflight === null) void pull(false)
        return () => {
          store.listeners.delete(setSnapshot)
          if (store.listeners.size === 0) disarmTimer()
        }
      }, [enabled])

      return { ...snapshot, reload: pull }
    }

    /** Flatten a snapshot into the account rows the UI shows, honouring the hidden list. */
    function visibleRows(sources, hiddenAccounts) {
      const hidden = new Set(hiddenAccounts ?? [])
      const rows = []
      for (const source of sources ?? []) {
        for (const account of source.accounts ?? []) {
          const key = `${source.id}:${account.id}`
          if (hidden.has(key)) continue
          rows.push({ ...account, sourceId: source.id, sourceLabel: source.label, key })
        }
      }
      return rows
    }

    /** Visible accounts for one source, plus the totals of exactly those accounts. */
    function visibleAccountsOf(source, hiddenAccounts) {
      const hidden = new Set(hiddenAccounts ?? [])
      const accounts = (source.accounts ?? []).filter(account => !hidden.has(`${source.id}:${account.id}`))
      return { accounts, totals: totalsOfAccounts(accounts) }
    }

    // ── the panel: full page in the main column ──────────────────────────────
    function RelayHubPanel() {
      const { loading, data, error, reload } = useOverview(true)
      const { t } = useTranslate()
      const [busy, setBusy] = useState(false)
      // Which gateway is mid-toggle, so only its own control goes disabled.
      const [busyId, setBusyId] = useState(null)
      const [toggleError, setToggleError] = useState(null)

      const hidden = data?.config?.hiddenAccounts ?? []
      const rows = useMemo(() => visibleRows(data?.sources, hidden), [data, hidden])
      const totalRemain = useMemo(() => totalsOfAccounts(rows), [rows])

      const refresh = useCallback(async () => {
        setBusy(true)
        try {
          await reload(true)
        } finally {
          setBusy(false)
        }
      }, [reload])

      /**
       * Turn one gateway on or off without leaving the panel.
       *
       * Only `{id, enabled}` is posted: the Host keeps every field the request
       * omits, so the address and the stored key survive. The reload afterwards is
       * what makes the change visible, because the Host stops polling a gateway the
       * moment it is turned off.
       */
      const toggleSource = useCallback(async (id, enabled) => {
        setBusyId(id)
        setToggleError(null)
        try {
          await request('/config', { method: 'POST', body: { sources: [{ id, enabled }] } })
          await reload(true)
        } catch (error) {
          setToggleError(t('panel.toggleFailed', { reason: String(error?.message ?? error) }))
        } finally {
          setBusyId(null)
        }
      }, [reload, t])

      const totalsText = describeTotals(totalRemain, t, 'panel.summaryCredits')
      const summary = data === null
        ? ''
        : [
            t('panel.summary', { count: rows.length }),
            totalsText === '' ? null : totalsText,
            totalRemain.unknown > 0 ? t('panel.summaryUnknown', { count: totalRemain.unknown }) : null,
          ].filter(Boolean).join(' · ')

      // Split the snapshot so a gateway that is turned off costs one compact row
      // instead of a full card. `enabled` is the Host's own field; falling back to
      // the status keeps this working against a Host that predates it.
      const allSources = data?.sources ?? []
      const isOff = source => source.enabled === false || source.status === 'disabled'
      const active = allSources.filter(source => !isOff(source))
      const switchedOff = allSources.filter(isOff)

      return h('div', { style: S.page },
        h('div', { style: S.header },
          h('h1', { style: S.title }, t('app.title')),
          h('span', { style: S.muted }, summary),
        ),
        h('div', { style: S.toolbar },
          h('button', {
            type: 'button',
            style: S.button(busy || loading, true),
            disabled: busy || loading,
            onClick: refresh,
          }, busy ? t('panel.refreshing') : t('panel.refresh')),
          data === null ? null : h('span', { style: S.muted },
            t('panel.updated', { time: new Date(data.fetchedAt).toLocaleTimeString() })),
          h('span', { style: { ...S.muted, marginLeft: 'auto' } }, t('panel.hint')),
        ),

        error !== null ? h('div', { style: S.notice('error') }, error) : null,
        toggleError !== null ? h('div', { style: S.notice('error') }, toggleError) : null,
        loading && data === null ? h('div', { style: S.muted }, t('panel.loading')) : null,

        active.map(source => h(SourceCard, {
          key: source.id,
          source,
          hidden,
          t,
          busy: busyId === source.id,
          onToggle: () => toggleSource(source.id, false),
        })),

        data !== null && allSources.length === 0
          ? h('div', { style: S.muted }, t('panel.emptyAll'))
          : null,
        data !== null && allSources.length > 0 && active.length === 0
          ? h('div', { style: S.muted }, t('panel.offEmpty'))
          : null,

        switchedOff.length === 0 ? null : h('section', { style: { ...S.surface, ...S.sourceCard, ...S.offBox } },
          h('div', { style: S.offHead },
            h('span', { style: S.sourceName }, t('panel.offSection')),
            h('span', { style: { ...S.muted, marginLeft: 'auto' } }, t('panel.offHint')),
          ),
          switchedOff.map(source => h('div', { key: source.id, style: S.offRow },
            h('span', { style: S.dot('var(--dsw-alias-state-idle-primary)') }),
            h('span', { style: S.offName }, source.label),
            h('span', { style: S.muted }, source.baseUrl),
            h('button', {
              type: 'button',
              style: { ...S.button(busyId === source.id, false), marginLeft: 'auto' },
              disabled: busyId === source.id,
              onClick: () => toggleSource(source.id, true),
            }, t('panel.on')),
          )),
        ),
      )
    }

    function SourceCard({ source, hidden, t, busy, onToggle }) {
      const color = SOURCE_COLOR[source.status] ?? 'var(--dsw-alias-state-idle-primary)'
      const { accounts, totals } = visibleAccountsOf(source, hidden)

      const emptyText = source.status === 'not-running' ? t('source.notRunning')
        : source.status === 'unauthorized' ? t('source.unauthorized')
          : source.status === 'empty' ? t('source.empty')
            : source.status === 'disabled' ? t('source.disabled')
              : source.status === 'not-our-service' ? t('source.wrongService')
                : t('source.nothing')

      const headline = accounts.length === 0
        ? ''
        : (() => {
            const text = describeTotals(totals, t, 'source.credits')
            return totals.unknown > 0
              ? t('source.creditLineUnknown', {
                  credits: text === '' ? '—' : text,
                  count: accounts.length,
                  unknown: totals.unknown,
                })
              : text
          })()

      return h('section', { style: { ...S.surface, ...S.sourceCard } },
        h('div', { style: S.sourceHead },
          h('span', { style: S.dot(color) }),
          h('span', { style: S.sourceName }, source.label),
          h('span', { style: S.badge(color) }, t(`status.${source.status}`)),
          h('span', { style: S.muted }, source.baseUrl),
          h('span', { style: { ...S.muted, marginLeft: 'auto' } }, headline),
          typeof onToggle === 'function'
            ? h('button', {
                type: 'button',
                style: S.button(busy, false),
                disabled: busy === true,
                title: t('panel.off'),
                onClick: onToggle,
              }, t('panel.off'))
            : null,
        ),
        source.error !== null && source.error !== undefined
          ? h('div', { style: S.muted }, source.error)
          : null,
        accounts.length === 0
          ? h('div', { style: S.empty }, emptyText)
          : accounts.map(account => h(AccountRow, { key: account.id, account, source, t })),
      )
    }

    function AccountRow({ account, source, t }) {
      const color = STATE_COLOR[account.state] ?? STATE_COLOR.unknown
      const isMoney = account.unit === 'money'
      const usage = account.remain !== null && account.size !== null && account.size > 0
        ? `${formatCredits(account.used ?? 0)} / ${formatCredits(account.size)}`
        : account.used !== null ? formatCredits(account.used) : '—'
      const note = account.note ?? (account.state !== 'ok' ? t(`status.${account.state}`) : '')
      // A money row already names its currency in the amount (`¥110`), so the
      // realm column would only repeat it. Credits still show cn/INTL there.
      const realm = isMoney ? '—' : REALM_LABEL[account.realm] ?? account.realm ?? '—'
      return h('div', { style: S.row },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '7px', minWidth: 0 } },
          h('span', { style: S.dot(color) }),
          h('span', {
            style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            title: account.name,
          }, account.name),
        ),
        h('span', { style: S.muted }, realm),
        h('span', { style: S.num }, formatBalance(account)),
        h('span', { style: S.num, color: 'var(--dsw-alias-label-secondary)' }, usage),
        h('span', { style: S.muted }, note),
      )
    }

    // ── the composer strip + its account popover ─────────────────────────────
    /**
     * The strip is one click target. Its popover lists every visible account and
     * is portalled to `document.body`: the docked composer contains its children,
     * so a fixed overlay rendered inline would be clipped.
     */
    function RelayHubStrip() {
      const { data, error } = useOverview(true)
      const { t } = useTranslate()
      const [open, setOpen] = useState(false)
      const [anchor, setAnchor] = useState(null)
      const rootRef = useRef(null)

      const close = useCallback(() => setOpen(false), [])

      const toggle = useCallback(() => {
        const node = rootRef.current
        const rect = node !== null && typeof node.getBoundingClientRect === 'function'
          ? node.getBoundingClientRect()
          // Without a measurable node (first paint, or a host that did not attach
          // the ref) fall back to the bottom-left corner rather than refusing to
          // open: a misplaced popover beats a dead click.
          : { left: 24, top: (window.innerHeight ?? 800) - 140, width: 0 }
        setAnchor({ left: rect.left, top: rect.top, width: rect.width })
        setOpen(value => !value)
      }, [])

      // Escape and outside clicks close the popover; listeners exist only while open.
      useEffect(() => {
        if (!open) return undefined
        const onKey = event => { if (event.key === 'Escape') close() }
        const onPointer = event => {
          const node = rootRef.current
          if (node !== null && typeof node.contains === 'function' && node.contains(event.target)) return
          close()
        }
        document.addEventListener('keydown', onKey)
        document.addEventListener('mousedown', onPointer, true)
        return () => {
          document.removeEventListener('keydown', onKey)
          document.removeEventListener('mousedown', onPointer, true)
        }
      }, [open, close])

      // A surface that hides itself must also drop its popover.
      const hiddenByConfig = data !== null && data.config?.showInComposerDock === false
      useEffect(() => {
        if (hiddenByConfig && open) setOpen(false)
      }, [hiddenByConfig, open])

      if (error !== null) {
        return h('div', { style: S.stripTrack },
          h('div', { style: { ...S.strip, cursor: 'default' } },
            h('span', null, `${t('popover.title')}: ${error}`)))
      }
      if (hiddenByConfig) return null

      if (data === null) {
        return h('div', { style: S.stripTrack },
          h('div', { style: { ...S.strip, cursor: 'default' } }, h('span', null, t('strip.loading'))))
      }

      const groups = (data.sources ?? []).filter(source => source.status !== 'disabled')
      if (groups.length === 0) return null

      const hiddenAccounts = data.config?.hiddenAccounts ?? []

      // Fold every pool into one line. The strip is a summary, not a table: at the
      // composer's width a per-gateway breakdown would either wrap or scroll, and
      // the popover already carries the per-account detail. Credits and money are
      // summed separately — see totalsOfAccounts.
      const summary = groups.reduce((acc, source) => {
        const { accounts, totals } = visibleAccountsOf(source, hiddenAccounts)
        if (totals.credits !== null) {
          acc.credits += totals.credits
          acc.hasCredits = true
        }
        for (const entry of totals.money) {
          acc.money.set(entry.currency, (acc.money.get(entry.currency) ?? 0) + entry.value)
        }
        acc.unknown += totals.unknown
        acc.accounts += accounts.length
        if ((SEVERITY[source.status] ?? 0) > (SEVERITY[acc.worst] ?? 0)) acc.worst = source.status
        return acc
      }, { credits: 0, hasCredits: false, money: new Map(), unknown: 0, accounts: 0, worst: 'ok' })

      const color = SOURCE_COLOR[summary.worst] ?? 'var(--dsw-alias-state-idle-primary)'
      // A colour alone is not enough: when one pool is broken the pill must say so,
      // otherwise "500 credits" reads as a healthy total.
      const suffix = summary.worst === 'ok' ? '' : ` · ${t(`status.${summary.worst}`)}`
      const totalsText = describeTotals(
        { credits: summary.hasCredits ? Math.round(summary.credits * 10) / 10 : null,
          money: [...summary.money].map(([currency, value]) => ({ currency, value: Math.round(value * 100) / 100 })) },
        t,
        'strip.credits',
      )
      const totals = totalsText
        + (summary.unknown > 0 ? t('strip.unknownSuffix', { count: summary.unknown }) : '')
      const label = summary.accounts === 0
        ? t(`status.${summary.worst}`)
        : t(summary.accounts === 1 ? 'strip.summaryOne' : 'strip.summary', {
            totals,
            count: summary.accounts,
          }) + suffix

      const popoverNode = open && anchor !== null
        ? h(RelayHubPopover, {
            anchor,
            sources: groups,
            hiddenAccounts,
            onClose: close,
            t,
          })
        : null
      // The docked composer clips its children, so the overlay is portalled to the
      // document body; without a portal it still renders, just inside that box.
      const popover = popoverNode !== null && createPortal !== null
        ? createPortal(popoverNode, document.body)
        : popoverNode

      return h('div', { ref: rootRef, style: S.stripTrack },
        h('button', {
          type: 'button',
          style: S.strip,
          onClick: toggle,
          title: t('strip.openHint'),
          'aria-expanded': open ? 'true' : 'false',
          'aria-label': `${label} — ${t('strip.openHint')}`,
        },
          h('span', { style: S.dot(color) }),
          h('span', { style: S.stripValue }, label),
        ),
        popover,
      )
    }

    function RelayHubPopover({ anchor, sources, hiddenAccounts, onClose, t }) {
      // Above the strip when there is room, below it otherwise; the composer sits
      // near the bottom of the viewport, so above is the common case.
      const estimated = 320
      const above = anchor.top > estimated + 24
      const style = {
        ...S.popover,
        left: `${Math.max(12, Math.min(anchor.left, (window.innerWidth ?? 1200) - 452))}px`,
        ...(above
          ? { bottom: `${Math.max(12, (window.innerHeight ?? 800) - anchor.top + 8)}px` }
          : { top: `${anchor.top + 28}px` }),
      }

      const rows = visibleRows(sources, hiddenAccounts)
      const total = totalsOfAccounts(rows)

      return h('div', null,
        h('div', { style: S.popoverLayer, onClick: onClose, 'aria-hidden': 'true' }),
        h('div', { style, role: 'dialog', 'aria-label': t('popover.title') },
          h('div', { style: S.popoverHead },
            h('span', { style: S.popoverTitle }, t('popover.title')),
            h('button', { type: 'button', style: S.popoverClose, onClick: onClose }, t('popover.close')),
          ),

          rows.length === 0
            ? h('div', { style: S.muted }, t('popover.empty'))
            : sources.map(source => {
                const { accounts, totals } = visibleAccountsOf(source, hiddenAccounts)
                if (accounts.length === 0) return null
                const color = SOURCE_COLOR[source.status] ?? 'var(--dsw-alias-state-idle-primary)'
                const line = describeTotals(totals, t, 'source.credits')
                return h('div', { key: source.id, style: S.popoverGroup },
                  h('div', { style: S.popoverGroupHead },
                    h('span', { style: S.dot(color) }),
                    h('span', { style: S.popoverGroupName }, source.label),
                    h('span', { style: { ...S.muted, marginLeft: 'auto', fontSize: '11px' } },
                      totals.unknown > 0
                        ? t('source.creditLineUnknown', {
                            credits: line === '' ? '—' : line,
                            count: accounts.length,
                            unknown: totals.unknown,
                          })
                        : line),
                  ),
                  h('div', { style: S.popoverGroupRows },
                    accounts.map(account => h(AccountRow, { key: account.id, account, source, t })),
                  ),
                )
              }),

          rows.length === 0 ? null : h('div', { style: S.popoverFoot },
            h('span', { style: S.muted }, t('popover.total')),
            h('span', { style: { ...S.num, fontSize: '13px', fontWeight: 600 } },
              describeTotals(total, t, 'popover.credits')),
            total.unknown > 0
              ? h('span', { style: S.muted }, t('popover.unknownNote', { count: total.unknown }))
              : null,
          ),
        ),
      )
    }

    // ── the settings page ────────────────────────────────────────────────────
    function RelayHubSettings({ close }) {
      const { t } = useTranslate()
      const [state, setState] = useState({ loading: true, data: null, error: null })
      const [drafts, setDrafts] = useState({})
      const [hidden, setHidden] = useState([])
      const [options, setOptions] = useState({
        showInComposerDock: true,
        refreshSeconds: 60,
        language: 'auto',
      })
      const [busy, setBusy] = useState(null)
      const [notice, setNotice] = useState(null)
      const [accounts, setAccounts] = useState(null)

      const load = useCallback(async () => {
        try {
          const data = await request('/config')
          setState({ loading: false, data, error: null })
          setHidden(data.config?.hiddenAccounts ?? [])
          setPinnedLanguage(data.config?.language)
          setOptions({
            showInComposerDock: data.config?.showInComposerDock !== false,
            refreshSeconds: data.config?.refreshSeconds ?? 60,
            language: normalizeLanguage(data.config?.language),
          })
          const next = {}
          for (const source of data.sources ?? []) {
            next[source.id] = { baseUrl: source.baseUrl, enabled: source.enabled, key: '' }
          }
          setDrafts(next)
        } catch (error) {
          setState({ loading: false, data: null, error: String(error?.message ?? error) })
        }
      }, [])

      useEffect(() => { void load() }, [load])

      const patchDraft = (id, patch) => {
        setDrafts(current => ({ ...current, [id]: { ...current[id], ...patch } }))
      }

      const save = async () => {
        setBusy('save')
        setNotice(null)
        try {
          const sources = (state.data?.sources ?? []).map(source => ({
            id: source.id,
            baseUrl: drafts[source.id]?.baseUrl ?? source.baseUrl,
            enabled: drafts[source.id]?.enabled !== false,
            key: drafts[source.id]?.key ?? '',
          }))
          const result = await request('/config', {
            method: 'POST',
            body: { sources, hiddenAccounts: hidden, ...options },
          })
          setPinnedLanguage(options.language)
          setNotice({
            kind: result.keyErrors?.length > 0 ? 'error' : 'ok',
            text: result.keyErrors?.length > 0
              ? t('settings.savedKeyErrors', { errors: result.keyErrors.join('; ') })
              : t('settings.saved'),
          })
          await load()
        } catch (error) {
          setNotice({ kind: 'error', text: String(error?.message ?? error) })
        } finally {
          setBusy(null)
        }
      }

      const test = async (id) => {
        setBusy(`test:${id}`)
        setNotice(null)
        try {
          const result = await request('/test', {
            method: 'POST',
            body: { id, baseUrl: drafts[id]?.baseUrl, key: drafts[id]?.key ?? '' },
          })
          setNotice({
            kind: result.ok ? 'ok' : 'error',
            text: result.ok
              ? t('settings.testOk', {
                  id,
                  count: result.accounts,
                  credits: describeServerTotals(result.totals, t, 'settings.testCredits'),
                })
              : `${id}: ${result.reason}${result.detail ? ` (${result.detail})` : ''}`,
          })
        } catch (error) {
          setNotice({ kind: 'error', text: `${id}: ${String(error?.message ?? error)}` })
        } finally {
          setBusy(null)
        }
      }

      // Load the account list once so the visibility checkboxes have names to show.
      const loadAccounts = async () => {
        setBusy('accounts')
        setNotice(null)
        try {
          const data = await request('/overview?refresh=1')
          const list = []
          for (const source of data.sources ?? []) {
            for (const account of source.accounts ?? []) {
              list.push({
                key: `${source.id}:${account.id}`,
                sourceLabel: source.label,
                name: account.name,
                remain: account.remain,
                unit: account.unit,
                currency: account.currency,
              })
            }
          }
          setAccounts(list)
          if (list.length === 0) setNotice({ kind: 'error', text: t('settings.noAccountsHint') })
        } catch (error) {
          setNotice({ kind: 'error', text: String(error?.message ?? error) })
        } finally {
          setBusy(null)
        }
      }

      if (state.loading) return h('div', { style: S.page }, h('div', { style: S.muted }, t('settings.loading')))
      if (state.error !== null) {
        return h('div', { style: S.page }, h('div', { style: S.notice('error') }, state.error))
      }

      return h('div', { style: S.page },
        h('div', { style: S.header },
          h('h1', { style: S.title }, t('settings.title')),
          h('span', { style: S.muted }, t('settings.subtitle')),
        ),
        h('div', { style: { ...S.muted, margin: '6px 0 22px' } }, t('settings.keyNote')),

        h('section', { style: S.section },
          h('h2', { style: S.sectionTitle }, t('settings.gateways')),
          h('p', { style: S.sectionHint }, t('settings.gatewaysHint')),
          (state.data.sources ?? []).map(source => h('div', {
            key: source.id,
            style: { ...S.surface, padding: '12px 14px', marginBottom: '10px' },
          },
            h('div', { style: { ...S.inline, marginBottom: '9px' } },
              h('span', { style: S.sourceName }, source.label),
              h('span', { style: S.muted }, source.kind),
              h('label', { style: { ...S.checkbox, marginLeft: 'auto' } },
                h('input', {
                  type: 'checkbox',
                  checked: drafts[source.id]?.enabled !== false,
                  onChange: event => patchDraft(source.id, { enabled: event.target.checked }),
                }),
                t('settings.enabled'),
              ),
            ),
            h('div', { style: S.field },
              h('label', { style: S.label }, t('settings.address')),
              h('input', {
                style: S.input,
                type: 'text',
                spellCheck: false,
                value: drafts[source.id]?.baseUrl ?? '',
                // A relay gateway is a local HTTP box; the official API is HTTPS.
                placeholder: source.kind === 'deepseek' ? 'https://api.deepseek.com' : 'http://host:port',
                onChange: event => patchDraft(source.id, { baseUrl: event.target.value }),
              }),
            ),
            h('div', { style: S.field },
              h('label', { style: S.label },
                t('settings.apiKey'),
                h('span', { style: { ...S.muted, marginLeft: '8px' } },
                  source.keyConfigured ? t('settings.keyStored') : t('settings.noKey')),
              ),
              h('div', { style: S.inline },
                h('input', {
                  style: { ...S.input, flex: '1 1 260px', width: 'auto' },
                  type: 'password',
                  autoComplete: 'off',
                  value: drafts[source.id]?.key ?? '',
                  // The official API key is an `sk-...` string, not a gateway token; say so.
                  placeholder: source.keyConfigured
                    ? t('settings.keyKeepHint')
                    : t(source.kind === 'deepseek' ? 'settings.keyPasteOfficial' : 'settings.keyPasteHint'),
                  onChange: event => patchDraft(source.id, { key: event.target.value }),
                }),
                h('button', {
                  type: 'button',
                  style: S.button(busy !== null, false),
                  disabled: busy !== null,
                  onClick: () => test(source.id),
                }, busy === `test:${source.id}` ? t('settings.testing') : t('settings.test')),
              ),
            ),
          )),
        ),

        h('section', { style: S.section },
          h('h2', { style: S.sectionTitle }, t('settings.display')),
          h('p', { style: S.sectionHint }, t('settings.displayHint')),
          h('label', { style: S.checkbox },
            h('input', {
              type: 'checkbox',
              checked: options.showInComposerDock,
              onChange: event => setOptions(current => ({ ...current, showInComposerDock: event.target.checked })),
            }),
            t('settings.showStrip'),
          ),
          h('div', { style: { ...S.field, marginTop: '12px' } },
            h('label', { style: S.label }, t('settings.refreshInterval')),
            h('input', {
              style: { ...S.input, width: '120px' },
              type: 'number',
              min: 15,
              max: 600,
              value: options.refreshSeconds,
              onChange: event => setOptions(current => ({
                ...current,
                refreshSeconds: Number(event.target.value) || 60,
              })),
            }),
          ),
          h('div', { style: { ...S.field, marginTop: '12px' } },
            h('label', { style: S.label }, t('settings.language')),
            h('select', {
              style: S.select,
              value: options.language,
              onChange: event => {
                const value = normalizeLanguage(event.target.value)
                setOptions(current => ({ ...current, language: value }))
                // Preview immediately; Save persists it.
                setPinnedLanguage(value)
              },
            },
              h('option', { value: 'auto' }, t('settings.languageAuto')),
              h('option', { value: 'zh' }, '中文'),
              h('option', { value: 'en' }, 'English'),
            ),
            h('p', { style: { ...S.sectionHint, margin: '6px 0 0' } }, t('settings.languageHint')),
          ),
        ),

        h('section', { style: S.section },
          h('h2', { style: S.sectionTitle }, t('settings.accounts')),
          h('p', { style: S.sectionHint }, t('settings.accountsHint')),
          h('button', {
            type: 'button',
            style: S.button(busy !== null, false),
            disabled: busy !== null,
            onClick: loadAccounts,
          }, busy === 'accounts'
            ? t('settings.loadingAccounts')
            : accounts === null ? t('settings.loadAccounts') : t('settings.reloadAccounts')),
          accounts === null ? null : h('div', { style: { marginTop: '12px' } },
            accounts.length === 0 ? h('div', { style: S.muted }, t('settings.noAccounts')) : null,
            accounts.map(entry => h('label', {
              key: entry.key,
              style: { ...S.checkbox, display: 'flex', padding: '5px 0' },
            },
              h('input', {
                type: 'checkbox',
                checked: !hidden.includes(entry.key),
                onChange: event => setHidden(current =>
                  event.target.checked
                    ? current.filter(value => value !== entry.key)
                    : [...new Set([...current, entry.key])]),
              }),
              h('span', null, `${entry.sourceLabel} · ${entry.name}`),
              h('span', { style: { ...S.muted, marginLeft: 'auto' } }, formatBalance(entry)),
            )),
          ),
        ),

        notice !== null ? h('div', { style: S.notice(notice.kind) }, notice.text) : null,

        h('div', { style: { ...S.toolbar, marginTop: '20px' } },
          h('button', {
            type: 'button',
            style: S.button(busy !== null, true),
            disabled: busy !== null,
            onClick: save,
          }, busy === 'save' ? t('settings.saving') : t('settings.save')),
          h('button', {
            type: 'button',
            style: S.button(busy !== null, false),
            disabled: busy !== null,
            onClick: () => { void load() },
          }, t('settings.discard')),
        ),
      )
    }

    // ── sidebar icon ─────────────────────────────────────────────────────────
    function RelayHubIcon({ size, active }) {
      const edge = size ?? 18
      return h('svg', {
        width: edge,
        height: edge,
        viewBox: '0 0 20 20',
        fill: 'none',
        'aria-hidden': 'true',
        style: { display: 'block' },
      },
        h('circle', {
          cx: 6, cy: 6, r: 3.1,
          stroke: 'currentColor',
          strokeWidth: active ? 2.1 : 1.7,
          opacity: active ? 1 : 0.75,
        }),
        h('circle', {
          cx: 14, cy: 6, r: 3.1,
          stroke: 'currentColor',
          strokeWidth: active ? 2.1 : 1.7,
          opacity: active ? 0.7 : 0.45,
        }),
        h('circle', {
          cx: 10, cy: 14.2, r: 3.1,
          stroke: 'currentColor',
          strokeWidth: active ? 2.1 : 1.7,
          opacity: active ? 0.85 : 0.6,
        }),
      )
    }

    // The Host `apply` runs once per plugin load; client surfaces read services
    // through this reference because they are registered as plain components.
    let serviceCtx

    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        serviceCtx = ctx
        guiLocale = readLocale(ctx.get?.('locale'))

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, RelayHubPanel))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 30,
          label: () => translate(resolveLanguage(languageStore.pinned), 'app.title'),
        }, RelayHubIcon))

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'relay-hub-strip',
          order: 5,
        }, RelayHubStrip))

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'relay-hub',
          order: 30,
          label: () => translate(resolveLanguage(languageStore.pinned), 'app.title'),
        }, RelayHubSettings))
      },
    }
  },
})
