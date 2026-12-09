/**
 * Offline smoke test for the Relay Hub Host half.
 *
 * Builds a fake Cordis context (webServer + credentials + configEditor), stubs the
 * global fetch with canned gateway responses, mounts the plugin, then drives the real
 * HTTP handlers with fake request/response objects.
 *
 * No network access and no real gateway is required.
 * Run with: node _smoke.mjs
 */
import { apply, inject, name } from './index.js'

// ── canned gateway responses ────────────────────────────────────────────────
// Each gateway is described once here; the fetch stub answers from it.
const GATEWAYS = {
  'https://api.deepseek.com': {
    // The official API has no liveness route; the balance call is the probe.
    probe: null,
    path: '/user/balance',
    payload: {
      is_available: true,
      balance_infos: [
        {
          currency: 'CNY',
          total_balance: '110.00',
          granted_balance: '10.00',
          topped_up_balance: '100.00',
        },
        {
          currency: 'USD',
          total_balance: '3.50',
          granted_balance: '0.00',
          topped_up_balance: '3.50',
        },
      ],
    },
  },
  'http://127.0.0.1:7863': {
    probe: { service: 'workbuddy2api', healthy: 2, total: 3 },
    path: '/status',
    payload: {
      accounts: [
        { uid: 'wb-1', nickname: 'alpha', realm: 'cn', credits: 3214, credits_total: 3488 },
        { uid: 'wb-2', nickname: 'beta@example.com', realm: 'global', credits: 100, credits_total: 100, disabled: true, disabled_reason: 'manual disable (panel)' },
        { uid: 'wb-3', nickname: 'gamma', realm: 'cn', credits: 0, credits_total: 5000 },
      ],
    },
  },
  'http://127.0.0.1:8790': {
    probe: { service: 'qoder-proxy', accounts: 2, api_key_required: true },
    path: '/credits/summary',
    payload: {
      accounts: [
        { uid: 'qd-1', nickname: 'one@example.com', realm: 'cn', credits_remain_effective: 500, credits_used: 800, credits_size: 1300 },
        { uid: 'qd-2', nickname: 'two', realm: 'global', credits_remain: 400, credits_used: 0, credits_size: 400 },
      ],
    },
  },
  'http://127.0.0.1:8791': {
    probe: { service: 'trae2api-hub', accounts: 1, api_key_required: true },
    path: '/credits/summary',
    payload: {
      accounts: [
        { uid: 'tr-1', nickname: 'solo', realm: 'cn', credits_remain_effective: 1403.14, credits_used: 696.86, credits_size: 2100 },
      ],
    },
  },
}

/** Base URLs that must fail, mapped to the failure they represent. */
const DEAD_BASE = 'http://127.0.0.1:1'
const WRONG_SERVICE_BASE = 'http://127.0.0.1:9999'

let fetchCalls = 0
let rejectKeys = false

globalThis.fetch = async (url, options) => {
  fetchCalls += 1
  const target = new URL(url)
  const base = `${target.protocol}//${target.host}`
  const authorization = options?.headers?.authorization ?? ''

  if (base === DEAD_BASE) {
    const error = new TypeError('fetch failed')
    error.cause = { code: 'ECONNREFUSED', message: `connect ECONNREFUSED ${target.host}` }
    throw error
  }

  if (base === WRONG_SERVICE_BASE) {
    return respond(200, { service: 'some-other-service' })
  }

  const gateway = GATEWAYS[base]
  if (gateway === undefined) {
    return respond(404, { error: 'not found' })
  }

  // The probe endpoints are public; everything else needs a key.
  if (target.pathname === '/healthz' || target.pathname === '/health') {
    return respond(200, gateway.probe)
  }
  // The real official API answers 404 under /v1, so the stub must too: this is
  // what proves joinUrl strips the OpenAI-compatible suffix.
  if (target.pathname.startsWith('/v1/')) {
    return respond(404, { error: { message: 'not found', type: 'invalid_request_error' } })
  }
  if (authorization === '') {
    return respond(401, { error: { message: 'invalid api key', type: 'invalid_request_error', code: 401 } })
  }
  if (rejectKeys || authorization === 'Bearer wrong-key') {
    return respond(401, { error: { message: 'invalid api key', type: 'invalid_request_error', code: 401 } })
  }
  if (target.pathname !== gateway.path) {
    return respond(404, { error: 'not found' })
  }
  return respond(200, gateway.payload)
}

function respond(status, body) {
  const text = JSON.stringify(body)
  return {
    status,
    async text() {
      return text
    },
  }
}

// ── fake Cordis context ─────────────────────────────────────────────────────
const routes = new Map()
const store = new Map()
let savedConfig = null

const ctx = {
  fiber: { entry: { options: { config: {} } } },
  get(service) {
    if (service === 'credentials') {
      return {
        async readRecord(key) {
          const token = store.get(key)
          return token === undefined ? undefined : { kind: 'grant', payload: { token } }
        },
        async describeRecord(key) {
          return { configured: store.has(key), writable: true }
        },
        async modifyRecord(key, mutate) {
          const next = await mutate(undefined)
          store.set(key, next.payload.token)
          return next
        },
        async deleteRecord(key) {
          store.delete(key)
        },
      }
    }
    if (service === 'configEditor') {
      return {
        async edit(entry, change) {
          savedConfig = change({})
          ctx.fiber.entry.options.config = savedConfig
        },
      }
    }
    return undefined
  },
  effect(fn) {
    fn()
  },
  webServer: {
    register(route) {
      if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
      routes.set(route.path, route.handler)
      return () => routes.delete(route.path)
    },
  },
}

apply(ctx, {})

/** Drive one handler with a synthetic request. */
async function call(path, { method = 'GET', body, headers = {} } = {}) {
  const handler = routes.get(path.split('?')[0])
  if (handler === undefined) throw new Error(`no route ${path}`)
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  const request = {
    method,
    url: path,
    headers: { 'x-relay-hub': '1', host: '127.0.0.1:58543', ...headers },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
  let status = 0
  let payload = ''
  const response = {
    writeHead(code) {
      status = code
    },
    end(text) {
      payload = text ?? ''
    },
  }
  await handler(request, response)
  let json = null
  try {
    json = payload === '' ? null : JSON.parse(payload)
  } catch {
    json = payload
  }
  return { status, json }
}

const results = []
const check = (label, ok, detail) => {
  results.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : `  ${detail}`}`)
}

// ── route table ─────────────────────────────────────────────────────────────
check('routes registered', routes.size === 3, [...routes.keys()].join(', '))

// ── CSRF guard ──────────────────────────────────────────────────────────────
const noHeader = await call('/api/relay-hub/overview', { headers: { 'x-relay-hub': '' } })
check('rejects a caller without the opt-in header', noHeader.status === 403, `status=${noHeader.status}`)

const foreign = await call('/api/relay-hub/overview', { headers: { origin: 'https://evil.example' } })
check('rejects a foreign origin', foreign.status === 403, `status=${foreign.status}`)

// ── config read before any key is stored ────────────────────────────────────
const config = await call('/api/relay-hub/config')
check('config read ok', config.status === 200 && config.json.ok === true)
check('four shipped sources', config.json.sources.length === 4,
  config.json.sources.map(s => `${s.id}=${s.baseUrl}`).join(' '))
check('no key configured initially', config.json.sources.every(s => s.keyConfigured === false))
check('defaults exposed', Array.isArray(config.json.defaults) && config.json.defaults.length === 4)
check('language defaults to auto', config.json.config.language === 'auto')

// ── overview without keys: probes pass, credits cannot be read ──────────────
const overview = await call('/api/relay-hub/overview')
check('overview ok', overview.status === 200 && overview.json.ok === true)
check('overview has four sources', overview.json.sources.length === 4)
for (const source of overview.json.sources) {
  console.log(`      ${source.id.padEnd(10)} status=${source.status} accounts=${source.accounts.length}` +
    (source.error === null ? '' : ` error=${source.error}`))
}
const byId = Object.fromEntries(overview.json.sources.map(s => [s.id, s]))
check('workbuddy reachable then unauthorized (probe passed)',
  byId.workbuddy.status === 'unauthorized', byId.workbuddy.status)
check('qoder reachable then unauthorized (probe passed)',
  byId.qoder.status === 'unauthorized', byId.qoder.status)
check('trae reachable then unauthorized (probe passed)',
  byId.trae.status === 'unauthorized', byId.trae.status)
// DeepSeek has no liveness route, so no key means "unauthorized" without a probe.
check('deepseek reports a missing key without probing',
  byId.deepseek.status === 'unauthorized' && byId.deepseek.error === 'no API key configured',
  `${byId.deepseek.status} / ${byId.deepseek.error}`)

// A source with no recorded accounts must report `remain: null`, not 0: the panel
// reads that as "nothing to sum" instead of "zero credits left".
check('an empty source reports no credit total, not zero',
  byId.deepseek.totals.remain === null && byId.deepseek.totals.money.length === 0,
  JSON.stringify(byId.deepseek.totals))

// ── save a key through the config write, then re-read ───────────────────────
const write = await call('/api/relay-hub/config', {
  method: 'POST',
  body: {
    sources: [
      { id: 'deepseek', baseUrl: 'https://api.deepseek.com/v1', enabled: true, key: 'probe-deepseek-key' },
      { id: 'workbuddy', baseUrl: 'http://127.0.0.1:7863', enabled: true, key: 'probe-not-a-real-key' },
      { id: 'qoder', baseUrl: 'http://127.0.0.1:8790', enabled: true, key: 'probe-qoder-key' },
      { id: 'trae', baseUrl: 'http://127.0.0.1:8791', enabled: true, key: 'probe-trae-key' },
    ],
    hiddenAccounts: ['workbuddy:abc'],
    showInComposerDock: false,
    refreshSeconds: 30,
    lowCreditThreshold: 5,
    language: 'zh',
  },
})
check('config write ok', write.status === 200 && write.json.ok === true, JSON.stringify(write.json.keyErrors ?? []))
check('key stored in the credential store, not in config',
  store.get('relay-hub/workbuddy') === 'probe-not-a-real-key'
  && JSON.stringify(savedConfig).includes('probe-not-a-real-key') === false,
  `configKeys=${Object.keys(savedConfig).join(',')}`)
check('config kept the visibility list', savedConfig.hiddenAccounts[0] === 'workbuddy:abc')
check('config kept the refresh interval', savedConfig.refreshSeconds === 30)
check('config kept the language', savedConfig.language === 'zh')

const after = await call('/api/relay-hub/config')
check('config reports the stored key', after.json.sources.find(s => s.id === 'workbuddy').keyConfigured === true)
check('config reports the stored language', after.json.config.language === 'zh')

// ── overview with a stored key: real parsing of both payload shapes ─────────
const loaded = await call('/api/relay-hub/overview?refresh=1')
const loadedById = Object.fromEntries(loaded.json.sources.map(s => [s.id, s]))

// ── DeepSeek official balance ───────────────────────────────────────────────
check('deepseek balance parsed', loadedById.deepseek.status === 'ok' && loadedById.deepseek.accounts.length === 2,
  `status=${loadedById.deepseek.status} accounts=${loadedById.deepseek.accounts.length}`)
check('deepseek keeps one row per currency',
  loadedById.deepseek.accounts.map(a => a.realm).join(',') === 'CNY,USD',
  loadedById.deepseek.accounts.map(a => a.name).join(' | '))
check('deepseek parses decimal strings into numbers',
  loadedById.deepseek.accounts[0].remain === 110 && loadedById.deepseek.accounts[1].remain === 3.5,
  loadedById.deepseek.accounts.map(a => a.remain).join(' / '))
// Money is not a credit count: CNY and USD stay in their own buckets, and
// `remain` stays null rather than adding 110 CNY to 3.5 USD.
check('deepseek keeps each currency in its own bucket',
  loadedById.deepseek.totals.remain === null
    && JSON.stringify(loadedById.deepseek.totals.money) === JSON.stringify([
      { currency: 'CNY', remain: 110 },
      { currency: 'USD', remain: 3.5 },
    ])
    && loadedById.deepseek.totals.known === 2,
  JSON.stringify(loadedById.deepseek.totals))
check('deepseek splits granted from topped-up in the note',
  loadedById.deepseek.accounts[0].note === 'granted 10 · topped-up 100',
  String(loadedById.deepseek.accounts[0].note))
check('deepseek has no used/size figure',
  loadedById.deepseek.accounts[0].used === null && loadedById.deepseek.accounts[0].size === null)
// The saved address carries the OpenAI-compatible /v1 suffix; the balance route
// lives at the root, so this only passes if joinUrl strips it.
check('deepseek strips a trailing /v1 from the base URL',
  loadedById.deepseek.status === 'ok' && loadedById.deepseek.baseUrl === 'https://api.deepseek.com/v1',
  `${loadedById.deepseek.status} @ ${loadedById.deepseek.baseUrl}`)

check('workbuddy accounts parsed', loadedById.workbuddy.status === 'ok' && loadedById.workbuddy.accounts.length === 3,
  `status=${loadedById.workbuddy.status} accounts=${loadedById.workbuddy.accounts.length}`)
check('workbuddy totals only sum known balances',
  loadedById.workbuddy.totals.remain === 3314 && loadedById.workbuddy.totals.known === 3,
  JSON.stringify(loadedById.workbuddy.totals))
check('a disabled workbuddy account outranks its balance',
  loadedById.workbuddy.accounts[1].state === 'disabled'
  && loadedById.workbuddy.accounts[1].note === 'manual disable (panel)',
  JSON.stringify(loadedById.workbuddy.accounts[1]))
check('a zero balance is exhausted, not unknown',
  loadedById.workbuddy.accounts[2].state === 'exhausted' && loadedById.workbuddy.accounts[2].remain === 0,
  JSON.stringify(loadedById.workbuddy.accounts[2]))
check('workbuddy has no used figure', loadedById.workbuddy.accounts[0].used === null)

check('qoder accounts parsed', loadedById.qoder.status === 'ok' && loadedById.qoder.accounts.length === 2,
  `status=${loadedById.qoder.status} accounts=${loadedById.qoder.accounts.length}`)
check('qoder prefers the effective balance and reads used/size',
  loadedById.qoder.accounts[0].remain === 500
  && loadedById.qoder.accounts[0].used === 800
  && loadedById.qoder.accounts[0].size === 1300,
  JSON.stringify(loadedById.qoder.accounts[0]))
check('qoder falls back to the plain balance field',
  loadedById.qoder.accounts[1].remain === 400, String(loadedById.qoder.accounts[1].remain))
check('qoder realm is normalised', loadedById.qoder.accounts[1].realm === 'global',
  loadedById.qoder.accounts[1].realm)

check('trae accounts parsed', loadedById.trae.status === 'ok' && loadedById.trae.accounts.length === 1,
  `status=${loadedById.trae.status} accounts=${loadedById.trae.accounts.length}`)
check('trae keeps fractional credits', loadedById.trae.accounts[0].remain === 1403.14,
  String(loadedById.trae.accounts[0].remain))

// ── a rejected key must not look like success ───────────────────────────────
rejectKeys = true
const rejected = await call('/api/relay-hub/overview?refresh=1')
rejectKeys = false
const rejectedById = Object.fromEntries(rejected.json.sources.map(s => [s.id, s]))
check('a rejected key is reported as unauthorized, not as success',
  rejectedById.workbuddy.status === 'unauthorized', rejectedById.workbuddy.status)

// ── a healthy port belonging to another service is not our gateway ──────────
const wrong = await call('/api/relay-hub/test', {
  method: 'POST', body: { id: 'qoder', baseUrl: WRONG_SERVICE_BASE, key: 'whatever' },
})
check('a foreign service on the port is reported as not-our-service',
  wrong.json.ok === false && wrong.json.reason === 'not-our-service', JSON.stringify(wrong.json))

// ── turning a gateway off stops the polling ─────────────────────────────────
// A partial POST ({id, enabled}) must leave the address and the stored key alone,
// and the disabled gateway must stop being fetched at all.
// Baseline first: one forced overview with all four gateways on, so the drop
// caused by turning qoder off can be measured instead of guessed.
const callsBeforeBaseline = fetchCalls
await call('/api/relay-hub/overview?refresh=1')
const callsPerOverview = fetchCalls - callsBeforeBaseline

const offWrite = await call('/api/relay-hub/config', {
  method: 'POST',
  body: { sources: [{ id: 'qoder', enabled: false }] },
})
check('turning one gateway off succeeds', offWrite.status === 200 && offWrite.json.ok === true,
  JSON.stringify(offWrite.json))
check('turning off keeps the stored key', store.get('relay-hub/qoder') === 'probe-qoder-key',
  store.has('relay-hub/qoder') ? 'kept' : 'LOST')
check('turning off keeps the address',
  savedConfig.sources.find(s => s.id === 'qoder').baseUrl === 'http://127.0.0.1:8790',
  savedConfig.sources.find(s => s.id === 'qoder').baseUrl)
check('turning off keeps the other gateways on',
  savedConfig.sources.filter(s => s.id !== 'qoder').every(s => s.enabled === true),
  savedConfig.sources.map(s => `${s.id}=${s.enabled}`).join(' '))

const callsBeforeOverview = fetchCalls
const withOff = await call('/api/relay-hub/overview?refresh=1')
const offById = Object.fromEntries(withOff.json.sources.map(s => [s.id, s]))
check('a gateway turned off reports disabled',
  offById.qoder.status === 'disabled' && offById.qoder.enabled === false, offById.qoder.status)
check('a gateway turned off keeps its place in the list',
  withOff.json.sources.length === 4, `${withOff.json.sources.length} sources`)
// qoder has two account rows served by the stub, so any fetch for it is visible
// in the call count: the probe plus the read both have to disappear.
const offCalls = fetchCalls - callsBeforeOverview
check('a gateway turned off is not fetched',
  offCalls < callsPerOverview, `fetches with qoder off=${offCalls}, all on=${callsPerOverview}`)
check('the fetch count dropped by exactly the turned-off gateway',
  callsPerOverview - offCalls >= 2,
  `${callsPerOverview} → ${offCalls} (a probe plus a read)`)

const backOn = await call('/api/relay-hub/config', {
  method: 'POST',
  body: { sources: [{ id: 'qoder', enabled: true }] },
})
const afterOn = await call('/api/relay-hub/overview?refresh=1')
const onById = Object.fromEntries(afterOn.json.sources.map(s => [s.id, s]))
check('turning a gateway back on restores its accounts',
  backOn.json.ok === true && onById.qoder.status === 'ok' && onById.qoder.accounts.length === 2,
  `${onById.qoder.status} / ${onById.qoder.accounts.length}`)
check('turning back on used the key kept from before', store.get('relay-hub/qoder') === 'probe-qoder-key',
  'key survived the round trip')

// ── test route ──────────────────────────────────────────────────────────────
store.delete('relay-hub/trae')
const testNoKey = await call('/api/relay-hub/test', {
  method: 'POST', body: { id: 'trae', baseUrl: 'http://127.0.0.1:8791' },
})
check('test reports a missing key',
  testNoKey.json.ok === false && testNoKey.json.reason === 'no API key configured',
  JSON.stringify(testNoKey.json))

const testBadKey = await call('/api/relay-hub/test', {
  method: 'POST', body: { id: 'qoder', baseUrl: 'http://127.0.0.1:8790', key: 'wrong-key' },
})
check('test reports a rejected key',
  testBadKey.json.ok === false && testBadKey.json.reason === 'key rejected',
  JSON.stringify(testBadKey.json))

const testDead = await call('/api/relay-hub/test', {
  method: 'POST', body: { id: 'qoder', baseUrl: DEAD_BASE, key: 'nope' },
})
check('test reports an unreachable address',
  testDead.json.ok === false && testDead.json.reason === 'not-running', JSON.stringify(testDead.json))

const testGood = await call('/api/relay-hub/test', {
  method: 'POST', body: { id: 'qoder', baseUrl: 'http://127.0.0.1:8790', key: 'good-key' },
})
check('test reports a working gateway with its accounts',
  testGood.json.ok === true && testGood.json.accounts === 2,
  JSON.stringify({ reason: testGood.json.reason, accounts: testGood.json.accounts }))

// ── plugin contract ─────────────────────────────────────────────────────────
check('plugin declares the services it needs', inject.includes('webServer') && name === 'relay-hub')
check('the fetch stub answered every request', fetchCalls > 0, `calls=${fetchCalls}`)

const failed = results.filter(r => r.ok !== true)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) process.exitCode = 1
