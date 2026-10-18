# Claude seat alerts and spawn runway gate

The seat alert projects 5h and weekly consumption from the existing collector
snapshot. The spawn hook shares its calculation and reads the alert's saved burn
history. Both use Python 3.10+ and the standard library; the host must provide the
`Asia/Jerusalem` timezone database. They do not collect quota, call inference,
select models, or modify existing sessions.

Source implementation is tracked by issue #126 (P1). Installation, monitor creation,
settings changes and any restart require a separately approved operational package.
Keep the three files in `ops/` together when preparing an installation: both
entrypoints import `seat_budget.py` from their own directory.

## Explicit configuration

There are no default snapshot, state, credential, or endpoint paths. Both commands
accept `--config FILE`, or `SEAT_BUDGET_CONFIG`. Example operator configuration
(all values below are placeholders):

```json
{
  "snapshot": "data/snapshot.json",
  "state": "state/seat-history.json",
  "push_base": "https://monitor.example.invalid/api/push",
  "push_token_5h": "secrets/push-token-5h",
  "push_token_weekly": "secrets/push-token-weekly"
}
```

Only `snapshot` and `state` are required. Relative paths resolve beside the config
file; `~` expands explicitly supplied paths. `refresh_dead_dir` is an optional
path to the existing auth-health JSON marker directory. Its marker names use the
baseline `claude-<account>.json` or `claude-<hash>-<account>.json` convention inside
the JSON `name` field. A missing/unreadable configured directory is unknown evidence.
Keep real configuration, account labels, tokens and history out of source control.

```sh
uv run --no-project python ops/check-claude-fastburn --config operator.json --dry-run
uv run --no-project python ops/check-claude-fastburn --config operator.json --dry-run --json
```

`--dry-run` neither writes state nor pushes. A normal run atomically replaces only
the configured state file and pushes separate `5h` and `weekly` monitors. Missing
push configuration skips that monitor with a diagnostic; a configured but missing
or invalid token is an error. A weekly monitor needs its own token. Each push has a
five-second timeout. Exit status is 0 after assessment, or 2 for configuration,
state-write or push failures. An assessment of stale/unavailable quota is `down`
(`BLIND`), not a process failure. `--json` emits `scopes`, `accounts`, and `pool`.
Runtime output includes configured account labels; it is operational evidence.

The snapshot uses `generated`, `proxy_auths` (Claude `email`, `status`,
`unavailable`, optional `disabled`) and `claude_usage[account]` (`ok`, `fetched_at`,
`data`). Buckets are `five_hour`, `seven_day` (`utilization` in percent,
`resets_at`), and `limits[]` with `kind=weekly_scoped`, `percent`, `resets_at`, and
`scope.model.display_name`. Auth inventory chooses canonical usage keys so aliases
do not create duplicate seats. Missing/NaN/out-of-range usage is unknown, never
zero consumption. Timestamps require timezone offsets. Snapshot and per-account
observations must be at most 15 minutes old; future timestamps are invalid.

## Projections and alert state

Weekly messages show 3h, 6h and 24h ETA together in `Asia/Jerusalem` (IST/IDT,
including daylight saving). Positive quota increments form cumulative consumption;
least-squares slopes over the trailing windows estimate burn. A reset keeps the
old segment for demand history and counts observed consumption after reset; it
never subtracts the reset drop. Unobserved consumption just before a reset cannot
be recovered. Large same-window drops restart history. Rates need at least three
points, spans of 45 minutes / 90 minutes / 6 hours respectively, a fresh final
point, and no inter-sample gap above 20 minutes. During warm-up these are averages
over the available span, not complete 3h/6h/24h windows. Missing rates print unknown.

Weekly fast burn fires when any valid ETA predicts exhaustion at least 24 hours
before reset, or usage increased by at least 25 percentage points over the last
six hours. An account alert is WARN when another credential serves, otherwise
CRIT. Weekly latches clear at exhaustion or after six quiet alert runs. The pool
runway alert is a separate current calculation and can remain CRIT after an
individual exhausted bucket unlatches.

The existing 5h policy is preserved: fit the last 30 minutes (at least three points,
15-minute span), require at least 40% used, and predict at least ten minutes of
lockout with another serving account, or two minutes when alone. A fired 5h alert
holds until that bucket resets, including quiet periods and exhaustion. Exhaustion
without an earlier alert pages only when there is no other serving credential.
Missing 5h observations produce a blind 5h result.

Pool runway sums weekly remaining capacity and burn across canonical Claude seats,
including recent demand on an exhausted seat. It compares 3h/24h runway with the
earliest future weekly reset that replenishes a seat. A temporarily exhausted 5h
bucket does not erase its weekly capacity. The weekly brake is exactly:

```text
sum(weekly remaining fractions) < max(sum(6h burn), sum(24h burn)) * hours to next weekly reset
```

Equality allows. Both 6h and 24h burn estimates must be valid for every account.
An inactive auth or refresh-dead marker makes runway unknown: a weekly reset does
not prove that authentication will recover. An empty account by itself is normal.

Effective Fable is reported per account as the minimum of its scoped Fable
remaining percentage points and approximately twice its weekly pool remaining.
The factor two is an estimate, not an additional budget. A zero weekly pool gives
zero effective Fable even if the scoped meter has room.

SURPLUS is per account and weekly window. The 24h slope projects remaining quota
at reset: enter at **at least 15pp**, remain active at **at least 10pp**, exit below
10pp. Each active notice includes projected leftover and reset time. A changed
reset starts fresh hysteresis. SURPLUS is informational and does not mark the
monitor down; delivery of informational notices depends on the monitor's configured
notifications. Unknown burn produces no new SURPLUS decision.

State retains 26 hours of series and reset-separated archives, 5h/weekly latches,
per-account surplus state and `updated_at`. Baseline `series`/`latch` state is
accepted; `updated_at` appears after the first successful alert run. Run one alert
writer at a time. State replaces a projection cache, never an append-only ledger.

## PreToolUse hook

The hook only gates exact `Agent` and `Task` tool names. Example settings fragment
for a **new** session, using an operator-selected installation path:

```json
{
  "hooks": {
    "PreToolUse": [{
      "matcher": "Agent|Task",
      "hooks": [{
        "type": "command",
        "command": "/path/to/claude-runway-hook --config /path/to/operator.json",
        "timeout": 2
      }]
    }]
  }
}
```

It reads the Claude hook JSON request on stdin. A proven brake emits
`hookSpecificOutput` with `hookEventName=PreToolUse`, `permissionDecision=deny`,
and a reason beginning “runway CRIT: queue this work or delegate to Codex”.
It exits 0 even on denial, as required by the structured hook protocol. All other
tools pass. No output on stdout means allow; a short stderr diagnostic identifies
fail-open. It never attempts a Codex fallback itself.

The hook requires a fresh snapshot **and** fresh history `updated_at` and final
samples, valid matching weekly resets, and sufficient 6h/24h history. Missing,
stale (>15 minutes), malformed, incomplete or unavailable evidence fails open.
After a reset it fails open until the alert has ingested the new window. A new
state normally needs six hours of contiguous history before the gate is available.
An explicit process environment override bypasses the hook:

```sh
SEAT_RUNWAY_OVERRIDE=1
```

`true` and `yes` also work, case-insensitively. The override must be present in the
hook process environment; setting it in an unrelated tool shell cannot change its
parent session. The hook arms a one-second internal deadline before shared-module imports,
covering imports, stdin, reads and calculation. Inputs must be regular files no larger than 8 MiB (config and
stdin: 64 KiB). It has no network operations and writes no files. A two-second
host hook timeout leaves time for interpreter startup and deadline handling.
The deadline uses POSIX interval timers; unsupported platforms fail open.

## Offline verification and rollout boundary

```sh
uv run --no-project python -m unittest discover -s tests -p test_seat_budget.py -v
```

Synthetic tests exercise burst ETA before known exhaustion, timezone/DST, the
pool brake, exhausted-seat demand, Fable min, 41pp surplus, both hysteresis
thresholds, 5h latches and solo/pooled thresholds, weekly quiet/exhaustion clearing,
rollovers, stale/missing/malformed/NaN inputs, dry-run, hook override and a blocked
stdin deadline. CLI functional tests allow startup slack under host contention; dedicated deadline
tests separately verify blocked stdin and slow module import. Production collectors
are never test fixtures.

An operational package must specify target files and new-session settings,
separate weekly monitor/token creation, retained history, backups and rollback.
Verify alert dry-run, history warm-up and hook allow/deny with isolated synthetic
inputs before enabling the new-session hook. Restoring prior scripts/settings and
monitor configuration must preserve existing sessions and append-only usage records.
This source change neither installs that package nor proves monitor delivery.
