# Usage collectors

These are the existing collector sources. Publishing them does not install or enable them.
The tap owns the consumptive proxy usage queue and appends to the ledger. Direct collectors
merge Claude/Codex records with cursors and deduplication. Never start a second queue reader.

## Configuration

Keep deployment values and secrets outside git. The snapshot collector requires:

- `AI_BILLS_PROVIDERS_DIR`: provider Markdown directory.
- `AI_BILLS_PAYMENTS_FILE`: private payments YAML.
- `AI_BILLS_MAESTRO_DB`: existing orchestrator SQLite database (read-only access).
- `AI_BILLS_SNAPSHOT_TARGET`: approved SCP destination for the snapshot.
- `INFISICAL_PROJECT_ID`: secret-manager project identifier.

`AI_BILLS_INFISICAL_ENV` overrides the machine environment file; its default is
`~/.config/infisical/machine.env`. It supplies API URL and universal-auth credentials.
`AI_USAGE_KEYS_FILE`, `AI_BILLS_CLIPROXY_AUTH_DIR`, and `AI_BILLS_CLIPROXY_MGMT_URL`
configure local proxy access. Tokens remain local to their owner.

`AI_USAGE_PRICING` selects pricing YAML; the default is
`~/.config/ai-usage/pricing.yml`. Existing hosts/key mappings remain private operator files.
`ai-usage-report` resolves each logged model id in this order: its exact row; an alias
(`:variant`, a `-YYYYMMDD` or `-YYYY-MM-DD` snapshot suffix, `-thinking` on `claude-*` ids, a
prefix listed in `defaults.route_prefixes`, or an explicit `alias_of:`); an estimate from the
nearest earlier version of the same family and tier, used only when no row exists at all;
otherwise unpriced. A date is never read as a version, so a dated id is never estimated from a
newer model.
Estimates are reported in their own fields (`estimated_api_equivalent_usd`, `estimated`,
`estimated_from`) and never enter `api_equivalent_usd`. Rows without billable tokens cost
nothing at any price. `pricing.default.yml` documents the format and carries official list
prices with their sources.
Python operations use uv; the Python reporting utility also needs PyYAML available in
its approved runtime. Remote extractor shell settings remain per-host configuration.

The systemd files are source examples. Review runtime paths/dependencies before any
installation. Source import leaves existing schedules, collector state and permissions
untouched. Provider balance and token estimates are not verified invoice spend.

## Proxy-owned quota observations and registry bindings

The snapshot collector includes `codex_usage` from `ai-codex-quotas`, using a
read-only WHAM request with the proxy-owned access token and account header. It
never refreshes tokens. Each account has its opaque registry ID; an email lookup
is added only when unique. Failures retain their observation time and HTTP status.

`ai-claude-quotas` and `ai-codex-quotas` retry a rejected (HTTP 5xx) or failed direct
request twice with jittered delays. When the direct request still fails, the entry falls
back to the newer of two honest alternatives and says so in `source`: `proxy_headers`,
the quota the proxy read from response headers of the account's own traffic (passed by
the wrapper through `AI_BILLS_PROXY_QUOTA_FILE`, no extra provider request), or
`retained`, the last successful observation from the previous snapshot
(`AI_BILLS_PREVIOUS_SNAPSHOT`, the collector's own copy of what it last delivered), kept for at most five hours
(one session window), which also bounds the age of proxy header quota (and, for Claude, carried per-model limits). A fallback entry keeps `ok`
and `data` with the fallback's own `fetched_at`, has `status: null`, and records how the
direct request ended under `direct` (`status`, `error`, `attempted_at`). The dashboard
shows the number with the fallback's observation time and names the failed check
("Check rate-limited" or "Check failed") in the number's tooltip; alerts report the source as degraded, not failed. Only transient
failures fall back: a definite rejection such as HTTP 401 or 403 means the credential is
the problem and the entry stays `ok: false` with the direct status and error, as it does
when no alternative exists.

Claude and Codex never retry a 429 in the same run. The entry records `direct.retry_after_until`
(from `Retry-After`, seconds or HTTP date, default 15 minutes, capped at five hours), and
later runs send no direct request until then: the entry is a failed 429 observation ("next
attempt after HH:MM UTC") that keeps the deadline and still falls back as above. The deadline
is stamped with a fingerprint of the refused token (`direct.token_fp`), so a re-issued credential
reads directly at once. For Claude the wrapper
also passes each auth file's `status`, `status_message` (300 chars) and `unavailable` (also
in `proxy_auths`); when the proxy holds the credential in error (or unavailable) with a message
that reads like a dead refresh token (`invalid_grant`, `authentication_error`, `re-authenticate`,
any spelling), or the provider answers 401, the entry gets
`proxy_auth: {state: "expired", message, observed_at}` and, if it is not `ok`, the error
"Proxy OAuth expired — re-login proxy". A direct success clears it. A 429 fallback still applies;
a 401/403 still has none.

Claude entries are keyed by the auth file's name hash, and, when exactly one credential holds the
address, also by the e-mail and by a rename-proof id `sha256("oauth-account:claude:" + lower(e-mail))[:24]`.
The proxy renames the auth file on re-login; the previous observation (back-off deadline, last
value) is then found by the rename-proof or e-mail key. `ai-account-inventory` keeps file-name ids
and lists the rename-proof id under `aliases`.

`ai-model-probe` (run by the wrapper when the keys file has an `APIKEY=` line;
`AI_BILLS_MODEL_PROBE=0` disables it, `AI_BILLS_PROBE_URL` overrides the proxy base derived
from the management URL) checks once a day that every `claude-*` model in the proxy's
`/v1/models` answers a 1-token `/v1/messages` request. The snapshot's `model_probe` holds
`{checked_at, status: up|down, message, models: [{model, outcome, http_status, retried,
message}]}`; between checks the previous result is repeated. Outcomes: `ok`, `rate_limited`
(429, normal), `rejected` (other 4xx), and the alert classes `unknown_model`,
`unauthorized`, `server_error`, `unreachable`, each retried once after 10 s before it
counts. `status` is `down` on any alert-class outcome or when the catalog cannot be read.
No request or response body is stored.
`AI_USAGE_REPORT_BIN` overrides the report executable for staged deployments.
`ai-browser-refresh` (run by the wrapper when `AI_BILLS_BROWSER_REFRESH_URL` is set) sends
`AI_BILLS_BROWSER_REFRESH_TOKEN` as a bearer when present, which a hosted instance requires.

An app account may set `quota_snapshot_key` to its opaque proxy registry ID. This
explicit binding prefers collector evidence and prevents a fallback credential
refresh when the source is missing or reports an error. Existing unbound profiles
retain their original direct path when no matching snapshot exists.

`accounting.account_bindings` is a private array of `{id, members, label?,
quota_account_key?, billing_mode?}`. `members` contains known opaque registry IDs;
`id` is the canonical identity used by the routing policy and manual records.
Only these explicit aliases merge identities; shared email or provider names do
not. `quota_account_key` references an existing app account's key. Billing mode is
never inferred from OAuth filenames. Exact native auth bindings remain exclusively
in the routing service's private configuration.

Account inventory reads cached quota observations without polling providers. It
also uses matching collector quota observations, retaining their source timestamps.
Unsupported, stale and failed quotas remain unknown. Routing enrollment is read
from the active authenticated control policy, and becomes unknown on control-source
failure. `accounting.declared_inventory_complete` can mark the operator's declared
external inventory complete; it does not assert quota or financial completeness.

The report's `--rollup` output preserves `today` and adds `month`: the complete
current calendar month in `AI_USAGE_TIMEZONE`, independently of trend length.
Both carry per-client/model rankings, full API-equivalent (null if any price is
missing), and `priced_api_equivalent_usd` as the known subtotal. Ledger files are
never rewritten. Rankings sort by total tokens; API-equivalent is not a debit.

`ai-bill-collect.sh` runs the rollup inline only when `AI_USAGE_ROLLUP_CACHE` is unset.
With it set, `ai-usage-rollup-cache` (own schedule, e.g. every 15 minutes) writes the
rollup to that file atomically and the collector reads it; a file older than
`AI_USAGE_ROLLUP_MAX_AGE` seconds (default 1800) is reported as a failed
`token-ledger` source with an empty ledger, never as zero usage.

Rollup reads only timestamp-month ledger partitions overlapping the current month,
rolling 24 hours, or trend (30 days by default), with adjacent-date padding for timezones
and fingerprint matching. Keep the writers' `ledger-YYYY-MM.jsonl` naming convention;
unrecognized import names are read conservatively. Two passes retain reconciliation
keys and latest native-message positions instead of complete rows. Routing enrichment
uses batches of 400 rows. Memory therefore follows the selected partitions' distinct
identities and output groups, rather than the complete ledger history. Both passes
read the same file-size snapshot so concurrent appends wait until the next report.
`--day all` remains an explicit full-history report.

Native rows carry the identity the client is signed into on the host: `ai-usage-extract`
reads the Claude Code config (`~/.claude.json`, or `CLAUDE_CONFIG_DIR`) for the OAuth
email and each Codex home's `auth.json` for the id-token email, and stamps it as
`account_email`; `ai-usage-collect-direct` stores it as the ledger `account` with
`provider` set only when the log names a native model (`claude-*` in a Claude log, any
non-proxied Codex session). A host entry in `hosts.json` may list extra profile homes:
`{"host": "box", "codex_homes": ["/home/me/.codex-work"]}`; the default home
(`CODEX_HOME` or `~/.codex`) is always scanned. API-key Codex auth has no email, and a
signed-out client leaves `account` empty.

Current Claude Code logs carry no request id, so the report reconciles native Claude
rows against proxy rows by fingerprint: the same base model and identical token buckets
observed by the proxy within ten minutes is the same request, and the proxy row (which
names the credential that served it) is kept. Native rows that match nothing and carry a
signed-in identity are attributed to that account like proxy rows; rows without identity
remain `unreconciled_native` and stay out of unique totals and rankings.

`last_24h` is a third projection with `period: "rolling_24h"`: every row whose
timestamp falls in the 24 hours before the report ran, independent of the report
timezone, so it never empties at midnight. It is recency evidence for the
dashboard, not a substitute for the calendar day or month. Every projection also
reports `rate_limited` (rows the provider answered with HTTP 429; a subset of
`failed`) and a `by_upstream` breakdown keyed by provider and account with
`last_request_at`, because one identity can serve several providers and
upstream-key providers are only identifiable by provider. `by_account` keeps
merging one identity across providers and now carries `last_request_at` too.

Provider frontmatter can declare individual `subscriptions` with plan, amount,
currency, month/year period, renewal/end dates, account keys, manage/login links
and evidence. The collector only projects allowed metadata fields. Optionally set
`AI_BILLS_SUBSCRIPTIONS_FILE` to a private JSON array of the same individual plan
records; these travel with the snapshot and survive later collection. Explicit
`[[subscriptions]]` in app config override source records for that provider.
Unknown renewal dates stay null; quota reset times are never renewal dates.

### Railway subscription

[The Railway row](../config/subscriptions.railway.json) uses the existing subscription JSON
format. Add its single record to the private array selected by `AI_BILLS_SUBSCRIPTIONS_FILE`,
or point that variable at the supplied file if Railway is the only record. The account's
monthly price and renewal date are unknown. The row links to Railway sign in and workspace
billing. Update the existing row when the account's billing page confirms those values.

## Vast.ai prepaid GPU credit

The scheduled `ai-bill-collect.sh` passes `VAST_API_KEY` from the existing Infisical external
project (`prod`, `/ai/gpu-providers`) to `ai-vast-balance` over stdin. The collector uses
read-only GETs for the current user's `credit` and the paginated v1 instance list. The
normal snapshot includes both observations for the app's guards and billing dashboard. The legacy `vast.credit`
field remains available.

The collector keeps up to 24 hours of credit samples in
`${XDG_STATE_HOME:-$HOME/.local/state}/ai-bills/vast-credit.json` under the collector user.
`AI_BILLS_VAST_HISTORY_FILE` can select another writable state path. The burn estimate
uses observed credit drops divided by elapsed time, including flat intervals and skipping
intervals where the balance rises. It needs at least one hour of usable observations. Days
left is the current credit divided by positive estimated daily burn. A top up that occurs
between observations can mask usage. The rate and runway are estimates from balance
observations.

The dashboard shows each running instance's ID, label, GPU, current rate and uptime.
Uptime uses `uptime_mins` when available and falls back to time since `start_date`. Accrued
cost is estimated as uptime times current hourly rate. Rate changes, pauses and other
charges can make it differ from invoiced spend. A successful empty instance list means
no running instances.

## Alerts

`ai-bills-alerts` turns the snapshot into edge-triggered notifications without a
second source of truth: it reads the snapshot the collector just produced, never a
provider. Rules (thresholds match the dashboard): remaining allowance on the limiting
window per Claude/Codex account (warn below 25 % left, bad below 10 % or exhausted),
HTTP 429 counts in the rolling 24h window, failed or stale sources including the
snapshot itself, subscriptions renewing or ending within a few days, and the OpenRouter
prepaid balance. A condition is notified once when it enters a non-ok state or escalates
and once when it recovers. Per-condition state lives in the state directory,
history in `alerts-YYYY-MM.jsonl`, and `alerts.json` is included in the next snapshot
under `alerts` so the dashboard shows current conditions and recent events. Delivery is
ntfy topics from the private config (`config/alerts.example.yml`); with none configured
the process still records state and history. Deployments that use this standalone ntfy
runner can run it after each collect and once a day with `--summary`; `--dry-run` prints the evaluation without side effects.

Set `AI_BILLS_GUARDS_URL` and, when required, `AI_BILLS_GUARDS_TOKEN` in the
alerts process environment to include Reset Advisor notifications. The app's
guard report includes fresh account advice and can use measured paid credit
drain. Alerts fire per account when its verdict changes to `USE_NOW` or
`EXPIRING`. A `HOLD` verdict clears the edge silently. An unavailable guard
report leaves the previous edge state on disk.

## Guards

`ai-bills-guards` relays the app's `/api/guards` verdicts (`stale`, `consistency`, `probe`, `mapping`,
`credits`, `vast_balance`, `vast_instances`) to Uptime Kuma push monitors, so a failing guard pages without anyone opening the dashboard.
Configure `AI_BILLS_GUARDS_URL`, optionally `AI_BILLS_GUARDS_TOKEN` (bearer), and the push
URLs `AI_BILLS_KUMA_PUSH_STALE`, `AI_BILLS_KUMA_PUSH_CONSISTENCY`, `AI_BILLS_KUMA_PUSH_PROBE`, `AI_BILLS_KUMA_PUSH_MAPPING`,
`AI_BILLS_KUMA_PUSH_CREDITS`, `AI_BILLS_KUMA_PUSH_VAST_BALANCE` and
`AI_BILLS_KUMA_PUSH_VAST_INSTANCES` (an unset one is skipped; set a new one only after the app that reports
the guard is deployed, or its monitor reads "guard missing"); `AI_BILLS_GUARDS_ENV_FILE` names a private `KEY=VALUE` file read
without shell evaluation, explicit environment winning. Each push sets `status=up|down` and
`msg` (200 chars), replacing those parameters if the copied push URL already has them. An
unreadable endpoint pushes `down` to every monitor; a missing guard pushes `down`. Push
failures are logged without URLs or tokens and the exit status stays 0. Run the relay
after snapshot delivery.

Vast.ai uses two Uptime Kuma monitors of type **Push**. Set their URLs in the private relay
environment after the app exposes the new guards and the collector delivers its first Vast.ai
observation.

| Kuma monitor name | Relay environment variable |
|---|---|
| Zecori Vast.ai prepaid credit | `AI_BILLS_KUMA_PUSH_VAST_BALANCE` |
| Zecori Vast.ai instance uptime | `AI_BILLS_KUMA_PUSH_VAST_INSTANCES` |

Set `min_balance_usd` (default 5) and `max_instance_hours` (default 3) in the app's
`[guards.vast]` config to override the thresholds. Low credit and overdue uptime each push
`down` to their own monitor. Invalid, failed or stale observations also push `down` for
the affected guard. A fresh balance at or above the threshold and a fresh list with no
overdue instances return the respective guards to `up`. `ai-bills-alerts` has no role in these two monitors.

## Portable partner collector

`zecori-collect` runs the same extractor, ledger report and quota collectors on a partner's
machine without the proxy or the secret manager: `zecori-auth-shim` exposes the credentials
Claude Code and Codex CLI already keep locally, `ai-usage-collect-direct` reads the local session
logs (`AI_USAGE_LEDGER_DIR`, `AI_USAGE_EXTRACTOR`, `AI_USAGE_HOSTS` point it at the private state
directory), and the snapshot is `PUT` to the hosted instance. Details: `docs/partner-collector.md`.

## Projects (attribution)

`ai-usage-report` groups every period by `project` as well: rules in `AI_USAGE_PROJECTS`
(default `~/.config/ai-usage/projects.json`, example `config/projects.example.json`) map a
row's `client`, `client_prefix`, `host` (native rows only: the part of the client before `:`),
`account`, `provider` or `via` to a project name; the first rule whose every condition matches
wins, and rows no rule claims are reported as `unassigned`, never guessed. Each period carries
`attribution: {rules, assigned_requests, unassigned_requests}`. `ai-usage-report --by project`
prints the same grouping in text mode; the dashboard exports it as CSV (`/api/usage/export`).

## Reset-aware credential priority

`ai-quota-priority` makes the proxy spend the account whose weekly quota resets soonest
first. Each run (the example timer runs it every 60 s) reads the proxy management
`auth-files` list and the snapshot's `claude_usage` / `codex_usage`, then sets each Claude and
Codex credential's integer `priority` through `PATCH auth-files/fields`. The proxy treats
priority as a strict tier and applies it at once; existing session bindings move only when
they fail or expire.

- The newest observation per credential wins: the proxy's recorded rate-limit headers
  (fresh after every request) or the snapshot (covers idle accounts and early resets).
- Exhausted: the proxy holds the credential out of rotation (Codex quota gate, credential-wide
  cooldown), or a weekly/5h window is at 100 % or rejected with its reset still ahead. A window
  whose reset has passed counts as reset. Fable-only and overage rejections are ignored.
- Eligible credentials get `10 * N`, `10 * (N-1)`, ... by weekly reset, earliest first;
  exhausted ones get 0. Resets within five minutes keep their current order. Only differing
  values are written.
- A "has quota" observation older than `--max-age` (default 20 min) is unknown. Any unknown
  credential freezes its provider: nothing is promoted, only positively exhausted
  credentials are lowered. Missing data never lowers a credential.

Configuration: `AI_BILLS_PRIORITY_SNAPSHOT` (or `AI_BILLS_SNAPSHOT_TARGET`) for the snapshot,
`AI_BILLS_CLIPROXY_MGMT_URL`, `AI_USAGE_KEYS_FILE`, and optionally
`AI_BILLS_PRIORITY_PROVIDERS`, `AI_BILLS_PRIORITY_MAX_AGE`. `--dry-run` prints the decision
table and writes nothing. Transient failures log one line and exit 0. The script keeps no state.

The keys file needs both `MGMT=` and `APIKEY=`. Every request sends `Authorization: Bearer
<MGMT>`; writes also send the client key as `X-Api-Key: <APIKEY>`, because a proxy with
`managed-admission` enabled holds non-GET management requests from unclassified callers
(`403 managed_admission_hold/authentication_failed`). Never put the client key in the Bearer
header: the proxy counts it as a failed management login and bans the address after five.

### Local devctl feed and T3 state

Set `AI_BILLS_QUOTAS_LIVE_PATH` to a file in a directory shared with the local
devctl process under the same user. The collector replaces the file atomically
and keeps it private to that user. The version 1 feed contains `providers`
with per-provider freshness, account observations, and Antigravity groups.
Missing or expired evidence has status `unknown`. Cursor on-demand spending
is separate from included usage.

The scalar fields (`remaining_fraction`, `status`, `reset_at`, `observed_at`)
keep their meaning: per account the limiting window, per provider or group the
best usable account. Every provider, Antigravity group and account entry also
carries `windows[]`, one element per quota window:

| Field | Meaning |
|---|---|
| `key` | Stable window key: the duration when the source defines it (`5h`, `7d`, `1d`), otherwise the source's name (`primary`, `secondary`, `window`, `billing_cycle`, `month`, `period`). `cooldown` is a credential or group cooldown. Claude per-model weekly allowances use `7d:<model>` with `scope: "model"` and `model`. |
| `remaining_fraction` | 0..1, or `null` when unknown (out-of-range value, or a reset that has passed: a reset is not a renewal). |
| `resets_at` | When this window resets, or a cooldown's retry time; `null` if not reported. |
| `window_seconds` | Window duration (reported, or implied by a fixed window such as Claude's 5h/7d or Antigravity's weekly bucket); `null` if unknown. |
| `status` | `ok`, `exhausted`, `cooldown` or `unknown`. |
| `observed_at` | When the window was observed. |

Account entries add `eligible` (`true`, `false` or `null` when unknown) and
`eligibility` (`usable`, `exhausted`, `cooldown`, `unknown`), derived from
the account's own evidence. Proxy credential membership is not part of it.

Aggregation of provider and group `windows[]`: per key, the window of the
least available usable account, because a request can land on any of them
(ties go to the later reset). If any usable account's window with that key is
unknown, the aggregate is unknown. An account that does not report a key does
not take part in that key. If every account is blocked, the windows are those
of the account that recovers first (the one behind the scalar `reset_at`).
Different keys are never combined. Antigravity groups aggregate their own
windows; the provider entry lists each group's windows under a group-qualified
key (`gemini/7d`, with `group`), and so does each account.

`ai-bill-collect.sh --provider <name>` refreshes only that provider's entry.
The targeted run does not send a snapshot or collect billing data. Cursor
reads an optional `AI_BILLS_CURSOR_USAGE_FILE` containing account-keyed
`{ok, fetched_at, data}` observations in the normalized Cursor usage shape.
A `cursor_usage` section from the previous local snapshot also works.

Set `AI_BILLS_T3_STATE_FILE` or `AI_BILLS_T3_STATE_CMD` to attach a trusted,
metadata-only devctl state projection to the snapshot. When both are set, an
existing file takes precedence. The command runs with the collector's
permissions and times out after eight seconds.

## Billing evidence (Renewals)

Payments come only from card statements; emails are read only for payment failures (dunning).

`ai-gmail-receipts-refresh --config FILE --output FILE` runs the Gmail reader for every `gmail:` account of the renewals
config (`{endpoint, account_index, query, max_threads, profile_id}`) and replaces the file only when all accounts were
read. `ai-gmail-receipts.mjs --stdin` (settings as JSON on stdin, so the query never shows in the process list) reads
billing emails from a signed-in Gmail tab of a resident CDP profile (search and print view, read-only, under a browser
lifecycle lease) and prints one JSON line per message.

`ai-billing-evidence --config FILE [--receipts FILE] [--state FILE]` (`AI_BILLS_RENEWALS_CONFIG`,
`AI_BILLS_RECEIPTS_FILE`, `AI_BILLS_EVIDENCE_STATE` in the collector; the state defaults to
`~/.local/state/ai-bills/billing-evidence-state.json`, so a payment failure survives a missing receipts file) produces
`snapshot.billing_evidence`. It reports `complete: false` when a configured statement or the receipts file could not be
read; alerts then raise but never clear (an open one is held and stays listed), and the dashboard shows a notice.
Keep exactly one file per card and month: a corrected export replaces the file. Two files of one card and month are
ambiguous: neither is read, the month keeps its last read, and `billing-evidence:incomplete` asks to leave one file.
Each month read is kept in the state file, so a month whose file is broken, archived or deleted keeps its last read.
An unreadable state fails the run. While a read is incomplete, payment alerts can raise but never clear. A failed evidence
run falls back to the last good output marked `error`/`stale`. A receipts file older than `receipts_max_age_hours`
(config, default 26) counts as an incomplete read: the Gmail refresh keeps the previous file when it fails. The config is
operator data and stays outside the repo:

```yaml
merchants:            # a rule reads statements (descriptor) or emails (from/subject)
  # Statement lines: rules bound to the line's card (`statement` = the statement spec's `id`) win over unbound rules;
  # a line that rules of two different subscriptions match at the same level is ambiguous and stays unmatched.
  - subscription_id: example-cloud
    descriptor: 'EXAMPLE CLOUD'         # card statement merchant text (regex): payments
    statement: card-a                   # optional: only lines of the statement with `id: card-a`
    payment_method: Visa 1234           # last four digits at most
  - subscription_id: example-cloud
    from: '@billing\.example\.com'      # email sender (regex): payment failures only
statements:
  - path: /path/to/statements/card-a-*.csv   # one file per statement month, the month in its name (card-a-2026-11.csv);
                                              # a corrected export replaces that file (one file per month)
    id: card-a                          # stable per card: line ids derive from it
    date_column: date
    merchant_column: merchant
    amount_column: amount
    currency: USD                       # required (or currency_column)
    decimal: '.'                        # optional; without it ambiguous values (1.234) are refused
    reference_column: reference         # optional transaction id: a corrected line keeps its identity
    date_format: dmy                    # iso | dmy | mdy
    payment_method: Visa 1234
```

`ai-bills-alerts` raises `dunning:<id>` (a failed payment with no later statement payment) and `charged-cancelled:<id>`.
