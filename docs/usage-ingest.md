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
byte zero on first use. Supply current partitions deliberately during Stage 2.
Historical import, reconciliation and aggregate refresh come in Stage 3. A run
with no filenames drains already-captured batches.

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

The server commits the whole batch in the authenticated tenant's RLS context.
Repeated delivery keys keep the first observation. An HTTP 200 response with
`committed: true` and the matching `batchSha256` confirms the exact request
payload, even if every observation was already committed on a prior attempt.
The outbox removes a batch only after checking this receipt.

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
