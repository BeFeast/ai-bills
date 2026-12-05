# Proxy usage ledger compatibility

The existing `ai-usage-tap` remains the only consumer of the consumptive usage
queue. This contract does not add a reader, change its polling endpoint, install
a collector or activate gateway telemetry.

New proxy rows carry `ledger_schema_version: 2`. The existing flattened token
columns and `schema` (the upstream token-breakdown schema version) keep their
meaning. `usage_event` is built from an explicit allow-list of structured
accounting fields — identifiers, model, timestamps, token buckets, status and
attempt telemetry (`USAGE_EVENT_FIELDS` in `ai-usage-tap`) — copied verbatim; it
is not a filtered copy of the whole raw queue record. A field CLIProxyAPI adds
tomorrow is therefore absent from the envelope until the allow-list is updated
to include it, rather than passing through silently. Ids and the model id are
never hashed: they are identifiers, not credentials. The API key is used only
to resolve the existing `client` label and never otherwise copied anywhere.

Free-text upstream payloads never enter the envelope at all: `fail.body`, a
terminal summary's `message`, and any nested `body` are dropped entirely, kept
only as a fixed short category plus the HTTP status and error code
(`error_summary()`/`terminal_summary()` in `ai-usage-tap`). `source` — at the
event level, inside `terminal`, or inside one of `terminal.attempts` — is
published exactly like the `account` column (#112): a known client key becomes
`client-key:<label>`, any other whole-value key-shaped string becomes
`key:sha256:<10 hex>`, and a compound value (an e-mail with an embedded key,
`Bearer sk-...`, a JSON- or percent-encoded `x-api-key`, a key wrapped across a
newline) goes through a last-resort scrubber instead of either a blanket
pass-through or a blanket hash — an `@` in the value is never a reason to skip
scrubbing the rest of it. That scrubber runs only on the handful of allow-listed
fields that can carry user- or operator-provided text (`source` today); it is
not a general-purpose filter over the whole record. This is not a guarantee
that a future allow-listed free-text field cannot carry a sensitive value; new
upstream payload contracts require review before activation. This envelope is a
usage metadata contract, not an archive for arbitrary transport payloads.

The tap also exposes `correlation_id`, `attempt_number`, `retry_round`, and
`terminal` alongside existing role/reservation/routing fields. Missing fields
remain null. A role or reservation is never inferred from the model or account.
Older queue payloads and existing ledger rows remain readable: rows written before
the envelope (no `ledger_schema_version`, envelope or attempt fields) keep their
previous identity and token interpretation, and both kinds are read side by side.

## Attempts, terminal events and reimport

For attempt telemetry, one physical call is identified by its correlation and
positive attempt number, scoped by client, session, provider, account and
transport — never by request ID, which a retried call can share across several
distinct attempts. The attempt number is monotonic across retry rounds within
one correlation; the round is retained as evidence, not substituted for
identity. Legacy events (predating correlation tracking) fall back to their
request/upstream/message identity. A legacy row and a later v2 reimport of the
*same* physical attempt still collapse to one: the report links a request ID to
the telemetry identity of its lowest-numbered v2 attempt, so the two forms of
the same event resolve to one identity even though neither carries the other's
fields.

Within one identity, the most complete copy always wins — complete token
evidence over incomplete, regardless of which copy was imported first. An
upstream ID is likewise never treated as "already accounted for" by an
incomplete proxy record, in either the direct collector's write-time guard or
the report's read-time join: an exact `upstream_request_id` match between a
proxy and a native observation merges them, keeping the complete side's tokens
and, when the surviving side lacks an `account`, filling it from the other —
so the row is joined rather than left in `unreconciled_native` for want of a
label alone.

The report deduplicates proxy observations before matching native fingerprints.
Reimporting the same observations therefore adds neither billable attempts nor
extra slots that could hide distinct native usage. The tap itself remains
append-only; the read projection performs reconciliation without rewriting
stored evidence.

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

Offline fixtures cover success, same-account retry, account fallback,
terminal-only exhaustion, reimport, native reconciliation, unknown metadata,
credential/header exclusion and legacy compatibility. Run them without querying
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
