#!/usr/bin/env python3
"""Read-only weekly seat allocation replay; all inputs are explicit local exports."""

from __future__ import annotations

import argparse
from bisect import bisect_right
from collections import defaultdict
import csv
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import json
import math
from pathlib import Path
import re
from zoneinfo import ZoneInfo

UTC = timezone.utc
STEP = timedelta(minutes=5)
WEEK = timedelta(days=7)
SOURCE_PRIORITY = {"direct": 0, "retained": 1, "proxy_headers": 2}


def timestamp(value: str) -> datetime:
    result = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if result.tzinfo is None:
        raise ValueError("quota timestamps must include a UTC offset")
    return result.astimezone(UTC)


def iso(value: datetime) -> str:
    return value.isoformat().replace("+00:00", "Z")


def bucket(value: datetime) -> datetime:
    return value.replace(minute=value.minute // 5 * 5, second=0, microsecond=0)


@dataclass(frozen=True)
class Observation:
    account: str
    at: datetime
    used: float
    reset: datetime
    source: str = "direct"
    weekly_rejected: bool | None = None


def load_observations(path: Path, reset_round_minutes: int = 0) -> list[Observation]:
    """Accept normalized CSV or the documented quota_observations column projection."""
    result = []
    with path.open(newline="") as stream:
        reader = csv.DictReader(stream)
        fields = set(reader.fieldnames or [])
        if not {"account_key", "observed_at"} <= fields:
            raise ValueError("CSV requires account_key and observed_at")
        normalized = {"used_pp", "reset_at"} <= fields
        if not normalized and not {"source", "wa", "wa_reset", "sd", "sd_reset"} <= fields:
            raise ValueError("CSV requires used_pp/reset_at or wa/wa_reset/sd/sd_reset/source")
        for number, row in enumerate(reader, 2):
            if row.get("ok", "true").lower() not in {"t", "true", "1"}:
                continue
            source = row.get("source") or "direct"
            if source not in SOURCE_PRIORITY:
                continue
            used, reset = (row["used_pp"], row["reset_at"]) if normalized else (
                (row["sd"], row["sd_reset"]) if source == "proxy_headers"
                else (row["wa"], row["wa_reset"])
            )
            if not used or not reset:
                continue
            try:
                account = row["account_key"].strip()
                at, end, pp = timestamp(row["observed_at"]), timestamp(reset), float(used)
                if reset_round_minutes:
                    seconds = reset_round_minutes * 60
                    end = datetime.fromtimestamp(math.floor(end.timestamp() / seconds + 0.5) * seconds, UTC)
                if not account or not math.isfinite(pp) or not 0 <= pp <= 100 or end <= at:
                    raise ValueError("invalid account, percentage, or reset")
                rejected = row.get("weekly_rejected", "").lower()
                if rejected not in {"", "t", "true", "1", "f", "false", "0"}:
                    raise ValueError("invalid weekly_rejected")
                result.append(Observation(account, at, pp, end, source,
                                          None if not rejected else rejected in {"t", "true", "1"}))
            except (ValueError, TypeError) as error:
                raise ValueError(f"invalid quota row {number}: {error.__class__.__name__}") from None
    if not result:
        raise ValueError("no usable quota observations")
    return sorted(result, key=lambda row: (row.at, SOURCE_PRIORITY[row.source], row.account))


def merged(observations: list[Observation]) -> dict[str, list[Observation]]:
    """First sample from the best source in each account's five-minute bucket."""
    selected = {}
    for row in sorted(observations, key=lambda row: row.at):
        key = (row.account, bucket(row.at))
        if key not in selected or SOURCE_PRIORITY[row.source] < SOURCE_PRIORITY[selected[key].source]:
            selected[key] = row
    accounts = defaultdict(list)
    for row in sorted(selected.values(), key=lambda row: row.at):
        accounts[row.account].append(row)
    return dict(sorted(accounts.items()))


def observed_windows(accounts, end, freshness, min_samples):
    windows = []
    for account, rows in accounts.items():
        groups = defaultdict(list)
        for row in rows:
            groups[row.reset].append(row)
        for reset, samples in sorted(groups.items()):
            first, last = samples[0], samples[-1]
            closed = reset <= end
            windows.append({
                "account": account, "reset_at": iso(reset), "closed": closed,
                "samples": len(samples), "included": closed and len(samples) >= min_samples,
                "left_censored": first.at > reset - WEEK + freshness,
                "right_censored": not closed or reset - last.at > freshness,
                "first_observed_at": iso(first.at), "last_observed_at": iso(last.at),
                "max_gap_hours": max(((b.at - a.at).total_seconds() / 3600
                                      for a, b in zip(samples, samples[1:])), default=0),
                "observed_used_pp": last.used,
                "observed_unused_pp": 100 - last.used if closed else None,
            })
    return sorted(windows, key=lambda row: (row["reset_at"], row["account"]))


def demand_series(accounts):
    """Positive running-maximum deltas, uniformly spread across sampling gaps."""
    demand = defaultdict(lambda: defaultdict(float))
    for account, rows in accounts.items():
        previous = None
        reset = None
        high = 0.0
        for row in rows:
            now = bucket(row.at)
            if row.reset != reset:
                change, high, reset = row.used, row.used, row.reset
            else:
                change, high = max(0, row.used - high), max(high, row.used)
            if previous is None:
                change = 0  # Initial usage is already consumed, not new demand.
            count = max(1, int((now - previous) / STEP)) if previous is not None else 1
            for index in range(count):
                demand[now - STEP * index][account] += change / count
            previous = now
    return demand


def replay(accounts, policy, threshold=97.0, steerable_fraction=1.0):
    """Weekly-only allocation; fraction <1 preserves the observed bound share."""
    demand = demand_series(accounts)
    start = min(bucket(rows[0].at) for rows in accounts.values())
    end = max(row.at for rows in accounts.values() for row in rows)
    state, closed = {}, {}
    total = served = 0.0
    now = start
    while now <= end:
        for account, rows in accounts.items():
            if account not in state and now >= bucket(rows[0].at):
                state[account] = {"used": rows[0].used, "reset": rows[0].reset}
        for account, seat in state.items():
            while now >= seat["reset"]:
                closed[(account, iso(seat["reset"]))] = 100 - seat["used"]
                seat["used"] = 0.0
                seat["reset"] += WEEK
        own = demand.get(now, {})
        amount = sum(own.values())
        total += amount
        allocation = {account: 0.0 for account in state}

        def allocate(account, wanted, ceiling=100.0):
            got = max(0, min(wanted, ceiling - state[account]["used"] - allocation[account]))
            allocation[account] += got
            return got

        # No automatic migration of established bindings in the sensitivity case.
        for account in state:
            allocate(account, own.get(account, 0) * (1 - steerable_fraction))
        pending = amount * steerable_fraction
        order = sorted(state, key=lambda account: (state[account]["reset"], account))
        if policy in {"edf", "edf_bound"}:
            ceiling = threshold if policy == "edf" else 100.0
            for limit in (ceiling, 100.0):
                for account in order:
                    pending -= allocate(account, pending, limit)
        elif policy == "pacing":
            weights = {account: max(0, 100 - state[account]["used"] - allocation[account]) /
                       max(0.25, (state[account]["reset"] - now).total_seconds() / 3600)
                       for account in state}
            weight = sum(weights.values())
            budget = pending
            if weight:
                for account in state:
                    pending -= allocate(account, budget * weights[account] / weight)
            for account in order:
                pending -= allocate(account, pending)
        else:
            raise ValueError("unknown policy")
        for account, used in allocation.items():
            state[account]["used"] += used
        served += sum(allocation.values())
        now += STEP
    # A reset can fall between the final grid tick and the last raw observation.
    for account, seat in state.items():
        while end >= seat["reset"]:
            closed[(account, iso(seat["reset"]))] = 100 - seat["used"]
            seat["used"] = 0.0
            seat["reset"] += WEEK
    return {"windows": closed, "demand_pp": total, "served_pp": served,
            "unserved_pp": max(0, total - served),
            "end_used_pp": {account: seat["used"] for account, seat in state.items()}}


LOG_PICK = re.compile(
    r"^\[(?P<at>[^\]]+)\].*session-affinity: (?:LCP )?cache miss, new binding"
    r"\s*\|.*?\bauth=(?P<auth>\S+).*?\bmodel=(?P<model>\S+)"
)


def cold_picks(path, auth_map, log_timezone, observations, freshness, threshold=97.0):
    """Use only samples available at the decision time; never move a warm binding."""
    rows_by_account = defaultdict(list)
    for row in observations:
        rows_by_account[row.account].append(row)
    for rows in rows_by_account.values():
        rows.sort(key=lambda row: row.at)
    times = {account: [row.at for row in rows] for account, rows in rows_by_account.items()}
    results = []
    matched = unmapped = 0
    with path.open() as stream:
        for number, line in enumerate(stream, 1):
            match = LOG_PICK.search(line)
            if not match:
                continue
            matched += 1
            observed = auth_map.get(match["auth"])
            if observed is None:
                unmapped += 1
                continue
            at = datetime.fromisoformat(match["at"])
            if at.tzinfo is None:
                at = at.replace(tzinfo=log_timezone)
            at = at.astimezone(UTC)
            state = {}
            for account, rows in rows_by_account.items():
                index = bisect_right(times[account], at) - 1
                if index >= 0:
                    # Apply source precedence inside the latest available bucket,
                    # without including a later direct poll from that bucket.
                    first = index
                    while first > 0 and bucket(rows[first - 1].at) == bucket(rows[index].at):
                        first -= 1
                    row = min(rows[first:index + 1], key=lambda item: (SOURCE_PRIORITY[item.source], item.at))
                    if at - row.at <= freshness and row.reset > at:
                        state[account] = row
            complete = len(state) == len(rows_by_account)
            eligible = {account: row for account, row in state.items()
                        if row.used < 100 and row.weekly_rejected is not True}
            choices = {"edf": [], "pacing": []}
            if complete and eligible:
                preferred = {a: r for a, r in eligible.items() if r.used < threshold} or eligible
                first_reset = min(row.reset for row in preferred.values())
                choices["edf"] = sorted(a for a, row in preferred.items() if row.reset == first_reset)
                weights = {a: (100 - row.used) / max(0.25, (row.reset - at).total_seconds() / 3600)
                           for a, row in eligible.items()}
                best = max(weights.values())
                choices["pacing"] = sorted(a for a, weight in weights.items()
                                           if math.isclose(weight, best, rel_tol=1e-9))
            results.append({
                "line": number, "at": iso(at), "observed_account": observed,
                "model": match["model"], "status": "evaluated" if complete else "insufficient_fresh_data",
                "policies": {policy: {"would_have_narrowed_to": choice,
                                      "message": "would have narrowed to " + (", ".join(choice) if choice else "none"),
                                      "observed_outside_choice": bool(choice) and observed not in choice}
                             for policy, choice in choices.items()},
            })
    return {"matched_lines": matched, "unmapped_lines": unmapped, "decisions": results,
            "changed_pick_counts": {policy: sum(row["policies"][policy]["observed_outside_choice"]
                                                for row in results) for policy in ("edf", "pacing")},
            "quota_delta_pp": None,
            "limitation": "Cold-pick counts do not identify session quota cost or causal pp savings. "
                          "Warm hits, inheritance and LCP hits are preserved. Probe traffic is not identifiable here."}


def rejection_evidence(accounts, windows, freshness):
    """Require continuous explicit weekly rejection samples, not 100% or generic 429."""
    intervals = defaultdict(list)
    peers = [row for row in windows if row["included"] and not row["right_censored"]
             and row["observed_unused_pp"] >= 20]
    for account, rows in accounts.items():
        for first, second in zip(rows, rows[1:]):
            if first.weekly_rejected is not True or second.weekly_rejected is not True:
                continue
            if first.reset != second.reset or second.at - first.at > freshness:
                continue
            for peer in peers:
                if peer["account"] == account:
                    continue
                reset = timestamp(peer["reset_at"])
                start = max(first.at, reset - WEEK, timestamp(peer["first_observed_at"]))
                stop = min(second.at, first.reset, reset)
                if stop > start:
                    intervals[(account, peer["account"], peer["reset_at"])].append((start, stop))
    evidence = []
    for (account, peer, reset), spans in intervals.items():
        runs = []
        for start, stop in sorted(spans):
            if runs and start <= runs[-1][1]:
                runs[-1] = (runs[-1][0], max(stop, runs[-1][1]))
            else:
                runs.append((start, stop))
        for start, stop in runs:
            hours = (stop - start).total_seconds() / 3600
            if hours >= 1:
                evidence.append({"rejected_account": account, "peer": peer,
                                 "peer_reset_at": reset, "start": iso(start), "end": iso(stop), "hours": hours})
    return evidence


def two_window_signal(windows, policy):
    """Net >=10pp across adjacent closed account-windows; censored windows break pairs."""
    pairs = []
    for first, second in zip(windows, windows[1:]):
        if any(not row["included"] or row["left_censored"] or row["right_censored"]
               for row in (first, second)):
            continue
        delta = sum(row["policies"][policy]["delta_unused_pp"] for row in (first, second))
        if delta >= 10 - 1e-9:
            pairs.append({"windows": [{"account": row["account"], "reset_at": row["reset_at"]}
                                      for row in (first, second)], "net_delta_pp": delta})
    return pairs


def evaluate(observations, *, freshness=timedelta(minutes=15), min_samples=1,
             threshold=97.0, steerable_fraction=None):
    accounts = merged(observations)
    for rows in accounts.values():
        if any((row.reset - rows[0].reset) % WEEK != timedelta(0) for row in rows):
            raise ValueError("reset schedule is not stable weekly; use explicit jitter normalization "
                             "or export a fixed weekly pool")
    end = max(row.at for row in observations)
    windows = observed_windows(accounts, end, freshness, min_samples)
    simulations = {policy: replay(accounts, policy, threshold) for policy in ("edf", "pacing", "edf_bound")}
    if steerable_fraction is not None:
        simulations.update({policy + "_affinity_scenario": replay(accounts, policy, threshold, steerable_fraction)
                            for policy in ("edf", "pacing")})
    for window in windows:
        window["policies"] = {}
        for policy, simulation in simulations.items():
            unused = simulation["windows"].get((window["account"], window["reset_at"]))
            window["policies"][policy] = {
                "unused_pp": unused,
                "delta_unused_pp": window["observed_unused_pp"] - unused if unused is not None else None,
            }
        if window["included"] and any(value["unused_pp"] is None for value in window["policies"].values()):
            raise ValueError("reset schedule is not stable weekly; normalize/export a fixed weekly pool")
    included = [row for row in windows if row["included"]]
    complete = [row for row in included if not row["left_censored"] and not row["right_censored"]]
    summary = {}
    for label, subset in (("all_closed", included), ("complete_boundaries", complete)):
        baseline = sum(row["observed_unused_pp"] for row in subset)
        summary[label] = {"windows": len(subset), "observed_unused_pp": baseline,
                          "policies": {policy: {"unused_pp": sum(row["policies"][policy]["unused_pp"] for row in subset),
                                                "delta_unused_pp": sum(row["policies"][policy]["delta_unused_pp"] for row in subset)}
                                       for policy in simulations}}
    rejection = rejection_evidence(accounts, windows, freshness)
    signals = {policy: two_window_signal(windows, policy) for policy in simulations if policy != "edf_bound"}
    # Reduced served demand cannot substantiate an allocation improvement.
    suppressed = [policy for policy in signals if simulations[policy]["unserved_pp"] > 1e-9]
    for policy in suppressed:
        signals[policy] = []
    return {
        "schema_version": 1,
        "horizon": {"start": iso(min(row.at for row in observations)), "end": iso(end)},
        "assumptions": {"weekly_period_hours": 168, "step_minutes": 5, "edf_switch_used_pp": threshold,
                        "steerable_fraction_scenario": steerable_fraction,
                        "gap_handling": "Uniform positive running-maximum deltas; initial usage is fixed.",
                        "allocation_bound": "Ideal fungible weekly quota; no 5h/model limits, binding costs or new demand.",
                        "affinity_scenario": "Optional assumed fraction of demand is steerable; bound share stays put, "
                                             "with no spill. Unserved work is reported, never treated as savings.",
                        "censoring": "Open windows excluded from waste; first partial windows and stale endings "
                                     "excluded from complete-boundary summaries and trigger pairs. Internal gaps remain estimates."},
        "summary": summary, "windows": windows,
        "replays": {policy: {key: value for key, value in simulation.items() if key != "windows"}
                    for policy, simulation in simulations.items()},
        "fork_trigger": {
            "rule": "Net >=10pp over two adjacent complete closed account-windows, or >=1 continuous hour "
                    "explicitly weekly-rejected while a peer window ends with >=20pp unused.",
            "model_two_window_signals": signals,
            "signals_suppressed_due_to_unserved_work": suppressed,
            "model_trigger_met": any(signals.values()),
            "rejection_coverage_available": any(row.weekly_rejected is not None for row in observations),
            "observed_rejection_trigger_met": bool(rejection), "rejection_evidence": rejection,
            "causal_cold_pick_delta_pp": None,
            "interpretation": "Model signals justify investigation, not a proven fork benefit. "
                              "No fork, deployment, timer or routing change is performed.",
        },
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--quota-csv", type=Path, required=True)
    parser.add_argument("--main-log", type=Path)
    parser.add_argument("--auth-map", type=Path, help="JSON object mapping log auth tokens to CSV account labels")
    parser.add_argument("--log-timezone", help="IANA timezone for naive main.log timestamps")
    parser.add_argument("--reset-round-minutes", type=int, default=0, help="Explicit reset jitter normalization; 0 preserves timestamps")
    parser.add_argument("--freshness-minutes", type=float, default=15)
    parser.add_argument("--min-window-samples", type=int, default=1)
    parser.add_argument("--edf-threshold", type=float, default=97)
    parser.add_argument("--steerable-fraction", type=float, help="Optional affinity sensitivity assumption, not inferred from pick counts")
    args = parser.parse_args(argv)
    if args.main_log and (not args.auth_map or not args.log_timezone):
        parser.error("--main-log requires --auth-map and --log-timezone")
    if not args.main_log and (args.auth_map or args.log_timezone):
        parser.error("--auth-map and --log-timezone require --main-log")
    if (args.reset_round_minutes < 0 or args.min_window_samples < 1 or
            not math.isfinite(args.freshness_minutes) or args.freshness_minutes <= 0 or
            not 0 < args.edf_threshold <= 100 or
            (args.steerable_fraction is not None and not 0 <= args.steerable_fraction <= 1)):
        parser.error("invalid replay parameter")
    try:
        observations = load_observations(args.quota_csv, args.reset_round_minutes)
        freshness = timedelta(minutes=args.freshness_minutes)
        report = evaluate(observations, freshness=freshness, min_samples=args.min_window_samples,
                          threshold=args.edf_threshold, steerable_fraction=args.steerable_fraction)
        report["assumptions"]["reset_round_minutes"] = args.reset_round_minutes
        if args.main_log:
            auth_map = json.loads(args.auth_map.read_text())
            labels = {row.account for row in observations}
            if not isinstance(auth_map, dict) or not auth_map or any(
                not isinstance(key, str) or not isinstance(value, str) or value not in labels
                for key, value in auth_map.items()
            ):
                raise ValueError("auth map must map log auth tokens to known CSV labels")
            report["cold_picks"] = cold_picks(args.main_log, auth_map, ZoneInfo(args.log_timezone),
                                               observations, freshness, args.edf_threshold)
        else:
            report["cold_picks"] = {"status": "not_supplied", "quota_delta_pp": None}
    except (ValueError, OSError, KeyError) as error:
        parser.error(str(error))
    print(json.dumps(report, indent=2, allow_nan=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
