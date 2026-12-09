/**
 * Relay Hub — Host half.
 *
 * Responsibilities:
 *   1. Own the source list (address + which accounts are visible) in the plugin's
 *      own Loader config, and the API keys in the credential store — never in config.
 *   2. Poll the three relay gateways from the Host (no browser CORS, no key in the page)
 *      and normalise their answers into one shape the Client can render.
 *   3. Serve the read/config routes the Client calls.
 *
 * The gateways are only ever asked for endpoints that answer from local records:
 *   - DeepSeek   GET /user/balance     (official API, one row per currency)
 *   - WorkBuddy  GET /status           (per-account credits, cooling, breaker)
 *   - Qoder      GET /credits/summary  (registered credits, no upstream call)
 *   - Trae       GET /credits/summary  (registered credits, no upstream call)
 * Endpoints that force an upstream credit refresh are deliberately not used here.
 */

/** Plugin name; also the credential scope and the route prefix. */
export const name = 'relay-hub'

/** Services this plugin needs. Credentials is optional and read through ctx.get. */
export const inject = ['webServer']

/** Base path of every route this plugin serves. */
const ROUTE_PREFIX = '/api/relay-hub'

/** Credential scope for the per-source API keys. */
const CREDENTIAL_SCOPE = 'relay-hub'

/** Shipped source defaults; a profile can override any field per source id. */
const DEFAULT_SOURCES = [
  {
    id: 'deepseek',
    kind: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    enabled: true,
  },
  {
    id: 'workbuddy',
    kind: 'workbuddy',
    label: 'WorkBuddy',
    baseUrl: 'http://127.0.0.1:7863',
    enabled: true,
  },
  {
    id: 'qoder',
    kind: 'qoder',
    label: 'Qoder',
    baseUrl: 'http://127.0.0.1:8790',
    enabled: true,
  },
  {
    id: 'trae',
    kind: 'trae',
    label: 'Trae',
    baseUrl: 'http://127.0.0.1:8791',
    enabled: true,
  },
]

/** How long a fetched snapshot is reused before the next poll goes out. */
const CACHE_TTL_MS = 15_000

/** Per-request timeout against a gateway. */
const REQUEST_TIMEOUT_MS = 8_000

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asString(value, fallback) {
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

function asNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asFlag(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

/** Read a numeric field that may arrive as a number or a numeric string. */
function optionalNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/** Drop a trailing slash so route joins stay single-slash. */
function trimBaseUrl(value) {
  return value.trim().replace(/\/+$/, '')
}

/** Merge the persisted config with the shipped defaults, keyed by source id. */
const LANGUAGES = ['auto', 'zh', 'en']

/** Accept only the three language modes; anything else falls back to `auto`. */
function normalizeLanguage(value) {
  return typeof value === 'string' && LANGUAGES.includes(value) ? value : 'auto'
}

function normalizeConfig(raw) {
  const input = isRecord(raw) ? raw : {}
  const persisted = Array.isArray(input.sources) ? input.sources.filter(isRecord) : []
  const byId = new Map(persisted.map(entry => [String(entry.id ?? ''), entry]))

  const sources = DEFAULT_SOURCES.map(fallback => {
    const entry = byId.get(fallback.id)
    if (entry === undefined) return { ...fallback }
    const kind = asString(entry.kind, fallback.kind)
    return {
      id: fallback.id,
      kind: DEFAULT_SOURCES.some(s => s.kind === kind) ? kind : fallback.kind,
      label: asString(entry.label, fallback.label),
      baseUrl: trimBaseUrl(asString(entry.baseUrl, fallback.baseUrl)),
      enabled: asFlag(entry.enabled, fallback.enabled),
    }
  })

  // Keep any extra source a user added by hand, so the panel shows what config says.
  for (const entry of persisted) {
    const id = String(entry.id ?? '')
    if (id === '' || sources.some(source => source.id === id)) continue
    sources.push({
      id,
      kind: asString(entry.kind, 'workbuddy'),
      label: asString(entry.label, id),
      baseUrl: trimBaseUrl(asString(entry.baseUrl, '')),
      enabled: asFlag(entry.enabled, true),
    })
  }

  const hiddenAccounts = Array.isArray(input.hiddenAccounts)
    ? input.hiddenAccounts.filter(value => typeof value === 'string')
    : []

  return {
    sources,
    hiddenAccounts,
    showInComposerDock: asFlag(input.showInComposerDock, true),
    refreshSeconds: Math.min(600, Math.max(15, Math.round(asNumber(input.refreshSeconds, 60)))),
    lowCreditThreshold: Math.max(0, Math.round(asNumber(input.lowCreditThreshold, 10))),
    // 'auto' follows the GUI locale; 'zh' / 'en' pin this plugin's own text.
    language: normalizeLanguage(input.language),
  }
}

/** The credential record key holding one source's API key. */
function credentialKeyOf(sourceId) {
  return `${CREDENTIAL_SCOPE}/${sourceId}`
}

/** Classify one account's credit position. `null` means "never recorded", not zero. */
function creditState(remain, threshold) {
  if (remain === null) return 'unknown'
  if (remain <= 0) return 'exhausted'
  if (remain <= threshold) return 'low'
  return 'ok'
}

/** Trae and Qoder both report `intl`; the panel treats that as the global realm. */
function normalizeRealm(realm) {
  if (realm === 'intl' || realm === 'global') return 'global'
  if (realm === 'cn') return 'cn'
  return typeof realm === 'string' ? realm : ''
}

/**
 * Map a DeepSeek official `/user/balance` payload onto the shared account shape.
 *
 * The official API reports one row per currency, not per account: a user with both
 * a CNY and a USD balance gets two `balance_infos` entries. Each becomes its own
 * row here so the panel never silently drops the smaller currency.
 * All amounts arrive as decimal *strings* (`"110.00"`), so they must be parsed.
 */
function accountsFromDeepseekBalance(payload, threshold) {
  const infos = Array.isArray(payload?.balance_infos) ? payload.balance_infos : []
  const available = payload?.is_available !== false
  return infos.map((info, index) => {
    const row = isRecord(info) ? info : {}
    const currency = asString(row.currency, 'CNY')
    const remain = optionalNumber(row.total_balance)
    const granted = optionalNumber(row.granted_balance)
    const toppedUp = optionalNumber(row.topped_up_balance)
    // `is_available: false` is authoritative even when a stale total is still
    // reported: the platform will reject calls, so the row must not read "ok".
    const state = available ? creditState(remain, threshold) : 'exhausted'
    const parts = []
    if (granted !== null && granted > 0) parts.push(`granted ${granted}`)
    if (toppedUp !== null && toppedUp > 0) parts.push(`topped-up ${toppedUp}`)
    return {
      id: `balance-${currency}-${index}`,
      name: `DeepSeek ${currency}`,
      realm: currency,
      remain,
      used: null,
      size: null,
      state,
      note: available ? (parts.length === 0 ? null : parts.join(' · ')) : 'balance insufficient for API calls',
      // Money is not a credit count: the panel must never add CNY to a credit
      // total, so the row carries its unit and currency explicitly.
      unit: 'money',
      currency,
    }
  })
}

/**
 * Map a Trae or Qoder `credits/summary` payload onto the shared account shape.
 * Both gateways answer from locally recorded values and never call upstream here.
 */
function accountsFromCreditsSummary(payload, threshold) {
  const accounts = Array.isArray(payload?.accounts) ? payload.accounts : []
  return accounts.map((account, index) => {
    const row = isRecord(account) ? account : {}
    const remain = optionalNumber(row.credits_remain_effective) ?? optionalNumber(row.credits_remain)
    return {
      id: String(row.uid ?? row.uidHash ?? index),
      name: asString(row.nickname, asString(row.uid, `#${index + 1}`)),
      realm: normalizeRealm(row.realm),
      remain,
      used: optionalNumber(row.credits_used),
      size: optionalNumber(row.credits_size),
      state: creditState(remain, threshold),
      note: null,
    }
  })
}

/**
 * Map a WorkBuddy `/status` payload onto the shared account shape.
 * Cooling and disabled outrank the raw credit number: an account that cannot serve
 * requests right now is not "ok" just because it still holds credits.
 */
function accountsFromWorkbuddyStatus(payload, threshold) {
  const accounts = Array.isArray(payload?.accounts) ? payload.accounts : []
  return accounts.map((account, index) => {
    const row = isRecord(account) ? account : {}
    const remain = optionalNumber(row.credits)
    let state = creditState(remain, threshold)
    let note = null
    if (row.disabled === true) {
      state = 'disabled'
      note = asString(row.disabled_reason, null)
    } else if (row.cooling === true) {
      state = 'cooling'
      const remaining = optionalNumber(row.cool_remaining_sec)
      if (remaining !== null) note = `${Math.max(1, Math.round(remaining / 60))} min left`
    } else if (row.breaker_fails === undefined ? false : (optionalNumber(row.breaker_fails) ?? 0) > 0 && row.breaker_until) {
      state = 'cooling'
      note = 'breaker open'
    }
    return {
      id: String(row.uid ?? index),
      name: asString(row.nickname, asString(row.uid, `#${index + 1}`)),
      realm: normalizeRealm(row.realm),
      remain,
      used: null,
      size: optionalNumber(row.credits_total),
      state,
      note,
    }
  })
}

/**
 * Sum what we actually know.
 *
 * Credit accounts and money accounts are counted separately: a gateway's credits
 * are an abstract count, DeepSeek's balance is money in a specific currency, and
 * adding 110 CNY to 15743 credits would produce a number that means nothing.
 * `remain` therefore only ever sums credit rows; money lands in `money`.
 */
function totalsOf(accounts) {
  let remain = 0
  let creditKnown = 0
  let known = 0
  let unknown = 0
  const money = new Map()
  for (const account of accounts) {
    if (account.remain === null) {
      unknown += 1
      continue
    }
    if (account.unit === 'money') {
      const currency = asString(account.currency, 'CNY')
      money.set(currency, (money.get(currency) ?? 0) + account.remain)
      known += 1
      continue
    }
    remain += account.remain
    creditKnown += 1
    known += 1
  }
  return {
    // `null` means "no credit balance was recorded", which is not the same as 0:
    // a source with only money rows, or none at all, must not read as "0 credits".
    remain: creditKnown === 0 ? null : Math.round(remain * 100) / 100,
    known,
    unknown,
    accounts: accounts.length,
    money: [...money].map(([currency, value]) => ({ currency, remain: Math.round(value * 100) / 100 })),
  }
}

/** Read a config field the Client sent, keeping the current value when it is absent. */
function pick(current, next, key, normalizer) {
  return key in next ? normalizer(next[key], current[key]) : current[key]
}

/** The read route per source kind. DeepSeek's balance lives at the API root. */
function readPathOf(source) {
  if (source.kind === 'workbuddy') return '/status'
  if (source.kind === 'deepseek') return '/user/balance'
  return '/credits/summary'
}

/**
 * Join a base URL and a path.
 *
 * The official DeepSeek base URL is commonly written with the OpenAI-compatible
 * `/v1` suffix, but `/user/balance` sits at the API root — calling
 * `/v1/user/balance` returns 404. Strip one trailing `/v1` for that source only.
 */
function joinUrl(source, path) {
  const base = source.kind === 'deepseek' ? source.baseUrl.replace(/\/v1$/, '') : source.baseUrl
  return `${base}${path}`
}

/** Parse one source's payload into the shared account rows. */
function accountsOf(source, payload, threshold) {
  if (source.kind === 'workbuddy') return accountsFromWorkbuddyStatus(payload, threshold)
  if (source.kind === 'deepseek') return accountsFromDeepseekBalance(payload, threshold)
  return accountsFromCreditsSummary(payload, threshold)
}

class RelayHub {
  constructor(ctx, rawConfig) {
    this.ctx = ctx
    this.cfg = normalizeConfig(rawConfig)
    this.cache = new Map()
    this.inflight = new Map()
    this.disposers = []
  }

  /** Current config; re-read from the Loader entry so a restart is never stale. */
  currentConfig() {
    const entry = this.ctx.fiber?.entry
    const live = entry?.options?.config
    if (live !== undefined) this.cfg = normalizeConfig(live)
    return this.cfg
  }

  /** The stored API key for one source, or the empty string. */
  async readKey(sourceId) {
    const credentials = this.ctx.get('credentials')
    if (credentials === undefined) return ''
    try {
      const record = await credentials.readRecord(credentialKeyOf(sourceId))
      const token = record?.payload?.token
      return typeof token === 'string' ? token : ''
    } catch {
      return ''
    }
  }

  /** Whether a source has a key stored, without ever touching its value. */
  async keyConfigured(sourceId) {
    const credentials = this.ctx.get('credentials')
    if (credentials === undefined) return false
    try {
      const described = await credentials.describeRecord(credentialKeyOf(sourceId))
      return described?.configured === true
    } catch {
      return false
    }
  }

  /** One HTTP GET with a hard timeout; never throws. */
  async get(url, key) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const headers = { accept: 'application/json' }
      if (key !== '') headers.authorization = `Bearer ${key}`
      const response = await fetch(url, { headers, signal: controller.signal, redirect: 'manual' })
      const text = await response.text()
      let json = null
      try {
        json = text === '' ? null : JSON.parse(text)
      } catch {
        json = null
      }
      return { ok: true, status: response.status, json, text }
    } catch (error) {
      // Any rejection here means we never got an HTTP answer: the address is wrong,
      // nothing listens there, or it hung. All of those are "not reachable", which
      // the panel shows as neutral rather than as an alarm.
      const timedOut = error?.name === 'AbortError'
      const detail = error?.cause?.message ?? error?.message ?? String(error)
      return {
        ok: false,
        status: 0,
        failure: 'not-running',
        message: timedOut ? 'request timed out' : String(detail),
      }
    }
  }

  /** Probe the gateway's unauthenticated liveness route before asking for credits. */
  async probe(source) {
    // The official DeepSeek API has no public liveness route worth calling: every
    // endpoint needs the key, and /user/balance itself is the cheapest read there
    // is. So there is nothing to probe — the balance call is the test.
    if (source.kind === 'deepseek') return { ok: true }
    const path = source.kind === 'workbuddy' ? '/healthz' : '/health'
    const result = await this.get(`${source.baseUrl}${path}`, '')
    if (!result.ok) return result
    if (result.status === 0 || result.status >= 500) return { ok: false, failure: 'not-running', message: `HTTP ${result.status}` }
    const body = result.json
    const expected = source.kind === 'workbuddy' ? 'workbuddy2api'
      : source.kind === 'qoder' ? 'qoder-proxy'
        : 'trae2api-hub'
    // A 200 from some other service on the same port must never look like success.
    if (isRecord(body) && typeof body.service === 'string' && body.service !== expected) {
      return { ok: false, failure: 'not-our-service', message: body.service }
    }
    return { ok: true }
  }

  /** Fetch and normalise one source, with a short-lived cache. */
  async loadSource(source, force) {
    const key = source.id
    const cached = this.cache.get(key)
    if (!force && cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.value
    const pending = this.inflight.get(key)
    if (pending !== undefined) return pending

    const task = this.fetchSource(source).then(value => {
      this.cache.set(key, { at: Date.now(), value })
      this.inflight.delete(key)
      return value
    }, error => {
      this.inflight.delete(key)
      const value = {
        id: source.id,
        kind: source.kind,
        label: source.label,
        baseUrl: source.baseUrl,
        status: 'error',
        error: String(error?.message ?? error),
        accounts: [],
        totals: totalsOf([]),
      }
      this.cache.set(key, { at: Date.now(), value })
      return value
    })
    this.inflight.set(key, task)
    return task
  }

  async fetchSource(source) {
    const threshold = this.currentConfig().lowCreditThreshold
    const base = {
      id: source.id,
      kind: source.kind,
      label: source.label,
      baseUrl: source.baseUrl,
      enabled: true,
    }

    const probe = await this.probe(source)
    if (probe.ok !== true) {
      return { ...base, status: probe.failure, error: probe.message ?? null, accounts: [], totals: totalsOf([]) }
    }

    const key = await this.readKey(source.id)
    if (key === '') {
      return { ...base, status: 'unauthorized', error: 'no API key configured', accounts: [], totals: totalsOf([]) }
    }

    const path = readPathOf(source)
    const result = await this.get(joinUrl(source, path), key)
    if (!result.ok) {
      return { ...base, status: result.failure, error: result.message ?? null, accounts: [], totals: totalsOf([]) }
    }
    if (result.status === 401 || result.status === 403) {
      return { ...base, status: 'unauthorized', error: 'API key rejected', accounts: [], totals: totalsOf([]) }
    }
    if (result.status !== 200 || !isRecord(result.json)) {
      return { ...base, status: 'error', error: `HTTP ${result.status}`, accounts: [], totals: totalsOf([]) }
    }

    const accounts = accountsOf(source, result.json, threshold)

    return {
      ...base,
      status: accounts.length === 0 ? 'empty' : 'ok',
      error: null,
      accounts,
      totals: totalsOf(accounts),
    }
  }

  /** The whole overview the Client renders: config + one snapshot per enabled source. */
  async overview(force) {
    const cfg = this.currentConfig()
    const enabled = cfg.sources.filter(source => source.enabled && source.baseUrl !== '')
    const snapshots = await Promise.all(enabled.map(source => this.loadSource(source, force)))
    const disabled = cfg.sources
      .filter(source => !source.enabled || source.baseUrl === '')
      .map(source => ({
        id: source.id,
        kind: source.kind,
        label: source.label,
        baseUrl: source.baseUrl,
        enabled: source.enabled,
        status: source.enabled ? 'error' : 'disabled',
        error: source.enabled ? 'no address configured' : null,
        accounts: [],
        totals: totalsOf([]),
      }))

    const order = new Map(cfg.sources.map((source, index) => [source.id, index]))
    const sources = [...snapshots, ...disabled].sort(
      (left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0),
    )

    return {
      ok: true,
      fetchedAt: new Date().toISOString(),
      config: {
        hiddenAccounts: cfg.hiddenAccounts,
        showInComposerDock: cfg.showInComposerDock,
        refreshSeconds: cfg.refreshSeconds,
        lowCreditThreshold: cfg.lowCreditThreshold,
        language: cfg.language,
      },
      sources,
    }
  }
}

/** Parse a JSON request body with a size cap; never throws. */
async function readJsonBody(request, limitBytes = 64 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    total += chunk.length
    if (total > limitBytes) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Write one JSON response. */
function sendJson(response, status, body) {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  })
  response.end(text)
}

/**
 * Accept only same-origin requests that opted in explicitly.
 *
 * The Host route is a plain web-server route, so this is a cheap CSRF guard rather
 * than authentication: the caller must send the custom header (a cross-origin form
 * or a bare navigation cannot) and must not announce a foreign origin.
 */
function isAllowedCaller(request) {
  if (request.headers['x-relay-hub'] !== '1') return false
  const origin = request.headers.origin
  const host = request.headers.host
  if (typeof origin === 'string' && origin !== '' && typeof host === 'string' && host !== '') {
    try {
      if (new URL(origin).host !== host) return false
    } catch {
      return false
    }
  }
  return true
}

/** Mount the Host half. */
export function apply(ctx, rawConfig) {
  const hub = new RelayHub(ctx, rawConfig)
  const base = ROUTE_PREFIX

  const route = (path, handler) => {
    hub.disposers.push(ctx.webServer.register({ kind: 'exact', path: `${base}${path}`, handler }))
  }

  // Reject a caller that did not come from this page before doing any work.
  const guard = (handler) => async (request, response) => {
    if (!isAllowedCaller(request)) {
      sendJson(response, 403, { ok: false, reason: 'forbidden' })
      return
    }
    await handler(request, response)
  }

  // ── overview: the one poll the panel and the composer strip share ─────────
  route('/overview', guard(async (request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' })
      response.end()
      return
    }
    if (request.method === 'HEAD') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      response.end()
      return
    }
    const force = new URL(request.url ?? '/', 'http://placeholder').searchParams.get('refresh') === '1'
    sendJson(response, 200, await hub.overview(force))
  }))

  // ── config: GET reads the current settings, POST writes them ──────────────
  // One path, one route: the route table rejects a second registration.
  route('/config', guard(async (request, response) => {
    if (request.method === 'POST') {
      await writeConfig(request, response)
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD, POST' })
      response.end()
      return
    }
    const cfg = hub.currentConfig()
    const sources = []
    for (const source of cfg.sources) {
      sources.push({
        id: source.id,
        kind: source.kind,
        label: source.label,
        baseUrl: source.baseUrl,
        enabled: source.enabled,
        keyConfigured: await hub.keyConfigured(source.id),
      })
    }
    sendJson(response, 200, {
      ok: true,
      credentialsAvailable: ctx.get('credentials') !== undefined,
      config: {
        hiddenAccounts: cfg.hiddenAccounts,
        showInComposerDock: cfg.showInComposerDock,
        refreshSeconds: cfg.refreshSeconds,
        lowCreditThreshold: cfg.lowCreditThreshold,
        language: cfg.language,
      },
      sources,
      defaults: DEFAULT_SOURCES.map(source => ({ ...source })),
    })
  }))

  // ── config write: keys go to the credential store, the rest to Loader config ──
  async function writeConfig(request, response) {
    let body
    try {
      body = await readJsonBody(request)
    } catch (error) {
      sendJson(response, 413, { ok: false, reason: String(error?.message ?? error) })
      return
    }

    const cfg = hub.currentConfig()
    const incoming = Array.isArray(body.sources) ? body.sources.filter(isRecord) : []
    const incomingById = new Map(incoming.map(entry => [String(entry.id ?? ''), entry]))

    const sources = cfg.sources.map(source => {
      const entry = incomingById.get(source.id)
      if (entry === undefined) return { ...source }
      return {
        id: source.id,
        kind: source.kind,
        label: source.label,
        baseUrl: trimBaseUrl(asString(entry.baseUrl, source.baseUrl)),
        enabled: asFlag(entry.enabled, source.enabled),
      }
    })

    const next = {
      sources,
      hiddenAccounts: pick(cfg, body, 'hiddenAccounts', value =>
        Array.isArray(value) ? value.filter(item => typeof item === 'string') : cfg.hiddenAccounts),
      showInComposerDock: pick(cfg, body, 'showInComposerDock', (value, current) => asFlag(value, current)),
      refreshSeconds: pick(cfg, body, 'refreshSeconds', (value, current) =>
        Math.min(600, Math.max(15, Math.round(asNumber(value, current))))),
      lowCreditThreshold: pick(cfg, body, 'lowCreditThreshold', (value, current) =>
        Math.max(0, Math.round(asNumber(value, current)))),
      language: pick(cfg, body, 'language', (value, current) => normalizeLanguage(value ?? current)),
    }

    // Store each supplied key first; an empty string means "leave it alone", and the
    // explicit `clearKey` flag removes one.
    const credentials = ctx.get('credentials')
    const keyErrors = []
    for (const entry of incoming) {
      const id = String(entry.id ?? '')
      if (id === '') continue
      const key = typeof entry.key === 'string' ? entry.key.trim() : ''
      const clear = entry.clearKey === true
      if (!clear && key === '') continue
      if (credentials === undefined) {
        keyErrors.push(`${id}: credential store unavailable`)
        continue
      }
      try {
        if (clear) {
          await credentials.deleteRecord(credentialKeyOf(id))
        } else {
          await credentials.modifyRecord(credentialKeyOf(id), async () => ({
            kind: 'grant',
            payload: { token: key },
          }))
        }
      } catch (error) {
        keyErrors.push(`${id}: ${String(error?.message ?? error)}`)
      }
    }

    const entry = ctx.fiber?.entry
    const editor = ctx.get('configEditor')
    if (entry === undefined || editor === undefined) {
      sendJson(response, 500, {
        ok: false,
        reason: 'this profile cannot save plugin configuration',
        keyErrors,
      })
      return
    }
    try {
      await editor.edit(entry, () => ({ ...next }))
    } catch (error) {
      sendJson(response, 500, { ok: false, reason: String(error?.message ?? error), keyErrors })
      return
    }

    hub.cache.clear()
    sendJson(response, 200, { ok: true, keyErrors, restartRequired: true })
  }

  // ── test: probe one address without saving anything ────────────────────────
  route('/test', guard(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' })
      response.end()
      return
    }
    let body
    try {
      body = await readJsonBody(request)
    } catch {
      body = {}
    }
    const cfg = hub.currentConfig()
    const id = asString(body.id, '')
    const known = cfg.sources.find(source => source.id === id)
    if (known === undefined) {
      sendJson(response, 200, { ok: false, reason: 'unknown source' })
      return
    }
    const source = {
      ...known,
      baseUrl: trimBaseUrl(asString(body.baseUrl, known.baseUrl)),
    }
    if (source.baseUrl === '') {
      sendJson(response, 200, { ok: false, reason: 'no address' })
      return
    }

    const probe = await hub.probe(source)
    if (probe.ok !== true) {
      sendJson(response, 200, { ok: false, reason: probe.failure, detail: probe.message ?? null })
      return
    }

    const typed = typeof body.key === 'string' ? body.key.trim() : ''
    const key = typed !== '' ? typed : await hub.readKey(source.id)
    if (key === '') {
      sendJson(response, 200, { ok: false, reason: 'no API key configured' })
      return
    }

    const path = readPathOf(source)
    const result = await hub.get(joinUrl(source, path), key)
    if (!result.ok) {
      sendJson(response, 200, { ok: false, reason: result.failure, detail: result.message ?? null })
      return
    }
    if (result.status === 401 || result.status === 403) {
      sendJson(response, 200, { ok: false, reason: 'key rejected', detail: `HTTP ${result.status}` })
      return
    }
    const accounts = accountsOf(source, result.json, cfg.lowCreditThreshold)
    sendJson(response, 200, {
      ok: result.status === 200,
      reason: result.status === 200 ? null : `HTTP ${result.status}`,
      detail: null,
      accounts: accounts.length,
      totals: totalsOf(accounts),
    })
  }))

  ctx.effect(() => () => {
    for (const dispose of hub.disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* the route table is already gone */
      }
    }
  }, 'relay-hub: routes')
}
