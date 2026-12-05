# Rollup golden fixture

All observations here are synthetic, including the example account and request identifiers.
`expected.json` is the complete rollup produced by the pre-streaming report at commit
`26ccb84`, frozen at `2026-11-01T10:00:00+00:00`, with `Asia/Jerusalem` as report timezone.
Prices and project rules are defined in `tests/test_rollup_memory.py`; routing is unconfigured.

The fixture covers the month/day boundary, the rolling window, retained trend, proxy/native
reconciliation, repeated request IDs, native snapshot ties, Codex observations, incomplete
native attribution, malformed lines, unknown and estimated prices, credential labels,
failed zero-token requests, and future rows. Do not regenerate the golden from the candidate
implementation merely to make a failing comparison pass.

Deliberate rule changes since the freeze (each changes only the fields named):

- #169/#170 review: the native/proxy join is strictly one-to-one. `proxy-one` is exactly
  joined with the native row carrying `upstream-one`, so it no longer also absorbs the
  `overlap` native row by fingerprint. That row has no account and becomes unreconciled in
  `last_24h` (`unreconciled_native_observations` 1 → 2, `unreconciled_native_token_observations`
  11 → 66). It falls outside `today` and `month` (23:59 on 31.10 in the report timezone).
