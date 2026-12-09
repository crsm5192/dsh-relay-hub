# Relay Hub

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that puts every
account of your relay (reverse-proxy) gateways in one place: a sidebar panel, a clickable
strip under the composer, and a settings page.

Written against three gateways and tested against them:

- [trae2api-hub](https://github.com/shuishuipingan/trae2api-hub)
- [qoder2api-hub](https://github.com/shuishuipingan/qoder2api-hub)
- [workbuddy2api-panel](https://github.com/linguo2625469/workbuddy2api-panel)

It also shows the **DeepSeek official account balance**, read straight from
`GET https://api.deepseek.com/user/balance`, so the credit pools of your relays and the
real money on your own account sit on one page.

Anything that exposes a public probe endpoint plus an authenticated account/credits
endpoint fits the same pattern — the built-in kinds are just the shapes those gateways
and the official API happen to use.

## What you get

| Surface | Where | What it shows |
|---|---|---|
| **Panel** | Sidebar icon → main column | Every account of every enabled gateway: name, realm, remaining credits, used/total, and the account's state. Each card carries a `Turn off` button; turned-off gateways fold into one compact strip at the bottom with a `Turn on` button, so switching a pool out of the way is one click and does not need the settings page. |
| **Strip** | Right-aligned pill under the composer | Total credits, total money per currency, and account count. One dot reports the *worst* state across gateways, so a single dead pool is never hidden by a healthy one. Click it to open the [account popover](#account-popover). |
| **Settings page** | Settings → Relay Hub | Each gateway's address and API key, an enable switch, the refresh interval, the interface language, whether the strip appears, and which accounts to hide. |

### Account popover

Clicking the strip opens a popover listing every account of every pool, grouped by gateway.
Pool headers are rendered as filled bands with a small-caps label, so a gateway name can
never be mistaken for one more account row. The footer gives the combined total plus how
many accounts have no recorded balance yet.

The popover portals to `document.body` — the docked composer clips its children, so an
inline popover would be cut off.

### States

Per gateway:

| Status | Meaning |
|---|---|
| `ok` | Probed and read successfully. |
| `empty` | Reachable, but the gateway reports no accounts. |
| `unauthorized` | Reachable, but no API key is stored, or the gateway rejected it. |
| `not-running` | No HTTP answer at all — wrong address, nothing listening, or a timeout. |
| `not-our-service` | Something answered on that port, but it is a different service. |
| `disabled` | Turned off in Settings. |
| `error` | Answered, but with an unexpected status or body. |

Per account: `ok`, `low` (at or below the low-credit threshold), `exhausted` (zero),
`cooling`, `disabled`, `unknown` (the gateway recorded no balance). A gateway-reported
disable or cooldown outranks the balance number — an account that cannot be used is not
"fine because it still has credits".

## Install

Install straight from the repository URL — in the plugin manager UI, or through the tool:

```
https://github.com/crsm5192/dsh-relay-hub
```

A local checkout works the same way:

```bash
dsh plugin install link:C:\path\to\dsh-relay-hub
```

Either form ends up as one bundle row in the profile. Use one or the other, not both: a
repository install and a `link:` install of the same package are different dependencies
and will fight over the same name.

The bundle patches itself into the profile via `cordis.patch.yml`; no build step, no
runtime dependencies, no install scripts to approve.

### Updating

A repository install pins the commit that was current when you installed it. To pick up a
newer one, uninstall the bundle and install it again from the same URL — the plugin manager
does not offer an in-place update for an unpinned Git spec.

After installing, open **Settings → Relay Hub** and fill in each gateway's address and API
key. Saving a key restarts the plugin so the new configuration takes effect; the panel
comes back on its own.

Uninstalling removes the code but not the stored API keys nor the configuration left in the
profile; clear them in the settings page first if you want them gone.

## Configuration

| Field | Default | Notes |
|---|---|---|
| `sources[].baseUrl` | `http://127.0.0.1:7863` / `:8790` / `:8791` / `https://api.deepseek.com` | Any HTTP(S) base URL. Trailing slashes are trimmed. |
| `sources[].enabled` | `true` | A disabled gateway is skipped entirely — no probe, no request, and it stops counting towards the strip total. Toggle it from the panel (`Turn off` / `Turn on`) or in the settings page. |
| `sources[].label` | gateway name | Shown in the panel, the strip tooltip and the popover. |
| `hiddenAccounts` | `[]` | `"<sourceId>:<accountId>"` pairs hidden from the panel, the strip total and the popover. |
| `showInComposerDock` | `true` | Set `false` to remove the strip but keep the panel. |
| `refreshSeconds` | `60` | Clamped to 15–600. Polling stops while the tab is hidden. |
| `lowCreditThreshold` | `10` | At or below this, an account is shown as `low`. |
| `language` | `auto` | `auto` follows the GUI locale; `zh` / `en` pin it. |

API keys are **not** configuration. They live in the DSH credential store under
`relay-hub/<source id>`, are written through `ctx.credentials.modifyRecord`, and are never
returned to the browser — the settings page only learns whether a key is stored.

## Gateways it talks to

| Kind | Probe (no key) | Accounts (key) |
|---|---|---|
| `workbuddy` | `GET /healthz` → `service: "workbuddy2api"` | `GET /status` |
| `qoder` | `GET /health` → `service: "qoder-proxy"` | `GET /credits/summary` |
| `trae` | `GET /health` → `service: "trae2api-hub"` | `GET /credits/summary` |
| `deepseek` | *(none — the balance call is the probe)* | `GET /user/balance` |

The probe response's `service` field is checked, so a different service squatting on the
same port is reported as `not-our-service` instead of being read as a healthy gateway.

### Credits and money are not the same unit

The gateways report abstract **credits**; the DeepSeek official API reports **money** in
`CNY` and `USD`. Relay Hub never adds the two, and never adds one currency to another:

- an account row shows `¥110.00` for money and a bare `500` for credits;
- the strip reads `882.4 积分 · ¥110.00`;
- the totals carry `remain` (credits only) and `money: [{ currency, remain }]` separately.

A DeepSeek row also treats `is_available: false` as authoritative: a stale total is still
reported by the API after the account can no longer call it, so the row shows `exhausted`
rather than a healthy number. Money has no used/total pair, so that column shows `—`.

The DeepSeek source accepts either `https://api.deepseek.com` or the OpenAI-compatible
`https://api.deepseek.com/v1` — the trailing `/v1` is stripped, because `/v1/user/balance`
does not exist. The key is a normal official API key (`sk-...`); the DSH login token is a
different credential and will not work.

Relay Hub only reads. It never touches `/accounts/credits`, `/panel/api/*` or any endpoint
that would spend or refresh a gateway's own upstream quota.

## Development

No dependencies, no build step. Both halves are plain ES modules.

```bash
node --check index.js
node --check client.js
node _smoke.mjs          # Host half: 48 checks, fully offline (fetch is stubbed)
node _client_smoke.mjs   # Client half: renders every surface against a React shim
```

`_smoke.mjs` stubs `globalThis.fetch` with canned gateway payloads, so it needs no network
and no running gateway. `_client_smoke.mjs` builds a minimal React shim, loads the bundle
fresh per scenario, and asserts on the rendered tree — including that no literal colour
appears anywhere, since every surface must use the DSH theme tokens.

### Layout

```
index.js             Host half: routes, probes, parsing, credential reads, config writes
client.js            Client half: panel, strip, popover, settings page, i18n
cordis.patch.yml     The bundle patch that inserts the plugin
locale/{en,zh}.json  Display metadata (title / description / detail page)
docs/DETAIL.md       The longer description shown in the plugin list
_smoke.mjs           Host-side offline test
_client_smoke.mjs    Client-side render test
```

## Notes

- The Host process polls. Browsers only read the snapshot the Host already has, so several
  open tabs share one set of upstream requests.
- Balances are what the gateway last recorded. Nothing here refreshes a gateway's own
  upstream quota. The DeepSeek row is the exception: it is the official API's own live
  answer, so it is as fresh as the last poll.
- The plugin registers four slots: `main` + `sidebar.panellist` (the panel and its icon),
  `conversation.composer.dock` (the strip) and `settings.section` (the settings page).
- API routes live under `/api/relay-hub` and require the `x-relay-hub: 1` request header,
  which doubles as a CSRF guard — a cross-site form or a bare navigation cannot send it.

## Licence

MIT
