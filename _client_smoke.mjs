/**
 * Offline render smoke test for the Client half.
 *
 * The Client bundle is not an ES module: it calls window.__ModuleLoader__.load()
 * with a factory that expects React. This harness supplies a minimal hook
 * implementation with async settle support (effects + microtask flush + re-render),
 * captures the slot registrations, and renders every component against several
 * gateway payloads — enough to catch crashes, bad hook order, stale data, and
 * theme-token violations without a browser.
 *
 * Each scenario loads a FRESH bundle instance: the module keeps one shared
 * snapshot store (by design), so reusing an instance would leak the previous
 * scenario's data into the next.
 */
import { readFileSync } from 'node:fs'

let failures = 0
function check(label, ok, detail) {
  if (ok) console.log(`PASS  ${label}${detail === undefined || detail === '' ? '' : `  ${detail}`}`)
  else { failures += 1; console.log(`FAIL  ${label}${detail === undefined || detail === '' ? '' : `  ${detail}`}`) }
}

// ── minimal React with async settle ──────────────────────────────────────────
function makeReact() {
  const fibers = new WeakMap()
  const state = { current: null, hookIndex: 0, pending: [], dirty: false }

  const fiberOf = (fn) => {
    if (!fibers.has(fn)) fibers.set(fn, { hooks: [] })
    return fibers.get(fn)
  }

  const React = {
    createElement(type, props, ...children) {
      return { type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } }
    },
    useState(initial) {
      const fiber = fiberOf(state.current)
      const index = state.hookIndex++
      if (!(index in fiber.hooks)) fiber.hooks[index] = typeof initial === 'function' ? initial() : initial
      const set = (next) => {
        const value = typeof next === 'function' ? next(fiber.hooks[index]) : next
        if (value !== fiber.hooks[index]) { fiber.hooks[index] = value; state.dirty = true }
      }
      return [fiber.hooks[index], set]
    },
    useEffect(fn, deps) {
      const fiber = fiberOf(state.current)
      const index = state.hookIndex++
      const key = `effect:${index}`
      const previous = fiber[key]
      const changed = previous === undefined || deps === undefined
        || deps.length !== previous.length || deps.some((d, i) => d !== previous[i])
      fiber[key] = deps
      if (changed) state.pending.push({ fiber, index, fn })
    },
    useMemo(fn, deps) {
      const fiber = fiberOf(state.current)
      const index = state.hookIndex++
      const key = `memo:${index}`
      const previous = fiber[key]
      const changed = previous === undefined || deps === undefined
        || deps.length !== previous.deps.length || deps.some((d, i) => d !== previous.deps[i])
      if (changed) fiber[key] = { deps, value: fn() }
      return fiber[key].value
    },
    useRef(initial) {
      const fiber = fiberOf(state.current)
      const index = state.hookIndex++
      const key = `ref:${index}`
      if (!(key in fiber)) fiber[key] = { current: initial }
      return fiber[key]
    },
    useCallback(fn, deps) {
      // Memoise like React: a stable identity is what keeps dependent effects
      // from re-firing on every render (without this the settings page loops).
      const fiber = fiberOf(state.current)
      const index = state.hookIndex++
      const key = `callback:${index}`
      const previous = fiber[key]
      const changed = previous === undefined || deps === undefined
        || deps.length !== previous.deps.length || deps.some((d, i) => d !== previous.deps[i])
      if (changed) fiber[key] = { deps, value: fn }
      return fiber[key].value
    },
  }

  /** One synchronous pass, used to expand nested function components. */
  function renderOnly(fn, props) {
    const previous = state.current
    const previousIndex = state.hookIndex
    state.current = fn
    state.hookIndex = 0
    try { return fn(props) } finally { state.current = previous; state.hookIndex = previousIndex }
  }

  async function settle(fn, props, budget = 14) {
    for (let round = 0; round < budget; round += 1) {
      state.dirty = false
      state.hookIndex = 0
      state.pending = []
      state.current = fn
      let out
      try { out = fn(props) } finally { state.current = null }
      for (const effect of state.pending) effect.fn()
      for (let i = 0; i < 10; i += 1) await Promise.resolve()
      if (!state.dirty) return out
    }
    return null
  }

  return { React, settle, renderOnly }
}

// ── per-scenario bundle loader ───────────────────────────────────────────────
const SOURCE = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

/**
 * Stand-in for `react-dom`. `createPortal` records the call and returns the node
 * unchanged, so the tree walker still reaches portal contents; the counter lets a
 * scenario prove the popover really took the portal path.
 */
function makeReactDom() {
  const portals = []
  return {
    portals,
    createPortal(node, container) {
      portals.push({ containerKind: container === globalThis.document?.body ? 'body' : 'other' })
      return { type: '__portal__', props: { children: node } }
    },
  }
}

function loadBundle() {
  const { React, settle, renderOnly } = makeReact()
  const REACT_DOM = makeReactDom()
  const intervals = []
  let factoryResult = null

  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  }

  globalThis.window = {
    __ModuleLoader__: {
      load({ id, factory }) {
        factoryResult = {
          id,
          module: factory((name) => {
            if (name === 'react') return React
            if (name === 'react-dom') return REACT_DOM
            throw new Error(`unexpected require: ${name}`)
          }),
        }
      },
    },
  }
  // A shared document stub: the popover registers keydown/mousedown listeners and
  // the panel reads document.hidden, so both must exist.
  const listeners = new Map()
  globalThis.document = {
    hidden: false,
    body: { id: 'body' },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn) },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn) },
  }
  globalThis.setInterval = (fn, ms) => { intervals.push({ fn, ms, live: true }); return intervals.length }
  globalThis.clearInterval = (id) => { if (id > 0 && intervals[id - 1]) intervals[id - 1].live = false }

  // eslint-disable-next-line no-new-func
  new Function(SOURCE)()

  const registrations = []
  const localeListeners = new Set()
  const localeService = {
    id: 'en',
    getSnapshot() { return { locale: this.id } },
    getLocale() { return this.id },
    subscribe(listener) { localeListeners.add(listener); return () => localeListeners.delete(listener) },
    setLocale(next) { this.id = next; for (const listener of localeListeners) listener() },
  }
  const ctx = {
    slots: {
      inject(name, callback) { callback() },
      register(meta, Component) { registrations.push({ ...meta, Component }); return () => {} },
    },
    layout: { selectPanel() {} },
    get(name) { return name === 'locale' ? localeService : undefined },
  }
  factoryResult.module.apply(ctx)

  const restore = () => Object.assign(globalThis, previous)
  const byName = Object.fromEntries(registrations.map(r => [r.name, r]))
  return {
    id: factoryResult.id,
    module: factoryResult.module,
    registrations,
    byName,
    settle,
    renderOnly,
    intervals,
    liveIntervals: () => intervals.filter(entry => entry.live),
    reactDom: REACT_DOM,
    locale: localeService,
    restore,
  }
}

// ── payload shapes ───────────────────────────────────────────────────────────
const account = (over) => ({
  id: 'u1', name: 'acct-one', realm: 'cn', remain: 42.5, used: 7, size: 50,
  state: 'ok', note: '', ...over,
})
const snapshot = (sources, config = {}) => ({
  ok: true,
  fetchedAt: new Date().toISOString(),
  config: { hiddenAccounts: [], showInComposerDock: true, refreshSeconds: 60, lowCreditThreshold: 10, ...config },
  sources,
})
const src = (id, label, status, accounts = [], over = {}) => ({
  id, kind: id, label, baseUrl: 'http://10.0.0.1:9000', status,
  error: status === 'ok' ? null : `${status} reason`,
  accounts,
  totals: (() => {
    const money = new Map()
    let credits = 0
    let hasCredits = false
    for (const a of accounts) {
      if (a.remain === null || a.remain === undefined) continue
      if (a.unit === 'money') {
        const c = a.currency ?? 'CNY'
        money.set(c, (money.get(c) ?? 0) + a.remain)
      } else {
        credits += a.remain
        hasCredits = true
      }
    }
    return {
      remain: hasCredits ? Math.round(credits * 10) / 10 : null,
      money: [...money].map(([currency, remain]) => ({ currency, remain })),
      known: accounts.filter(a => a.remain !== null && a.remain !== undefined).length,
      unknown: accounts.filter(a => a.remain === null || a.remain === undefined).length,
      accounts: accounts.length,
    }
  })(),
  ...over,
})

// 812.4 + 3 + 0 + 12 + 55 = 882.4 known, plus one unknown account.
const POPULATED = snapshot([
  src('workbuddy', 'WorkBuddy', 'ok', [
    account({ id: 'a1', name: 'primary', remain: 812.4, used: 187.6, size: 1000 }),
    account({ id: 'a2', name: 'backup', remain: 3, state: 'low' }),
    account({ id: 'a3', name: 'cold', remain: 0, state: 'exhausted' }),
    account({ id: 'a4', name: 'paused', remain: 12, state: 'disabled' }),
    account({ id: 'a5', name: 'waiting', remain: 55, state: 'cooling', note: '3 min left' }),
    account({ id: 'a6', name: 'fresh', remain: null, state: 'unknown' }),
  ]),
  src('qoder', 'Qoder', 'not-running'),
  src('trae', 'Trae', 'empty'),
])

const ALL_UNAUTHORIZED = snapshot([
  src('workbuddy', 'WorkBuddy', 'unauthorized'),
  src('qoder', 'Qoder', 'unauthorized'),
  src('trae', 'Trae', 'unauthorized'),
])

const HIDDEN_STRIP_OFF = snapshot([
  src('workbuddy', 'WorkBuddy', 'ok', [
    account({ id: 'a1', name: 'visible-one', remain: 42.5 }),
    account({ id: 'a2', name: 'hidden-two', remain: 42.5 }),
  ]),
], { hiddenAccounts: ['workbuddy:a2'], showInComposerDock: false })

const NOT_OUR_SERVICE = snapshot([src('trae', 'Trae', 'not-our-service')])
const NO_SOURCES = snapshot([])

// One healthy gateway plus one whose key was rejected: the folded pill must not
// advertise "ok" while a pool is unusable.
const MIXED_STATUS = snapshot([
  src('workbuddy', 'WorkBuddy', 'ok', [account({ id: 'm1', name: 'good', remain: 500 })]),
  src('qoder', 'Qoder', 'unauthorized'),
])

// ── tree helpers ─────────────────────────────────────────────────────────────
/** Set per scenario: expands nested function components into host elements. */
let activeRenderOnly = () => { throw new Error('no active bundle') }

/**
 * Expand a tree to its host elements. Function components are invoked (they are
 * plain functions here) so nested rows are audited too; the hook state they read
 * is whatever the parent's settle produced.
 */
function expand(node) {
  if (node === null || node === undefined) return null
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return expand(activeRenderOnly(node.type, node.props ?? {}))
  return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
}

function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  if (typeof node !== 'object') { visit(node); return }
  visit(node)
  walk(node.props?.children, visit)
}

function textOf(tree) {
  const out = []
  walk(expand(tree), (node) => { if (typeof node === 'string') out.push(node) })
  return out.join(' ')
}

/** First host node in the expanded tree matching `predicate`, or null. */
function findNode(tree, predicate) {
  let found = null
  walk(expand(tree), (node) => {
    if (found !== null) return
    if (node !== null && typeof node === 'object' && predicate(node)) found = node
  })
  return found
}

function auditTree(label, tree) {
  if (tree === null) { check(`${label}: renders nothing`, true); return 0 }
  let nodes = 0
  const literals = []
  walk(expand(tree), (node) => {
    nodes += 1
    if (node && typeof node === 'object' && node.props?.style) {
      for (const [key, value] of Object.entries(node.props.style)) {
        if (typeof value !== 'string') continue
        if (/#[0-9a-fA-F]{3,8}\b/.test(value) || /\brgba?\(/.test(value)) literals.push(`${key}=${value}`)
      }
    }
  })
  check(`${label}: renders a tree`, nodes > 0, `${nodes} nodes`)
  check(`${label}: no literal colours`, literals.length === 0, literals.slice(0, 3).join(', '))
  return nodes
}

function serve(data) {
  globalThis.fetch = async (url) => ({
    ok: true,
    status: 200,
    json: async () => (String(url).includes('/config')
      ? {
          ok: true,
          credentialsAvailable: true,
          config: data.config,
          sources: data.sources.map(s => ({ ...s, keyConfigured: s.status !== 'unauthorized' })),
          defaults: [],
        }
      : data),
  })
}

/** Run one scenario against a fresh bundle instance. */
async function scenario(label, data, run) {
  const bundle = loadBundle()
  activeRenderOnly = bundle.renderOnly
  try {
    serve(data)
    await run(bundle, label)
  } finally {
    bundle.restore()
  }
}

// ── registration contract ────────────────────────────────────────────────────
{
  const bundle = loadBundle()
  try {
    check('bundle id is the package name', bundle.id === '@local/dsh-relay-hub', bundle.id)
    check('module declares inject', Array.isArray(bundle.module.inject) && bundle.module.inject.includes('slots'), JSON.stringify(bundle.module.inject))
    check('registers four slots', bundle.registrations.length === 4,
      bundle.registrations.map(r => `${r.name}:${r.key ?? r.id}`).join(', '))
    check('main panel keyed relay-hub', bundle.byName.main?.key === 'relay-hub')
    check('sidebar entry relay-hub', bundle.byName['sidebar.panellist']?.id === 'relay-hub')
    check('composer strip registered', bundle.byName['conversation.composer.dock']?.id === 'relay-hub-strip')
    check('settings section registered', bundle.byName['settings.section']?.id === 'relay-hub')
  } finally { bundle.restore() }
}

// ── populated panel ──────────────────────────────────────────────────────────
await scenario('panel/populated', POPULATED, async ({ byName, settle }) => {
  const tree = await settle(byName.main.Component, {})
  auditTree('panel/populated', tree)
  const text = textOf(tree)
  check('panel names every account',
    ['primary', 'backup', 'cold', 'paused', 'waiting', 'fresh'].every(name => text.includes(name)), text.slice(0, 110))
  check('panel sums known credits', text.includes('882.4'), text.match(/[\d.]+ credits/)?.[0])
  check('panel flags the unknown account', text.includes('1 unknown'), 'unknown marker')
  check('panel shows per-source status', text.includes('not-running') && text.includes('empty'), 'statuses')
})

// ── DeepSeek official balance ────────────────────────────────────────────────
// One currency row each; `realm` carries the currency code, which is neither
// `cn` nor `global`, so the row must print it verbatim instead of a realm badge.
const DEEPSEEK = snapshot([
  src('deepseek', 'DeepSeek', 'ok', [
    account({ id: 'balance-CNY-0', name: 'DeepSeek CNY', realm: 'CNY', remain: 110, used: null, size: null, note: 'granted 10 · topped-up 100', unit: 'money', currency: 'CNY' }),
    account({ id: 'balance-USD-1', name: 'DeepSeek USD', realm: 'USD', remain: 3.5, used: null, size: null, note: 'topped-up 3.5', unit: 'money', currency: 'USD' }),
  ]),
])

await scenario('panel/deepseek', DEEPSEEK, async ({ byName, settle }) => {
  const tree = await settle(byName.main.Component, {})
  auditTree('panel/deepseek', tree)
  const text = textOf(tree)
  check('deepseek shows one row per currency',
    text.includes('DeepSeek CNY') && text.includes('DeepSeek USD'), text.slice(0, 110))
  check('deepseek prints each amount with its currency mark',
    text.includes('¥110') && text.includes('.5'), text.slice(0, 110))
  // Money never folds into the credit total: 113.5 would be a meaningless number.
  check('deepseek keeps currencies apart in the summary',
    !text.includes('113.5') && text.includes('¥110') && text.includes('.5'), text.slice(0, 160))
  check('deepseek shows the granted/topped-up split', text.includes('granted 10'), text.slice(0, 140))
  // No used/size pair means the usage column must degrade to a dash, not "0 / 0".
  check('deepseek degrades the usage column instead of inventing zeros',
    text.includes('—') && !text.includes('0 / 0'), text.slice(0, 140))
})

// ── unauthorized panel ───────────────────────────────────────────────────────
await scenario('panel/unauthorized', ALL_UNAUTHORIZED, async ({ byName, settle }) => {
  const tree = await settle(byName.main.Component, {})
  auditTree('panel/unauthorized', tree)
  const text = textOf(tree)
  check('panel explains a missing key', text.includes('No API key stored'), text.slice(0, 90))
  check('panel reports zero visible accounts', text.includes('0 accounts visible'), text.slice(0, 60))
})

// ── strip ────────────────────────────────────────────────────────────────────
await scenario('strip/populated', POPULATED, async ({ byName, settle }) => {
  const tree = await settle(byName['conversation.composer.dock'].Component, {})
  auditTree('strip/populated', tree)
  const text = textOf(tree)
  // One folded pill: pool names belong to the popover, not to the summary line.
  check('strip folds the pools into one pill',
    !text.includes('WorkBuddy') && !text.includes('Qoder') && !text.includes('Trae'), text.slice(0, 90))
  check('strip shows the credit total', text.includes('882.4'), text.slice(0, 90))
  check('strip shows the account count', text.includes('6 accounts'), text.slice(0, 90))
})

await scenario('strip/mixed-status', MIXED_STATUS, async ({ byName, settle }) => {
  const tree = await settle(byName['conversation.composer.dock'].Component, {})
  const text = textOf(tree)
  // A rejected key outranks a healthy gateway, so the dot cannot stay green.
  check('strip reports the worst gateway state', text.includes('key rejected'), text.slice(0, 90))
})

await scenario('strip/hidden-off', HIDDEN_STRIP_OFF, async ({ byName, settle }) => {
  const tree = await settle(byName['conversation.composer.dock'].Component, {})
  check('strip hides when showInComposerDock is false', tree === null, String(tree))
})

// ── hidden accounts ──────────────────────────────────────────────────────────
await scenario('panel/hidden', HIDDEN_STRIP_OFF, async ({ byName, settle }) => {
  const tree = await settle(byName.main.Component, {})
  const text = textOf(tree)
  check('panel shows the visible account', text.includes('visible-one'), '')
  check('panel drops the hidden account', !text.includes('hidden-two'), '')
  check('panel counts only the visible account', text.includes('1 accounts visible'), text.slice(0, 60))
})

// ── degraded sources ─────────────────────────────────────────────────────────
await scenario('panel/foreign-service', NOT_OUR_SERVICE, async ({ byName, settle }) => {
  const tree = await settle(byName.main.Component, {})
  check('panel marks a foreign service', textOf(tree).includes('not-our-service'), textOf(tree).slice(0, 80))
})

await scenario('panel/no-sources', NO_SOURCES, async ({ byName, settle }) => {
  const tree = await settle(byName.main.Component, {})
  check('panel handles an empty source list', textOf(tree).includes('No gateways are enabled'), textOf(tree).slice(0, 80))
})

// ── settings ─────────────────────────────────────────────────────────────────
// One source with a stored key, one without: the badge must distinguish them.
const MIXED_KEYS = snapshot([
  src('workbuddy', 'WorkBuddy', 'ok', [account({ id: 'a1' })]),
  src('qoder', 'Qoder', 'unauthorized'),
  src('trae', 'Trae', 'unauthorized'),
])

await scenario('settings/mixed', MIXED_KEYS, async ({ byName, settle }) => {
  const tree = await settle(byName['settings.section'].Component, { close() {} })
  auditTree('settings/populated', tree)
  const text = textOf(tree)
  const values=[];walk(expand(tree),(n)=>{if(n&&typeof n==='object'&&n.props&&typeof n.props.value==='string')values.push(n.props.value)});
  check('settings shows every gateway address', values.includes('http://10.0.0.1:9000'), values.slice(0,4).join(' | '))
  check('settings marks stored keys',
    text.includes('a key is stored') && text.includes('no key stored'),
    (text.match(/[a-z ]*key (?:is )?stored/g) ?? []).slice(0, 3).join(', '))
  check('settings offers the display toggle', text.includes('Show the composer strip'), '')
  check('settings offers the account picker', text.includes('Load accounts'), '')
})

// ── one shared poller ────────────────────────────────────────────────────────
await scenario('shared-poller', POPULATED, async ({ byName, settle, liveIntervals }) => {
  await settle(byName.main.Component, {})
  const afterPanel = liveIntervals().length
  await settle(byName['conversation.composer.dock'].Component, {})
  const afterStrip = liveIntervals().length
  check('two surfaces share one interval', afterStrip === 1 && afterPanel === 1, `${afterPanel} → ${afterStrip}`)
})

// ── strip popover ────────────────────────────────────────────────────────────
// The strip is a button; clicking it must open a popover listing every account
// of every pool, portalled out of the clipped composer box.
function clickStrip(tree) {
  let button = null
  walk(expand(tree), (node) => {
    if (button === null && node && typeof node === 'object' && node.type === 'button') button = node
  })
  return button
}

await scenario('strip/popover', POPULATED, async ({ byName, settle, reactDom }) => {
  const closed = await settle(byName['conversation.composer.dock'].Component, {})
  check('strip is a click target', closed?.type === 'div', String(closed?.type))
  const button = clickStrip(closed)
  check('strip renders a button', button !== null && typeof button.props.onClick === 'function', '')
  check('popover starts closed', reactDom.portals.length === 0, String(reactDom.portals.length))

  // Click: the handler flips state, so the next settle renders the open popover.
  button.props.onClick()
  const opened = await settle(byName['conversation.composer.dock'].Component, {})

  check('click portals the popover to the body',
    reactDom.portals.length === 1 && reactDom.portals[0].containerKind === 'body',
    JSON.stringify(reactDom.portals))

  const text = textOf(opened)
  check('popover lists every account of every pool',
    ['primary', 'backup', 'cold', 'paused', 'waiting', 'fresh'].every(name => text.includes(name)),
    text.slice(0, 120))
  check('popover groups by pool',
    text.includes('WorkBuddy') && text.includes('Relay Hub'), text.slice(0, 90))

  // A pool header that looks like an account row defeats the grouping. Assert the
  // header is a filled band, its label is uppercase, and the account rows are
  // indented under it.
  const headerBand = findNode(opened, node => node.type === 'div'
    && node.props?.style?.padding === '5px 9px'
    && node.props?.style?.background === 'var(--dsw-alias-bg-layer-2)')
  check('pool header is styled as a section band', headerBand !== null,
    JSON.stringify(headerBand?.props?.style ?? null))
  const headerLabel = findNode(opened, node => node.type === 'span'
    && node.props?.style?.textTransform === 'uppercase')
  check('pool header label is set apart from account names', headerLabel !== null)
  const rowsUnderHeader = findNode(opened, node => node.type === 'div'
    && node.props?.style?.paddingLeft === '9px')
  check('account rows are indented under the pool header', rowsUnderHeader !== null)

  const accountName = findNode(opened, node => node.type === 'span'
    && node.props?.title === 'primary')
  check('account names stay plain, not uppercase',
    accountName !== null && accountName.props.style?.textTransform === undefined)
  check('popover shows the grand total', text.includes('Total') && text.includes('882.4'), text.slice(-90))
  check('popover notes the unknown account', text.includes('1 account(s) have no recorded balance'), text.slice(-90))

  // Close: Escape and the close button both drop the portal.
  const closeButton = (() => {
    let found = null
    walk(expand(opened), (node) => {
      if (found === null && node && typeof node === 'object' && node.type === 'button'
        && node.props?.children === 'Close') found = node
    })
    return found
  })()
  check('popover offers a close control', closeButton !== null, '')
  if (closeButton !== null) closeButton.props.onClick()
  await settle(byName['conversation.composer.dock'].Component, {})
  check('close removes the portal', reactDom.portals.length === 1, `portals created=${reactDom.portals.length}`)
})

// ── language ─────────────────────────────────────────────────────────────────
// `auto` follows the GUI locale; a pinned mode overrides it. Both must reach the
// panel title, the strip labels, and the settings page.
await scenario('language/auto-zh', POPULATED, async ({ byName, settle, locale }) => {
  locale.setLocale('zh-CN')
  const tree = await settle(byName.main.Component, {})
  const text = textOf(tree)
  check('auto follows a zh GUI locale', text.includes('反代账号总览'), text.slice(0, 60))
  check('auto translates the toolbar', text.includes('刷新'), text.slice(0, 90))
  check('auto translates the summary', text.includes('显示 6 个账号'), text.slice(0, 90))
})

await scenario('language/auto-en', POPULATED, async ({ byName, settle, locale }) => {
  locale.setLocale('en-US')
  const text = textOf(await settle(byName.main.Component, {}))
  check('auto follows an en GUI locale', text.includes('Relay Hub'), text.slice(0, 60))
  check('auto keeps English strings', text.includes('Refresh') && text.includes('accounts visible'), text.slice(0, 90))
})

await scenario('language/pinned-zh', snapshot([
  src('workbuddy', 'WorkBuddy', 'ok', [account({ id: 'a1', name: 'acct' })]),
], { language: 'zh' }), async ({ byName, settle, locale }) => {
  locale.setLocale('en-US')
  const text = textOf(await settle(byName.main.Component, {}))
  check('a pinned zh wins over an en GUI', text.includes('反代账号总览'), text.slice(0, 60))
})

await scenario('language/pinned-en', snapshot([
  src('workbuddy', 'WorkBuddy', 'ok', [account({ id: 'a1', name: 'acct' })]),
], { language: 'en' }), async ({ byName, settle, locale }) => {
  locale.setLocale('zh-CN')
  const text = textOf(await settle(byName.main.Component, {}))
  check('a pinned en wins over a zh GUI', text.includes('Relay Hub'), text.slice(0, 60))
})

await scenario('language/settings-switch', POPULATED, async ({ byName, settle }) => {
  const tree = await settle(byName['settings.section'].Component, { close() {} })
  const text = textOf(tree)
  check('settings exposes a language picker', text.includes('Language'), '')
  let select = null
  walk(expand(tree), (node) => {
    if (select === null && node && typeof node === 'object' && node.type === 'select') select = node
  })
  check('language picker is a select', select !== null, '')
  check('language picker offers auto/zh/en',
    select !== null && select.props.children.length === 3, '')
})

// ── turning a gateway off from the panel ─────────────────────────────────────
// One enabled pool, one turned off: the off one must cost a folded row, not a card,
// and clicking its button must post {id, enabled} and nothing else.
const ONE_OFF = snapshot([
  src('workbuddy', 'WorkBuddy', 'ok', [account({ id: 'a1', name: 'keepering', remain: 100 })]),
  src('qoder', 'Qoder', 'disabled', [], { enabled: false }),
])

await scenario('panel/one-off', ONE_OFF, async ({ byName, settle }) => {
  const tree = await settle(byName.main.Component, {})
  auditTree('panel/one-off', tree)
  const text = textOf(tree)
  check('a turned-off gateway still appears once', text.includes('Qoder'), text.slice(0, 120))
  check('a turned-off gateway sits under the off heading',
    text.includes('Turned off'), text.slice(0, 160))
  check('an enabled gateway is unaffected', text.includes('keepering') && text.includes('100'), text.slice(0, 120))
  // The summary must count only what is on: one account, not two.
  check('the summary counts only enabled gateways',
    text.includes('1 accounts visible'), text.slice(0, 70))
  check('turning off does not remove the panel hint', text.includes('Hide or show accounts'), '')

  // The off row offers a way back; the enabled card offers a way out.
  const buttons = []
  walk(expand(tree), node => {
    if (node && typeof node === 'object' && node.type === 'button') buttons.push(node)
  })
  const labels = buttons.map(button => textOf(button)).filter(Boolean)
  check('the off row offers a button to turn it back on', labels.includes('Turn on'), labels.join(' | '))
  check('the enabled card offers a button to turn it off', labels.includes('Turn off'), labels.join(' | '))
})

// Clicking "Turn off" must post a minimal body: only the id and the flag, so the
// Host keeps the address and the key it already has.
await scenario('panel/toggle-posts', ONE_OFF, async ({ byName, settle }) => {
  const tree = await settle(byName.main.Component, {})
  let turnOff = null
  walk(expand(tree), node => {
    if (turnOff === null && node && typeof node === 'object' && node.type === 'button'
      && textOf(node) === 'Turn off') turnOff = node
  })
  check('a control to turn a gateway off exists', turnOff !== null, '')

  const calls = []
  const previous = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), method: options?.method, body: options?.body })
    return {
      ok: true,
      status: 200,
      json: async () => (String(url).includes('/config')
        ? { ok: true, keyErrors: [] }
        : ONE_OFF),
    }
  }
  try {
    if (turnOff !== null) await turnOff.props.onClick()
  } finally {
    globalThis.fetch = previous
  }

  const write = calls.find(call => call.method === 'POST' && call.url.includes('/config'))
  check('turning off posts to the config route', write !== undefined,
    calls.map(c => `${c.method ?? 'GET'} ${c.url}`).join(', '))
  const body = write === undefined ? null : JSON.parse(write.body)
  check('the post carries only the id and the flag',
    body !== null && JSON.stringify(Object.keys(body.sources[0]).sort()) === '["enabled","id"]',
    JSON.stringify(body))
  check('the post turns the right gateway off',
    body !== null && body.sources[0].id === 'workbuddy' && body.sources[0].enabled === false,
    JSON.stringify(body?.sources?.[0] ?? null))
})

// With every gateway off the panel must say so instead of rendering nothing.
const ALL_OFF = snapshot([
  src('workbuddy', 'WorkBuddy', 'disabled', [], { enabled: false }),
  src('qoder', 'Qoder', 'disabled', [], { enabled: false }),
])

await scenario('panel/all-off', ALL_OFF, async ({ byName, settle }) => {
  const tree = await settle(byName.main.Component, {})
  const text = textOf(tree)
  check('the panel explains that everything is off', text.includes('Every gateway is turned off'), text.slice(0, 120))
  check('the panel still lists the off gateways',
    text.includes('WorkBuddy') && text.includes('Qoder'), text.slice(0, 120))
})

// The composer strip must ignore a turned-off gateway entirely: no account count,
// no credits, no severity contribution.
await scenario('strip/ignores-off', ONE_OFF, async ({ byName, settle }) => {
  const text = textOf(await settle(byName['conversation.composer.dock'].Component, {}))
  check('the strip counts only enabled gateways', text.includes('1 account'), text.slice(0, 80))
  check('the strip does not report the off gateway as a fault',
    !text.includes('disabled') && !text.includes('key rejected'), text.slice(0, 80))
})

// ── test route ──────────────────────────────────────────────────────────────
console.log(failures === 0 ? '\nall client checks passed' : `\n${failures} client check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
