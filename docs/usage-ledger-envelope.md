# Proxy usage ledger compatibility

The existing `ai-usage-tap` remains the only consumer of the consumptive usage
queue. This contract does not add a reader, change its polling endpoint, install
a collector or activate gateway telemetry.

New proxy rows carry `ledger_schema_version: 2`. The existing flattened token
columns and `schema` (the upstream token-breakdown schema version) keep their
meaning. `usage_event` retains the source accounting version, token breakdown,
and future metadata fields without flattening them away. The explicit `PRIVATE_FIELDS` keys (credentials, headers,
and named request/response payload fields) are recursively excluded; the API key is
used only to resolve the existing `client` label. A `source` value at any level of the
envelope (including a terminal summary) is published exactly like the `account` column:
a known client key becomes `client-key:<label>` and any other key-shaped value
`key:sha256:<10 hex>`. This is not a guarantee that
arbitrary future fields cannot contain sensitive values; new upstream payload
contracts require review before activation. This envelope is a usage
metadata contract, not an archive for arbitrary transport payloads.

The tap also exposes `correlation_id`, `attempt_number`, `retry_round`, and
`terminal` alongside existing role/reservation/routing fields. Missing fields
remain null. A role or reservation is never inferred from the model or account.
Older queue payloads and existing ledger rows remain readable: rows written before
the envelope (no `ledger_schema_version`, envelope or attempt fields) keep their
previous identity and token interpretation, and both kinds are read side by side.

## Attempts, terminal events and reimport

For attempt telemetry, one physical call is identified by its correlation and
positive attempt number, scoped by client, session, provider, account and
transport. The attempt number is monotonic across retry rounds within one
correlation; the round is retained as evidence, not substituted for identity.
Legacy events retain their existing attempt/request/upstream/message identity.
Without attempt telemetry, distinct same-account retries that share a request
ID cannot be reconstructed from historical rows.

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
