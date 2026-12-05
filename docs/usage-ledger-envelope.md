# Proxy usage ledger compatibility

The existing `ai-usage-tap` remains the only consumer of the consumptive usage
queue. This contract does not add a reader, change its polling endpoint, install
a collector or activate gateway telemetry.

New proxy rows carry `ledger_schema_version: 2`. The existing flattened token
columns and `schema` (the upstream token-breakdown schema version) keep their
meaning. `usage_event` is built from `USAGE_EVENT_SCHEMA` in `ai-usage-tap`, an
explicit map of structured accounting fields to their types; it is not a filtered
copy of the raw queue record. A field CLIProxyAPI adds tomorrow is absent from the
envelope until the schema lists it. The API key is used only to resolve the
`client` label and is never copied anywhere.

## Strict writer: typed schema

Every value the tap writes, in `usage_event` and in the duplicated top-level
ledger columns, passes a type check. A value that fails is written as `null`. It
is never coerced, truncated or stringified, so a credential placed in any input
field cannot reach the ledger line.

| Kind | Fields | Accepted |
|---|---|---|
| integer | token buckets, `latency_ms`, `ttft_ms`, `attempt_number`, `retry_round`, `fail.status_code`, terminal counters | a real JSON integer (not a bool, float or numeric string) within a fixed range: tokens 0–10^12, durations up to one day, counters up to 10 000, HTTP status 100–599 |
| boolean | `failed` (envelope and terminal) | a real JSON boolean; the `failed` column is true only for `true` |
| code | `provider`, `role`, `billing_mode`, `fallback_reason`, `auth_type`, token `quality`, `fail.code`, terminal `reason` | `^[a-z][a-z0-9_.-]{0,63}$`, no key prefix (`sk-`/`pk-`/`rk-`/`ak-`) anywhere, no random alphanumeric run of 16+ characters; `fail.code` may also be an integer 0–99 999 |
| id | `request_id`, `correlation_id`, `attempt_id`, `managed_request_id`, `session_id`, `reservation_id`, `upstream_request_id` | `^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`, no key prefix, all-digit only up to 20 digits, no separator-free random run of 40+ characters. Ids are never hashed |
| id or integer | `auth_index`, `policy_version` | an id, or an integer 0–2^31−1 |
| model | `model`, `alias` | model-name characters (`A-Za-z0-9._:/@+[]-`, up to 128), at least one letter, no key prefix, no random run of 24+ characters |
| timestamp | `timestamp` / `ts` | ISO 8601 with seconds and a zone |
| endpoint | `endpoint` | reduced to a path template: optional HTTP method, no scheme, host, query or fragment; numeric, UUID and hex segments become `{id}`, any segment that is not plain path text (key prefix, random run, percent-encoding) becomes `{param}` |
| label | `source`/`account`, `client`, terminal `source` | #112 masking: a known client key becomes `client-key:<label>`, a whole-value key `key:sha256:<10 hex>`, and a compound value goes through the last-resort scrubber. A non-string value is `null` |
| token objects | `token_breakdown`, legacy `tokens` | rebuilt from their known keys only; each bucket is an integer or `null`, an unknown bucket is dropped |

Two consequences need care:

- A `null` token `quality` or `schema` reads back as "supported and complete".
  When either is present but fails validation, every token bucket is withheld
  too, so the row is reported as `token_usage_unknown` rather than confirmed.
- A non-null `terminal` marks a request-closing summary. `terminal_summary()`
  copies only the allow-listed typed fields (`TERMINAL_FIELDS`, and
  `TERMINAL_ATTEMPT_FIELDS` for each entry in `attempts`); `message`, `body` and
  any unknown field are dropped. A `terminal` that is present but not an object
  is written as `{}`, so the row still closes the request without copying data.

`fail` is reduced to `status_code`, a fixed `category` derived from it, and
`code`. Free-text upstream payloads (`fail.body`, a terminal `message`, any
nested `body`) never enter the ledger.

Limits: an unprefixed random value placed in an id field and shorter than the
random-run limit is indistinguishable from a provider id and is kept. Label
fields can carry operator text and rely on the #112 masking and scrubber. New
upstream payload fields require a schema entry and review before they are
written; this envelope is a usage metadata contract, not an archive for
transport payloads. `tests/test_usage_envelope.py` injects a synthetic key
marker into every input field, nested included, in several shapes (string,
int-like string, integer, object, list, compound text) and asserts it never
appears in the serialised ledger line.

The tap also exposes `correlation_id`, `attempt_number`, `retry_round`, and
`terminal` alongside existing role/reservation/routing fields. Missing fields
remain null. A role or reservation is never inferred from the model or account.
Older queue payloads and existing ledger rows remain readable: rows written before
the envelope (no `ledger_schema_version`, envelope or attempt fields) keep their
previous token interpretation, and both kinds are read side by side.

## Attempts, terminal events and reimport

The report's identity and reconciliation rules are unchanged by this contract:
observations are deduplicated by attempt, request, upstream or native message id
as before, and native observations are joined to proxy observations by upstream
id or by model and token fingerprint as before. Identity by correlation and
attempt number, legacy/v2 reimport collapsing and completeness-ranked merging of
proxy and native observations are tracked in #169.

A non-null `terminal` identifies a request-closing event. It remains in the
ledger with its metadata, but it contributes no tokens, cost, requests, failures
or rate-limit counts to the usage report. It also cannot suppress a native
observation through the direct collector or report reconciliation. Real failed
attempts continue to contribute their own observed usage and failure counts.
Terminal metadata remains available to separate liability/recovery consumers;
this patch does not settle unresolved reservations.

For new rows, absent token buckets, unsupported token schema or incomplete
token quality withhold pricing and complete token totals. The report exposes
`token_usage_unknown`; known physical-attempt counts remain available. Numeric
group/trend fields retain validated known subtotals and carry the same marker;
the dashboard and billing views label these as known subtotals, and CSV leaves
the unknown full token amount empty. Unsupported schemas contribute no confirmed
token subtotal and cannot suppress native usage through fingerprint matching. Explicit
numeric zero usage is different from absent evidence. Legacy rows retain their
prior interpretation because discarded evidence cannot be recovered by a reader.

## Verification and activation boundary

Offline fixtures cover success, retry and account fallback, terminal-only
exhaustion, reimport, unknown metadata, the typed schema, credential/header
exclusion and legacy compatibility. Run them without querying
the production queue:

```sh
uv run --project collector python tests/test_usage_envelope.py
uv run --project collector python tests/accounting-collectors.test.py
AI_BILLS_ALERTS_CONFIG=/dev/null uv run --project collector python -m unittest discover -s tests -p 'test_*.py'
bun run typecheck
bun run test
```

Deployment must coordinate the tap, report and direct collector: an old report
does not understand terminal summaries. Source tests prove compatibility with
synthetic events, not gateway instrumentation, live accounting completeness,
reservation settlement or upstream crash/queue-loss recovery. Those remain
separate activation prerequisites.
