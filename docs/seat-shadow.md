# Offline seat allocation shadow evaluator

`ops/seat_shadow.py` reads explicitly supplied local quota CSV and optional proxy
log exports. It prints JSON to stdout and performs no network calls, collection,
routing changes, installation, scheduling, inference, or input-file writes.
It implements the D3/K3 evaluation for issue #126 (P1).

```sh
uv run --no-project ops/seat_shadow.py --quota-csv quota.csv > shadow.json
uv run --no-project ops/seat_shadow.py --quota-csv quota.csv \
  --main-log main.log --auth-map auth-map.json --log-timezone UTC \
  --steerable-fraction 0.7 > shadow.json
uv run --no-project -m unittest discover -s tests -p test_seat_shadow.py
```

Keep exports, identity maps, and generated reports in private storage. Labels are
arbitrary; the evaluator has no account inventory, endpoint, or operational path
defaults. Public fixtures must be synthetic. Python's standard library is sufficient;
no dependency installation or package update is needed.

## Quota input

Export **one comparable weekly quota pool**, with the same 0–100 percentage scale
and a stable seven-day reset period per account. Do not combine providers or
different quota meters. The normalized CSV columns are:

```csv
account_key,observed_at,used_pp,reset_at,source,ok,weekly_rejected
seat-a,2030-01-01T00:00:00Z,12,2030-01-08T00:00:00Z,direct,true,false
seat-b,2030-01-01T00:00:00Z,25,2030-01-06T00:00:00Z,direct,true,
```

`source`, `ok`, and `weekly_rejected` are optional. Missing source means `direct`;
missing `ok` means successful. Supported sources are `direct`, `retained`, and
`proxy_headers`; other sources and explicitly unsuccessful rows are excluded.
Missing usage/reset values are skipped; malformed percentages and naive quota
timestamps fail with a row number. Offsets are converted to UTC. Inputs are sorted.

The historical `quota_observations` export projection is also accepted:
`account_key, observed_at, source, ok, wa, wa_reset, sd, sd_reset`, plus any extra
columns. `wa`/`wa_reset` supply the weekly all-model meter for direct/retained rows;
`sd`/`sd_reset` supply it for proxy headers. Other meters are not simulated.

`--reset-round-minutes 60` explicitly rounds reset timestamps to the nearest hour
when an export contains subsecond/minute reset jitter. The default preserves reset
timestamps. The resulting per-account schedule must advance by whole seven-day
periods; early-reset products require a different model. `--min-window-samples`
can exclude poorly sampled windows from summaries; its default is 1.

`weekly_rejected` is optional **explicit all-model weekly rejection evidence**.
Use true/false, t/f, or 1/0; blank means unknown. Do not derive this field from a
generic HTTP 429, an overage rejection, a model-specific rejection, or a meter at
100%. Those do not prove rejection by this particular weekly pool. The historical
projection without this field cannot establish the rejection trigger.

## Replay outputs and interpretation

The evaluator merges samples into five-minute buckets, preferring direct over
retained over proxy headers. At equal source priority it takes the earliest sample.
Demand is the positive running-maximum usage increase within each window. The
initial used amount is fixed; it is not replayed as new demand. New windows start
from zero; the first post-reset reading contributes demand. Increases across gaps
are spread uniformly over intervening buckets, including reset boundaries. This
is an offline reconstruction assumption, not evidence of when work actually ran.
Missing demand during capped or unobserved periods cannot be recovered.

Each closed account-window includes observed unused quota, simulated unused quota,
and `delta_unused_pp = observed_unused_pp - simulated_unused_pp`. Positive delta
means less unused allowance. Open windows have no waste/delta and retain only
current usage. The report includes simulated final account usage and total
observed demand, served demand, and unserved demand.

- **`edf` (b):** spend the account with the soonest reset first, up to the soft
  `--edf-threshold` (97% used by default), then other accounts to that threshold,
  then any remaining weekly headroom. Exhaustion before reset can be intentional.
- **`pacing` (c):** distribute each demand increment in proportion to remaining
  headroom divided by hours to reset, then spill excess to available headroom.
- **`edf_bound`:** spend soonest-reset-first to 100%. This is the ideal fungible
  weekly allocation bound for the reconstructed demand and starting state.
- **Optional affinity scenarios:** `--steerable-fraction` adds EDF and pacing
  sensitivity runs. Only that assumed fraction of each demand increment can move;
  the rest remains on its observed account. Established bindings never spill.
  Work that cannot fit is reported as unserved. A fraction of 0 preserves observed
  allocation; 1 gives the ideal policy. The fraction is a scenario input, **never
  inferred from the number of cold picks**.

All policies assume equal quota cost across accounts. They do not model five-hour
caps, model-specific limits, cache re-priming, binding lifetime, changing workload,
or paid fallback. Thus the bound and sensitivity outputs are not causal routing
savings or proof that a live selector can deliver the same allocation. There is
no silent model substitution. A subset of windows need not improve under EDF:
its starting allocation depends on earlier windows, and the horizon can end with
different remaining headroom. Compare the whole replay and its end state.

`summary.all_closed` includes left-censored initial windows. The separate
`summary.complete_boundaries` excludes windows whose first reading is later than
15 minutes after window start or whose last reading is more than 15 minutes before
reset. `--freshness-minutes` changes that tolerance and cold-pick/rejection
freshness. Each window also reports its largest internal sampling gap: complete
boundaries do **not** imply complete internal coverage. Excluded/partial windows
still influence the simulated state. A larger minimum sample count is not a cure
for censoring. Never extend the horizon to a future reset to manufacture closed
windows or assume the last observed burn continued beyond the export.

## Cold-pick diagnostics

The log parser recognizes `session-affinity: cache miss, new binding` and
`session-affinity: LCP cache miss, new binding`, with bracketed timestamps and
`auth=... model=...` fields. It ignores warm cache hits, LCP hits, and inherited
bindings. Supply the log's timezone explicitly and an exact JSON auth-token map:

```json
{"auth-token-a": "seat-a", "auth-token-b": "seat-b"}
```

Unmapped log auths are counted and excluded. Each mapped cold decision uses only
quota observations available at that timestamp; all accounts must have a fresh
sample with an unexpired reset. Stale or missing state yields
`insufficient_fresh_data`. Fresh explicitly rejected/full accounts are excluded.
EDF returns the earliest-reset candidate set with the soft-threshold preference;
pacing returns the highest headroom/hour candidate set, keeping ties. Pacing's
cold-pick ranking is a diagnostic analogue of fractional allocation, not an
assertion that one indivisible session can follow those weights.

Each evaluated decision prints **“would have narrowed to X”**, the candidate
labels and whether the actual account lies outside them. Empty choices do not
recommend a paid fallback. `changed_pick_counts` counts decisions only;
`quota_delta_pp` remains null. The log does not attribute later quota deltas to
those sessions, and truncated session strings cannot reliably join session trees.
Probe traffic cannot be identified from these binding lines alone. Counts are
diagnostics, not workload KPIs; use externally filtered exports for probe-free
analysis and preserve their provenance privately.

## Fork investigation trigger

The report checks a net improvement of **at least 10pp across two adjacent closed
account-windows**, separately for EDF and pacing. Negative deltas count against
the total. Censored/excluded windows break pairs. Any simulation with unserved
work has its trigger signals suppressed: dropping work cannot justify a claimed
gain. The report exposes each qualifying pair rather than averaging the horizon.
These are `model_two_window_signals`, with `model_trigger_met`; they justify
investigation, not a proven causal benefit from cold-pick routing.

Independently, `observed_rejection_trigger_met` requires at least **one continuous
hour** of explicit weekly rejection on an account while a different account's
closed window ends with **at least 20pp unused**. Only intervals between two
consecutive true samples, no more than the freshness tolerance apart and before
the rejected account's reset, count. Separate short episodes do not add up to an
hour. The peer window must cover the interval and have a fresh final sample.
Unknown rejection coverage is reported separately from a negative result.

The evaluator does not open a fork PR or authorize deployment. Operational
approval, any new instrumentation, and any timer remain separate work. Preserve
the input hashes, exact command, output, censoring assessment, and assumptions in
private evidence before drawing a historical conclusion.
