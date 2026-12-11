# PostgreSQL usage ingest

`collector/ai-usage-ingest` is an opt-in compatibility collector. It reads
append-only JSONL written by the existing proxy tap and direct collector. The
JSONL writers and SQLite reporting continue on their existing schedules.

Run the command periodically with Python 3.11+ from the collector checkout.
Provide a tenant's existing ingest bearer through `ZECORI_INGEST_TOKEN_FILE` or
`ZECORI_INGEST_TOKEN`. The server resolves the tenant from the active digest in
`ingest_tokens`.

```sh
python3 collector/ai-usage-ingest \
  --endpoint https://zecori.example/api/usage/ingest \
  --tenant 11111111-1111-4111-8111-111111111111 \
  --outbox ./usage-outbox.sqlite \
  --source collector-a \
  ./ledger-2026-12.jsonl
```

Keep the outbox on a persistent local filesystem in a directory private to the
collector and reuse it between runs. It is bound to the exact HTTPS endpoint and
tenant UUID. The source namespace must be stable and unique to one JSONL writer
set within the tenant. Pass each partition by its original filename, including
old partitions that may still receive late events. Each supplied file starts at
byte zero on first use. Supply current partitions deliberately. A run with no
filenames drains already-captured batches.

The collector queues complete lines in SQLite and advances their file offset in
the same durable transaction. It leaves trailing partial lines for the next run.
A malformed line, a replaced partition or a detected truncation halts capture
with the last durable cursor intact. Keep source partitions append-only and keep
them available until capture is complete. Use a new partition name for a new
file. Each run captures at most 5,000 rows per supplied file and delivers at most
20 batches. Failed sends leave the head batch queued, with retry delays from one
second to five minutes across restarts. The schedule determines how soon a due
batch is retried. A process lock serializes invocations on the same outbox.

The endpoint accepts JSON `{"observations":[...]}`, up to 250 observations and
512 KiB per request. Send the expected tenant UUID in `X-Zecori-Tenant`. The
bearer alone establishes authority. `sourceId` is `proxy` or `direct`.
`sourceEventId` identifies a single source occurrence. For JSONL it is a SHA-256
digest of the logical partition ID and byte offset. Reference fields use SHA-256
digests, nonnegative 64-bit counters use decimal strings, and absent values are
omitted. Only typed ledger fields are accepted. The collector reuses the
existing attempt identity rules and hashes those keys separately so distinct
source observations of the same attempt remain visible. It sends no raw input
rows or credentials.

Updated collectors also send a canonical content digest, token subtotal evidence,
and typed attribution metadata. PostgreSQL stores this evidence separately so
replaying Stage 2 deliveries can fill it without rewriting the observations.
The projection fingerprint is sent separately when Stage 2 would omit the
fingerprint because the model is absent or fails typed validation.

The server commits the whole batch in the authenticated tenant's RLS context.
Repeated delivery keys keep the first observation. An evidence-bearing replay
must match its stored typed fields. A mismatch returns HTTP 409 and rolls back
the batch. Check the source namespace and partition filename before retrying.
An HTTP 200 response with `committed: true` and the matching `batchSha256`
confirms the exact request
payload, even if every observation was already committed on a prior attempt.
The outbox removes a batch only after checking this receipt.
Permanent HTTP 4xx responses and HTTP 409 evidence conflicts do not block the
outbox head forever. Those batches move to a local `dead_letter` table with a
structured report entry (payload digest, observation count, status and reason),
exit code `2`, and the original payload kept for inspection without printing
raw credentials. Exit code `2` describes new dead letters in that invocation.
The outbox may still contain retryable work, including after exit code `2`.
Check the pending count and keep running delivery while work remains. Retryable
outages and HTTP 408/429 still use exponential backoff on the head batch.

Deploy the Zecori server build with Stage 3 ingest and projection routes before
widening collector delivery. Older collectors against a newer server can replay
idempotently. A newer collector against an older server may send evidence fields
the server rejects with HTTP 409; keep the prior server live until collectors
are updated.

The compatibility collectors bind each partition to `(device, inode)`. Log
rotation that creates a new inode for the same filename requires a new
partition name. Rotation with `copytruncate` leaves the inode unchanged: the
collector cannot tell that bytes were rewritten and may treat replaced bytes as
late appends. Prefer rename-based rotation during the compatibility window.

## Import a history snapshot

Use the same source namespace and original partition filenames as live ingest.
Each partition's stable digest and byte offsets make overlapping live deliveries
and historical replay idempotent. Use a separate persistent SQLite state file
for the import. Run with the same ingest bearer configuration as live ingest.

```sh
python3 collector/ai-usage-backfill \
  --endpoint https://zecori.example/api/usage/ingest \
  --tenant 11111111-1111-4111-8111-111111111111 \
  --state ./usage-history.sqlite \
  --partition collector-a ./ledger-2026-11.jsonl \
  --partition collector-a ./ledger-2026-12.jsonl
```

The first invocation freezes the supplied partition set and the offsets of the
last complete lines. It stores each prefix's SHA-256 and verifies the prefixes
when resumed. Keep the original files append-only and in place. A trailing
partial line is eligible at the next watermark once it has a newline. Use
`--catch-up` with the same arguments after the current snapshot is delivered
to freeze a new watermark for the same partitions. New partition filenames
can go through live ingest or a separate history run.

Exit code `75` means capture or delivery is still pending. Exit code `0` means
the frozen prefix has been captured and the outbox is empty. Exit code `2`
means at least one batch was dead-lettered during this invocation and can
also accompany pending work. The command prints the current progress and
delivery counts. The report keeps the accumulated dead-letter count and
details. Repeat without `--catch-up` while the snapshot is pending.

`--max-batches` accepts a positive integer. Each queued batch delivered or
dead-lettered at startup consumes one slot. The remaining slots limit new
capture batches, including batches containing only rejected rows, and those
newly queued batches can be delivered in the same invocation. A deferred
outbox head stops delivery and blocks further capture until it can be retried.
Capture commits its offset, queued deliveries, rejections and warnings
together. A matching receipt clears an acknowledged payload.

```sh
python3 collector/ai-usage-backfill --state ./usage-history.sqlite --report
```

Live capture and history replay use the same JSON decoder and observation
conversion. Rows with unusable timestamps, non-string labels, or supplied
token counts outside the nonnegative signed 64-bit integer range (including
floats and `NaN`) still replay. The typed payload omits those values. A
non-object terminal marker keeps the Stage 2 interpretation of a usage row.
The import report records these anomalies as `row_warning` entries. Legacy JSON
accounting can interpret malformed values differently from the typed projection.

The JSONL report includes current and previous watermarks, captured offsets,
checksums, pending batches, warnings and rejected byte ranges with reason codes.
Find a row by its partition and offset. The report stores no source filenames
or row contents.

## Refresh PostgreSQL usage aggregates

Apply migration 0012 and run the projector explicitly from a source checkout
with the application dependencies, Bun and Python 3.11+. Use the app-role
database URL in `ZECORI_USAGE_PROJECTION_DATABASE_URL` and supply the usage
report's pricing YAML and IANA timezone.

```sh
bun ops/refresh-usage-projection.ts 11111111-1111-4111-8111-111111111111 \
  ./pricing.yml Etc/UTC
```

Replay Stage 2 partitions with the updated importer before the first refresh.
The projector aborts without publishing if a nonterminal observation is missing
reconciliation evidence. The shared attempt reconciler operates on a single
PostgreSQL observation snapshot. Publishing attempts, affected buckets and the
price version is one tenant-scoped transaction. Refresh again to include rows
that committed during the snapshot or to apply changed prices. The refresh
resolves the full tenant snapshot and writes only changed attempts and buckets.

`usage_aggregates` stores UTC hours and local calendar days, grouped by client
key, provider, account, model, source and reconciliation status. Unresolved rows
have their own groups and are excluded from confirmed totals. Null client or
account dimensions represent missing attribution. Attempts without a resolved
timestamp remain available in `usage_attempts`. `readUsageCalendarPeriod`
combines local day buckets with those untimed attempts for `day` and `month`
totals as of the supplied local report date (`YYYY-MM-DD`). Each group reports
its `untimed_requests`. The untimed contribution follows the report date across
day and month boundaries, matching the legacy JSON rollup for absent timestamps.
If a non-null timestamp cannot be parsed, PostgreSQL also treats it as untimed.
For an unparseable timestamp string the legacy JSON rollup uses its first ten
characters as the day and omits rows outside its selected period.

The collector interprets parseable timestamps without an offset as UTC before
placing them in PostgreSQL buckets using the projection timezone. Legacy JSON
calendar totals use the literal date prefix (`ts[:10]`) for these naive
timestamps, so their day or month can differ near local midnight.

The projector uses attribution from the typed ledger and exact-join ingress.
It has no dependency on the report host's optional routing SQLite database.

`priced_api_micros` sums verified API-equivalent costs in millionths of a US
dollar. An absent verified cost stays null. A complete zero-token observation
has a known cost of zero. Use `api_unknown` to detect partial price coverage.
`estimated_api_micros` holds lineage estimates separately. These columns are
independent of actual charges and subscription allocation.

`readUsageLast24Hours` combines complete hour buckets with timestamped
attempts in the two partial hours. Its interval includes the lower boundary and
excludes the supplied end. It uses the last committed PostgreSQL projection.

## Shadow parity verification (opt-in)

During the 72-hour shadow gate, compare PostgreSQL rollups with the legacy JSON
or SQLite rollup on the same watermark. Load the projection database URL in
`ZECORI_USAGE_PROJECTION_DATABASE_URL`, point `AI_USAGE_LEDGER_DIR` at the
same append-only JSONL directory the collector uses, and run:

```sh
bun ops/usage-shadow-verify.ts 11111111-1111-4111-8111-111111111111 \
  ./pricing.yml Etc/UTC 2026-11-01T10:00:00Z ./shadow-rollup.sqlite
```

Use the same pricing YAML and timezone as the projection refresh. The verifier
checks both against the stored projection state. The supplied instant is the
exclusive end of all three windows and determines the local day and month.
Untimed attempts are compared in the calendar windows. Both inputs need to
have processed the same source prefix, including late arrivals. The optional
SQLite path stores a separate, incremental shadow rollup. Omitting it reads
the legacy JSONL directly.

The JSON report compares window totals and client, model and account metrics.
Client and account keys appear as digests. A zero-diff result exits `0`.
A mismatch exits `1` with field-level differences. Invalid inputs or a failed
read also exit `1` and print an error to stderr. The normal dashboard snapshot
reader can operate while collectors continue Postgres ingest and outbox
delivery.

`tests/usage-projection-benchmark.test.ts` reports refresh `p50` and `p95` over
21 incremental refreshes of a synthetic 3,600-observation ledger. Set
`USAGE_REFRESH_P95_TARGET_MS=2000` on a dedicated benchmark run to enforce the
latency target. The standard CI run checks projection totals and logs latency.

## Proxy queue recovery boundary

The compatibility collector can always replay a complete line from its
append-only source until it commits that line into the local outbox. The
CLIProxyAPI queue pop is destructive before the existing tap can write JSONL.
Keep the existing tap as the only consumer of the destructive endpoint during
compatibility testing. The compatibility collector cannot recover events that
never reached JSONL.

The live design requires the producer to durably append typed, scrubbed events
to replayable partitions before making them available to the collector. A
producer that serves events over a queue must retain unacknowledged events and
resend the same source occurrence IDs after a crash. Acknowledgment may move
forward only through the last offset durably captured in the local outbox.
Before live cutover, verify replay after a crash between delivery and the first
durable collector write, and after capture but before acknowledgment.

## Operator checklist for reader cutover

- [ ] Record the deployed image revision and digest, applied schema migrations,
  tested collector revision, and tenant, pricing and timezone for the shadow run.
  Deploy the compatible server first. Keep the legacy JSON/SQLite reader active.
- [ ] Finish the historical backfill and catch up all live and late-writing
  partitions. Record original filenames, stable namespaces and complete-line
  offsets. Confirm both outboxes are drained, with every dead letter, rejection
  and warning accounted for before accepting parity.
- [ ] Collect at least 72 hours of successful shadow comparisons, from baseline
  through the final checkpoint. At each checkpoint compare the same source
  prefix and exclusive end time. Record the exit status, differences,
  delivery lag, dashboard freshness and refresh latency. Require coverage of
  the rolling 24-hour window and local day and month totals, including client,
  model and account breakdowns, token splits, unresolved attempts and
  API-equivalent costs. Resolve any unexplained differences or missing coverage
  before requesting sign-off. Check refresh p95 on a representative workload
  against the approximately two-second target.
- [ ] Attach fixture or staging evidence for tenant isolation, duplicate
  delivery, retry after a lost receipt, and recovery after process interruption.
  Verify replay at the producer boundary described above before cutover.
- [ ] Record a recoverable database backup, the exact prior reader release or
  configuration, the rollback procedure and the retention window. Obtain
  separate approval for the dashboard reader change.
- [ ] After switching the reader, compare the actual dashboard and affected
  usage views against the final shadow checkpoint. Check freshness again after
  new and late events arrive. Keep the legacy writers, rollup and usable prior
  reader throughout the rollback window. On missing data, a freshness failure
  or a material discrepancy, restore the prior reader, verify it in the
  dashboard and retain the PostgreSQL ledger and outboxes for reconciliation.
