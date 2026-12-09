# Relay Hub

Shows the accounts and remaining credits of several relay (reverse-proxy) gateways in one
place, plus the balance of your own DeepSeek official account.

## What it adds

| Surface | Where | What it shows |
|---|---|---|
| Panel | Sidebar icon → main column | Every account of every enabled gateway: name, realm, remaining credits, used/total, and the account's state. Each card has a `Turn off` button; turned-off gateways collapse into one compact band at the bottom with a `Turn on` button. |
| Strip | Directly under the message box | One right-aligned pill folding every gateway together: a state dot, total remaining credits, total money per currency, and how many accounts are visible. Clicking it opens the [account popover](#account-popover). |
| Settings page | Settings → Relay Hub | Each gateway's address and API key, an enable switch, the refresh interval, the interface language, whether the strip appears, and which accounts to hide. |

## Turning a gateway off

`sources[].enabled` is the single switch behind three behaviours at once: the gateway
stops being probed, it stops being read, and it stops counting towards the strip and the
panel summary. That one field covers both "hide a relay pool" and "stop reading the
DeepSeek balance" — the official balance is just another source.

The panel exposes it directly, because a switch buried in the settings page is not
where you notice a pool is noisy. Each enabled card carries `Turn off`; the turned-off
gateways fold into a dashed band at the bottom of the page, one row each, with
`Turn on`. The band is deliberately not a card: several off pools cost one screen
line each instead of one card each.

The toggle posts only `{ id, enabled }`. The Host merges a partial request over the
stored config, so the address and the credential-store key survive untouched — turning
a gateway off and on again must not cost you its API key. No plugin reload is needed:
`currentConfig()` re-reads the Loader entry on every request, so the next poll already
sees the new value.

A turned-off gateway keeps its place in the source list and is reported with
`status: "disabled"`, so the panel and the strip can distinguish "you switched this
off" from "this gateway broke".

## Account popover

Clicking anywhere on the strip opens a popover listing every account of every pool,
grouped by gateway. Each row repeats what the panel shows — name, realm, remaining,
used/total, and state — and the footer gives the combined total plus how many accounts
have no recorded balance yet.

Pool headers are rendered as filled bands: a small-caps label on a tinted strip, with
the account rows indented underneath. Account names stay plain sentence case at body
size. The two levels must never look alike — with three pools of near-identical
account rows, an unstyled heading reads as just another account and the grouping
stops being legible.

The strip itself stays a single pill: folding every pool into one line keeps it inside
the composer's width, where a per-gateway breakdown would wrap or scroll. The pill
reports the worst state among the gateways, so a rejected key or an unreachable
gateway cannot hide behind a healthy one — the dot turns and the text names the state.
Pool names and per-account figures live in the popover, one click away.

The popover is portalled to the document body rather than rendered inside the dock.
The composer dock clips its contents, so an inline popover would be cut off above the
message box; portalling lets it open upward when the composer sits low on the screen
and flip downward when it does not. It closes on Escape, on a click outside, and on
the close button. Hiding the strip in Settings closes it too.

If the host does not expose `react-dom`, the popover degrades to an inline overlay
instead of disappearing — a misplaced popover is better than a dead click.

## Language

The settings page offers **Follow interface** (default), **中文**, and **English**.

- *Follow interface* reads the GUI locale on every change, so switching DSH itself to
  Chinese translates this plugin immediately without a reload.
- Picking 中文 or English pins the plugin's language regardless of the GUI locale.

The choice is stored in plugin configuration and pushed to every mounted surface, so
the panel, the strip, the popover and the settings page stay in one language. The
sidebar icon label and the settings entry name are read on each render and follow the
same setting.

## Supported gateways

The plugin reads one endpoint per gateway, chosen so that a poll never forces an
upstream credit refresh:

| Gateway | Liveness probe (no key) | Credits endpoint (key) |
|---|---|---|
| WorkBuddy (`workbuddy2api`) | `GET /healthz` | `GET /status` |
| Qoder (`qoder-proxy`) | `GET /health` | `GET /credits/summary` |
| Trae (`trae2api-hub`) | `GET /health` | `GET /credits/summary` |
| DeepSeek official | *(none — the balance call doubles as the probe)* | `GET /user/balance` |

Credits and money are kept apart everywhere: gateway credits are an abstract count, the
official balance is money in `CNY` or `USD`. An account row prints `¥110.00` for money and
a bare `500` for credits, and the totals carry credits and one figure per currency
separately rather than summing them into a number that means nothing.

The probe also checks the `service` field each gateway reports, so a different
program answering on the same port is reported as **not-our-service** instead of
being mistaken for a healthy gateway.

Endpoints that make the gateway refresh an account's balance from upstream —
`/accounts/credits`, `/accounts/credits/usage`, `/panel/api/packages`,
`/panel/api/accounts/<uid>/balance` — are deliberately never called. They cost
upstream requests and can trip a gateway's own rate limiting.

## States

| State | Meaning |
|---|---|
| `ok` | The gateway answered and reports accounts. |
| `empty` | The gateway answered but reports no accounts. |
| `unauthorized` | No key is stored for this gateway, or the key was rejected. |
| `not-running` | Nothing answered at that address. Treated as neutral, not as an alarm. |
| `not-our-service` | Something answered, but its `service` field is not the expected gateway. |
| `disabled` | Turned off in Settings. |

Per account: `ok`, `low` (at or below the threshold), `exhausted` (zero or below),
`cooling`, `disabled`, and `unknown` for a balance the gateway has never recorded.
An unknown balance is never counted as zero: the totals add only known values and
state how many accounts are unknown.

## Keys

API keys are written to the DSH credential store under `relay-hub/<source id>` and
never to plugin configuration. The settings page shows only whether a key is stored.
Leaving a key field empty keeps the stored key; clearing it requires the gateway to
be re-keyed through the same field with a new value.

## Limitations

- Polling runs in the Host process. The default interval is 60 seconds and the
  minimum is 15; a hidden page stops polling until it is visible again.
- Saving settings rewrites the plugin's Loader config, which reloads the plugin. The
  page is not reloaded automatically; refresh it if a row stays stale.
- Credits are whatever the gateway last recorded. A balance that has never been
  refreshed upstream shows as unknown rather than as a guess.
