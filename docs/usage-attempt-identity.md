# Usage attempt identity (#169)

`ai-usage-report` reads an append-only ledger in which one physical upstream call
can appear several times:

- the tap drains the same queue record again (re-import), possibly under another
  keymap, so `client` and `account` labels differ between copies;
- a record written by the legacy tap and a later v2 copy of the same record
  (`ledger_schema_version: 2`, with `correlation_id` and `attempt_number`);
- an incomplete proxy copy (token buckets withheld) next to a complete one;
- a native client-log row (`via: direct`) for a call the proxy also saw;
- several native snapshots of one streamed message, written at different `ts`.

The report must count each physical call once and keep its most complete
observation, whatever order the copies were appended in. This document defines
how. The ledger itself is never modified; all of this happens in the read
projection (`rows_for`).

## 1. Identity keys

Every key is built from fields that all copies of one queue record carry with
the same value. Labels that the operator can change (`client`, `account`) and
fields a later tap version may fill differently (`provider`, `session_id`) are
never part of a proxy identity.

| Key | Built from | Meaning |
|---|---|---|
| `C` correlation attempt | `correlation_id` + `attempt_number` (integer ≥ 1) | one gateway attempt; v2 only |
| `A` attempt id | `attempt_id` | managed routing attempt id, one per attempt |
| `U` upstream id | `upstream_request_id` | the provider's id of one upstream call; shared with native logs |
| `R` request + time | `request_id` + `ts` parsed to a UTC instant | the downstream request id plus the attempt record's timestamp |
| `N` native message | `session` + `native_message_id` | one provider message in a client log |

`request_id` alone is never an attempt identity: a retried request keeps its
downstream `request_id` across attempts. It only identifies an attempt together
with the attempt record's own timestamp (`R`). `R` can collide when two retries
of one request are stamped in the same instant; section 2 handles that case.

## 2. Proxy attempts

A proxy row is an **anchor** when it carries a `C` key. Anchors are the
authority: two anchors are the same attempt only when their `C` keys are equal.
`A`, `U` and `R` never merge two anchors, and never split one.

A proxy row without a `C` key (written by the legacy tap, or a v2 row without
attempt telemetry) is resolved against the anchors:

1. For each of its keys `A`, `U`, `R` that some anchor also carries, take the set
   of `C` keys of those anchors.
2. Intersect these sets over all of the row's matching keys.
3. Exactly one `C` left: the row is a copy of that attempt and takes its
   identity.
4. No matching key at all: the row has no v2 counterpart. Its identity is its
   own first available key in the order `A`, `U`, `R`. All copies of one legacy
   record carry the same three fields (every tap version wrote them from the
   same queue record), so they get the same key.
5. Several `C` left, or an empty intersection: the row could be a copy of more
   than one attempt (for example two retries stamped in the same instant). It
   keeps its own legacy key as in step 4, so its own re-imports still collapse,
   and is marked `accounting_status: unreconciled_legacy`. The report then
   treats it like an unreconciled native row: the period's request count and
   totals become unknown instead of guessed. Such a row takes part in no
   native join (section 5).

This replaces the earlier "link the legacy row to the lowest attempt number",
which attached a legacy copy of attempt 2 to attempt 1.

A row that has none of the keys is identified by its content: the SHA-256 of its
canonical JSON (section 4, step 5). Byte-identical copies of such a row (an exact
re-import) count once; rows that differ in any field still count separately. A
`request_id` without a parsable `ts` is no key (section 1), so such a row falls in
this case.

## 3. Native observations

A native row's identity is `N` when it has a message id, otherwise `U`, otherwise
its content digest (section 2). After the winner of each identity is chosen
(section 4), native identities that share one `U` are the same call recorded on
several lines, and only the best-ranked winner is kept.

## 4. Most complete observation wins

Within one identity the winner is the row with the highest rank, compared in
this order:

1. token completeness: `2` when token usage is known (`token_usage_known`) and
   all four buckets (`in_uncached`, `cache_read`, `cache_write`, `out_total`) are
   non-negative integers; `1` when usage is known under the legacy reading but a
   bucket is absent; `0` when token usage is unknown;
2. envelope: a v2 row beats a legacy row (it carries more metadata);
3. later `ts` instant (the final snapshot of a streamed native message);
4. larger known token total;
5. a SHA-256 of the row's canonical JSON (sorted keys).

The last step only decides between rows whose content differs in some other
field; two rows with the same hash are byte-for-byte the same observation, so
either can be used. Import position never takes part in the rank. The same set
of rows therefore produces the same winners in any order, with any number of
re-imports.

**The winner supplies the tokens; the identity keeps every copy's keys and time.**

- Join keys are the union over all copies of the identity. The winner's buckets
  are used as they are, but the identity carries every `U` that any copy carries.
  A final native snapshot without `upstream_request_id` still joins the proxy
  through the `U` of an earlier snapshot, and a complete proxy copy without `U`
  joins through the `U` of an incomplete copy of the same attempt.
- A winner without a parsable `ts` takes the `ts` of the best-ranked copy that
  has one, so it lands in the same day, month and rolling 24 h as that copy. The
  emitted row carries that `ts`.
- Day, month and rolling-window filters apply to the emitted rows, after
  identities are resolved and times carried. `ai-usage-report --day D` resolves
  over the same partitions the rollup reads for `D`'s whole month (the month plus
  the two-day halo on both sides), so copies of one attempt written days apart are
  still resolved together, and then keeps the rows whose carried
  `ts` falls on `D`, exactly as the rollup assigns days. A day filter applied
  while reading would hide copies from resolution: an incomplete dated copy
  would win on its own day while the complete undated copy of the same attempt
  counted on another, so one call would appear on two days. The sum over the
  days of a month equals the month.

### Read range assumption

Resolution only sees copies inside the partitions a projection reads. The rollup
reads from the start of its trend window to today; `--day D` reads `D`'s month
plus the two-day halo. The live tap writes every copy of an attempt within
seconds to minutes. Copies of one attempt that are more than a month apart are
outside this design: they can resolve differently in `--day` and in the rollup,
because the two read different ranges. This is accepted (manager decision
2026-12-05) instead of reading the whole ledger for every projection. If imports
ever produce such copies, the fix is a shared read range or a persistent
identity index, not another window.

### Incremental dashboard rollup

When the cache runner sets `AI_USAGE_ROLLUP_CACHE`, `ai-usage-report --rollup`
uses the private, rebuildable SQLite file at that path with the suffix
`.v1.state.sqlite`. A plain `--rollup` uses the full projection.
`--rollup --rollup-state FILE` can seed an isolated state file.

Each transaction advances the byte offsets of complete observations and refreshes
the aggregates affected by that append. A valid final line without a newline is
counted, as in a full report, but subsequent appends to that line force a replay.
The index follows every exact key on
each copy and potential fingerprint joins within the matching time window.
When a row lacks a time, the index also considers the fingerprint links it
could acquire through a dated copy. This lets a late observation displace a
previous winner or change its bucket without a global replay. Final counts
use calendar-day and hour aggregates. The partial hour at the rolling boundary
is evaluated at observation timestamps.

State is rebuilt when a selected partition is replaced, truncated, or ages out,
or when the report code, pricing, project rules, timezone, or keymap changes.
Unusually large reconciliation components fall back to streaming all indexed
observations. The original ledger stays append-only and is sufficient to
reconstruct the state. The SQLite file contains private ledger data and needs
the same access protection as the source.

## 5. Native ↔ proxy join on winners

The join runs only after both sides have been reduced to winners.

**Exact join.** A native identity and a proxy identity that share a `U` (over
the union of their copies' keys, section 4) are one call. The join is strictly
one-to-one: each native takes its best-ranked candidate proxy, and the pair joins
only when that proxy's best-ranked candidate native is the same row. The proxy
row is kept unless the native row has strictly higher token completeness. When
the native row wins, it takes the proxy row's `account` and `provider` if it has
none of its own, so it can still be attributed. A pair is one call, so its time
is carried the same way: a winner without a time (after section 4) takes the
loser's, otherwise it keeps its own. The loser is dropped.

**Fingerprint join.** A non-Codex native winner that took part in no exact join
is matched to a proxy winner with known token usage, the same base model and the
same four buckets, within 10 minutes. An absent bucket is unknown, never 0: it
matches only another absent bucket, so a legacy proxy row without `cache_write`
never matches a native row with an explicit `cache_write: 0`. One proxy winner
explains at most one native row, and a proxy that took part in an exact join
(kept or dropped) is no candidate. A native and a proxy that both carry `U` keys
never fingerprint-join: when they share one the exact join decided, and when they
do not they are different upstream calls. Natives are matched in `(ts, hash)`
order and each takes the nearest unconsumed proxy candidate (ties go to the
earlier, then the smaller hash), so the result does not depend on import order.
Re-imports add no extra candidates because only winners are candidates.

A surviving non-Codex native row with no account after the join is
`unreconciled_native`, as before.

`ai-usage-collect-direct` skips writing a native row whose request id the proxy
already accounted for. It counts only proxy rows with complete token evidence
(token completeness 2: every bucket a non-negative integer, and for a v2 row a
supported schema and complete quality), because a skipped native row can never
be recovered by the report. A legacy proxy row with an absent bucket does not
account for its call.

**Reporting unreconciled rows.** Unreconciled native rows and unreconciled legacy
proxy rows are withheld from the totals and reported separately:
`unreconciled_native_observations` and `unreconciled_native_token_observations`
count native rows only; `unreconciled_legacy_observations` and
`unreconciled_legacy_token_observations` are present when legacy rows are. The
dashboard and the CSV export name and count the two kinds separately.

## 6. Bounded memory

The resolution state lives in a SQLite database inside a
`tempfile.TemporaryDirectory()` (so it follows `$TMPDIR`), created per
`rows_for` call and deleted when the generator finishes or is closed. The report
keeps no per-row Python structure:

1. Pass 1 streams the ledger snapshot and inserts one compact record per row
   (keys, rank, fingerprint, account) in batches of 1 000.
2. Sections 2–5 run as SQL over indexed tables (window functions for winners);
   the per-row loops (legacy resolution and fingerprint matching) read bounded
   pages. Every per-row lookup goes through an index or a primary key (the
   identity's winner, its `U` keys, the exact-join pairs), so resolution stays
   close to linear: carrying the account over 10 000 exact pairs went from 3.1 s
   (correlated scans of an unindexed pair table) to 0.3–0.7 s on a loaded
   development host.
3. Pass 2 streams the same snapshot again and walks the kept row numbers in
   lockstep, so rows are emitted in ledger order.

The queries need SQLite 3.25 or later (window functions, row values); Python
3.13 and Debian 12 ship newer versions. SQLite runs with `journal_mode=OFF`,
`synchronous=OFF`, `temp_store=FILE` and a page cache of 4 MiB
(`cache_size=-4096`); sorts beyond that spill to the temp directory.

**Budget.** Peak process RSS at 50 000 rows (a busy month) may exceed the same
run at 5 000 rows by at most 12 MiB. RSS covers Python objects and SQLite's
cache alike. Disk use is proportional to the row count and is released when the
report finishes.

Measured on synthetic data (`synthetic_ledger` in `tests/test_rollup_memory.py`:
retries, legacy copies, a re-import, exact-join natives with snapshots and
fingerprint natives):

| Implementation | Peak RSS, 5 000 → 50 000 rows | Python heap peak at 50 000 (tracemalloc) |
|---|---|---|
| `main` before this patch | 19.3 → 38.0 MiB (+18.7) | 21.1 MiB |
| abandoned #167 iteration (`ce70042`) | 20.2 → 55.1 MiB (+34.9) | 36.5 MiB |
| this design | 20.6 → 25.8 MiB (+5.2) | 2.1 MiB |

The on-disk index for 50 000 rows (a 17.9 MiB ledger) is 21 MiB.
`test_identity_index_memory_is_bounded_at_50k_rows` enforces the RSS budget; the
heap column comes from the same script with `trace` (tracemalloc slows the run
several times, so CI does not use it).

The price is time: building the index costs a canonical-JSON digest and one
insert per row. At 50 000 rows a full `rows_for` took 2.4–4 s against 2.7 s for
`main` on the same (loaded) development host.

## 7. Unchanged rules

- Terminal rows stay outside usage and joins.
- Incomplete token evidence stays unknown: it is never priced, an unknown
  bucket never matches 0 in a fingerprint, and a winner's buckets are never
  merged with another copy's (only its keys and, when it has none, its time).
- Payments, accrued costs and API-equivalent figures stay separate.
- Routing attribution (`ROUTING_DB`) enriches the emitted rows only and does not
  change identity.
- Rows are reconciled within the selected period, as before.

## 8. Tests

- `tests/test_usage_attempt_identity.py`: property tests over every permutation
  of each review scenario, each also with an in-place duplicate of every row and
  with a full re-import appended; counts, tokens and accounts must match the
  expected values in every variant.
  The suite covers the review scenarios of #170: key union over copies, the
  one-to-one join, incomplete proxy rows, unknown buckets, undated winners,
  byte-identical keyless rows and separate legacy counts.
- `AttemptIdentityPerformance` in the same file: `resolve()` over 10 000 exact
  pairs may take at most 25 times as long as over 1 000 (linear work grows 10x;
  the quadratic carry grew about 50x).
- `tests/test_rollup_memory.py`: the existing golden and streaming tests, and the
  50 000-row memory budget. The golden changed once on purpose for the one-to-one
  join (`tests/fixtures/rollup/README.md`).
