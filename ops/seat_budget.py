"""Read-only quota projections shared by the seat alert and spawn hook.

Utilization is a fraction; burn is fractions per hour, summed across seats.
No collector, inference, model routing, or deployment configuration lives here.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
import signal
import stat
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo

FRESH = 15 * 60
KEEP = 26 * 3600
MAX_FILE = 8 * 1024 * 1024
WINDOWS = (3, 6, 24)
MIN_SPAN = {3: 45 * 60, 6: 90 * 60, 24: 6 * 3600}
# The runway gate extrapolates a window's rate to the next reset. A window
# counts as that window only when its contiguous evidence really spans most
# of it: a "24h" fit over 10h of daytime work after an unannounced refill is
# a daytime rate, not a daily one (2026-11-12 false deny).
FULL_SPAN = {3: 150 * 60, 6: 5 * 3600, 24: 20 * 3600}


def finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def parse_iso(value):
    if not isinstance(value, str):
        return None
    try:
        dt = datetime.fromisoformat(value.replace('Z', '+00:00'))
        return dt.timestamp() if dt.tzinfo is not None else None
    except (ValueError, OverflowError, OSError):
        return None


def fresh(timestamp, now, age=FRESH):
    return finite(timestamp) and 0 <= now - timestamp <= age


def local_time(timestamp):
    try:
        return datetime.fromtimestamp(timestamp, ZoneInfo('Asia/Jerusalem')).strftime('%m-%d %H:%M %Z')
    except (ValueError, OverflowError, OSError):
        return 'beyond calendar range'


def exhaustion_time(start, remaining, rate):
    if remaining <= 0:
        return start
    if not rate:
        return None
    result = start + remaining / rate * 3600
    return result if finite(result) else None


def read_json(path, limit=MAX_FILE):
    # Nonblocking open prevents a FIFO from hanging a hook before its deadline.
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError('input must be a bounded regular file')
        data = handle.read(limit + 1)
    if len(data) > limit:
        raise ValueError('input too large')
    result = json.loads(data, parse_constant=lambda _: None)
    if not isinstance(result, dict):
        raise ValueError('expected JSON object')
    return result


def load_config(path):
    if not path:
        raise ValueError('provide --config or SEAT_BUDGET_CONFIG')
    path = Path(path).expanduser().resolve()
    config = read_json(path, 64 * 1024)
    for key in ('snapshot', 'state'):
        if not isinstance(config.get(key), str) or not config[key]:
            raise ValueError(f'config requires {key}')
    for key in ('snapshot', 'state', 'push_token_5h', 'push_token_weekly', 'refresh_dead_dir'):
        if key not in config:
            continue
        if not isinstance(config[key], str) or not config[key]:
            raise ValueError(f'invalid {key}')
        item = Path(config[key]).expanduser()
        config[key] = str(item if item.is_absolute() else path.parent / item)
    if 'push_base' in config:
        url = urllib.parse.urlsplit(config['push_base'])
        if url.scheme not in ('http', 'https') or not url.netloc or url.query or url.fragment:
            raise ValueError('invalid push_base')
    return config


def dead_accounts(directory):
    """Optional compatibility with auth-health marker files; never modifies them."""
    dead = set()
    if not directory:
        return dead
    for path in Path(directory).iterdir():
        if path.is_file():
            data = read_json(path, 64 * 1024)
            match = re.match(r'^claude-(?:[0-9a-f]{8}-)?(.+@.+)\.json$', str(data.get('name', '')))
            if match:
                dead.add(match.group(1))
    return dead


def account_inventory(snapshot):
    """Use auth inventory to avoid counting duplicate usage aliases as seats."""
    auths = snapshot.get('proxy_auths')
    if not isinstance(auths, list):
        raise ValueError('missing auth inventory')
    result = {}
    for auth in auths:
        if not isinstance(auth, dict) or auth.get('provider') != 'claude':
            continue
        key = auth.get('email')
        if not isinstance(key, str) or not key or '|' in key or key in result:
            raise ValueError('invalid or duplicate Claude account')
        if not auth.get('disabled'):
            result[key] = auth
    if not result:
        raise ValueError('no Claude accounts')
    return result


def observations(snapshot, now, inventory):
    usage = snapshot.get('claude_usage')
    if not isinstance(usage, dict):
        raise ValueError('missing quota observations')
    result = {}
    for key in inventory:
        entry = usage.get(key)
        if not isinstance(entry, dict) or entry.get('ok') is not True:
            continue
        fetched = parse_iso(entry.get('fetched_at'))
        data = entry.get('data')
        if not fresh(fetched, now) or not isinstance(data, dict):
            continue
        buckets = {}

        def add(name, value, reset):
            reset = parse_iso(reset)
            if finite(value) and 0 <= value <= 100 and finite(reset) and reset > now:
                buckets[name] = (value / 100, reset)

        for name, field in (('5h', 'five_hour'), ('7d', 'seven_day')):
            item = data.get(field)
            if isinstance(item, dict):
                # A fresh, unused rolling window has no reset until first use.
                # Keep that evidence explicit rather than inventing a reset.
                if (name == '5h' and finite(item.get('utilization'))
                        and item['utilization'] == 0 and 'resets_at' in item
                        and item['resets_at'] is None):
                    buckets[name] = (0, None)
                else:
                    add(name, item.get('utilization'), item.get('resets_at'))
        limits = data.get('limits')
        for item in limits if isinstance(limits, list) else []:
            if not isinstance(item, dict) or item.get('kind') != 'weekly_scoped':
                continue
            scope = item.get('scope')
            model = scope.get('model') if isinstance(scope, dict) else None
            label = model.get('display_name') if isinstance(model, dict) else None
            if isinstance(label, str) and label:
                add('7d-' + label.lower(), item.get('percent'), item.get('resets_at'))
        result[key] = {'fetched': fetched, 'buckets': buckets}
    return result


def serving_accounts(inventory, obs, dead):
    return {key for key, auth in inventory.items()
            if key not in dead and auth.get('status') == 'active' and not auth.get('unavailable')
            and all(obs.get(key, {}).get('buckets', {}).get(bucket, (1,))[0] < 1
                    for bucket in ('5h', '7d'))}


def valid_series(value):
    if not isinstance(value, dict) or not finite(value.get('reset')):
        return False
    pts = value.get('pts')
    if not isinstance(pts, list) or not pts:
        return False
    previous = -math.inf
    for point in pts:
        if (not isinstance(point, list) or len(point) != 2 or not finite(point[0])
                or not finite(point[1]) or not 0 <= point[1] <= 1 or point[0] <= previous
                or point[0] >= value['reset'] + 120):
            return False
        previous = point[0]
    return True


def clean_state(raw, now):
    """Recover alert state conservatively; hook validates freshness separately."""
    state = {'series': {}, 'archive': {}, 'latch': {}, 'surplus': {}, 'pool_signal': {'active': False}}
    if finite(raw.get('updated_at')):
        state['updated_at'] = raw['updated_at']
    for key, value in (raw.get('series') or {}).items() if isinstance(raw.get('series'), dict) else []:
        if isinstance(key, str) and '|' in key and valid_series(value):
            pts = [p for p in value['pts'] if now - KEEP <= p[0] <= now]
            if pts:
                state['series'][key] = {'reset': value['reset'], 'pts': pts}
    for key, values in (raw.get('archive') or {}).items() if isinstance(raw.get('archive'), dict) else []:
        if not isinstance(values, list):
            continue
        retained = []
        for value in values:
            if valid_series(value):
                pts = [p for p in value['pts'] if now - KEEP <= p[0] <= now]
                if pts:
                    retained.append({'reset': value['reset'], 'pts': pts})
        if retained:
            state['archive'][key] = retained
    for key, value in (raw.get('latch') or {}).items() if isinstance(raw.get('latch'), dict) else []:
        if (isinstance(value, dict) and finite(value.get('reset')) and value['reset'] > now
                and finite(value.get('since')) and isinstance(value.get('text'), str)
                and isinstance(value.get('quiet'), int) and 0 <= value['quiet'] < 6):
            state['latch'][key] = dict(value)
    for key, value in (raw.get('surplus') or {}).items() if isinstance(raw.get('surplus'), dict) else []:
        if isinstance(value, dict) and finite(value.get('reset')) and value['reset'] > now:
            state['surplus'][key] = {'reset': value['reset'], 'active': value.get('active') is True}
    pool_signal = raw.get('pool_signal')
    if isinstance(pool_signal, dict) and pool_signal.get('active') in (True, False):
        state['pool_signal'] = {'active': pool_signal['active']}
    return state


def pool_signal_edge(state, all_exhausted):
    """One signal for the whole pool: fire on the entering edge (every seat exhausted),
    recover on the leaving edge, silent while the flag holds. The caller must only pass
    an `all_exhausted` computed from complete, fresh evidence: unknown or missing seats
    must read as not-exhausted so this never fires on absent data."""
    previous = state['pool_signal']['active']
    state['pool_signal'] = {'active': all_exhausted}
    if all_exhausted and not previous:
        return 'fire'
    if previous and not all_exhausted:
        return 'recover'
    return None


def hook_history(raw, inventory, now):
    """A hook must not silently repair malformed evidence into a denial."""
    if not fresh(raw.get('updated_at'), now) or not isinstance(raw.get('series'), dict):
        raise ValueError('missing or stale burn history')
    archive = raw.get('archive', {})
    if not isinstance(archive, dict):
        raise ValueError('invalid burn archive')
    for account in inventory:
        key = account + '|7d'
        past = archive.get(key, [])
        if not isinstance(past, list):
            raise ValueError('invalid burn archive')
        for series in past + [raw['series'].get(key)]:
            if not valid_series(series) or any(p[0] > now for p in series['pts']):
                raise ValueError('invalid burn history')
    return clean_state(raw, now)


def ingest(state, obs, now):
    for account, entry in obs.items():
        for bucket, (used, reset) in entry['buckets'].items():
            key = account + '|' + bucket
            if bucket == '5h' and used == 0 and reset is None:
                # Idle evidence ends the old window, including any old latch.
                for field in ('series', 'archive', 'latch'):
                    state[field].pop(key, None)
                continue
            series = state['series'].get(key)
            reset = round(reset / 60) * 60
            if series and abs(series['reset'] - reset) > 120:
                state['archive'].setdefault(key, []).append(series)
                series = None
            elif series and used < series['pts'][-1][1] - .15:
                # Unannounced reset/correction: do not infer a giant positive burn.
                state['archive'].pop(key, None)
                series = None
            if not series:
                series = state['series'][key] = {'reset': reset, 'pts': []}
            if not series['pts'] or entry['fetched'] > series['pts'][-1][0]:
                series['pts'].append([entry['fetched'], used])
            series['pts'] = [p for p in series['pts'] if p[0] >= now - KEEP]
    state['updated_at'] = now


def lsq_slope(points):
    mx = sum(p[0] for p in points) / len(points)
    my = sum(p[1] for p in points) / len(points)
    denominator = sum((p[0] - mx) ** 2 for p in points)
    return sum((p[0] - mx) * (p[1] - my) for p in points) / denominator if denominator else 0


def burn_rate(state, key, hours, now, *, recover=False):
    rate, _span = burn_rate_span(state, key, hours, now, recover=recover)
    return rate


def burn_rate_span(state, key, hours, now, *, recover=False):
    """OLS on cumulative consumed quota, preserving demand across known resets.

    Require recent, sufficiently long, contiguous history. Unknown gaps, large
    corrections and overlap are not evidence for a zero burn rate.
    """
    segments = state.get('archive', {}).get(key, []) + [state['series'].get(key)]
    samples = []
    for segment in segments:
        if not segment or not valid_series(segment):
            return None, 0
        samples.extend((t, u, segment['reset']) for t, u in segment['pts']
                       if now - hours * 3600 <= t <= now)
    samples.sort()
    if len(samples) < 3 or not fresh(samples[-1][0], now):
        return None, 0
    cumulative = 0.0
    points = [[samples[0][0], cumulative]]
    for before, after in zip(samples, samples[1:]):
        elapsed = after[0] - before[0]
        changed = abs(after[2] - before[2]) > 120
        discontinuity = (not 0 < elapsed <= 20 * 60
                         or (changed and not before[0] < before[2] <= after[0] + 120)
                         or (not changed and after[1] < before[1] - .15))
        if discontinuity:
            if not recover:
                return None, 0
            # Alert estimates may warm up on the contiguous suffix. Never fit
            # across missing evidence or invent consumption inside a gap.
            cumulative = 0.0
            points = [[after[0], cumulative]]
            continue
        if changed:
            # Consumption after reset is visible; do not invent the unseen tail.
            delta = after[1]
        else:
            delta = after[1] - before[1]
        cumulative += max(0, delta)
        points.append([after[0], cumulative])
    span = points[-1][0] - points[0][0]
    if len(points) < 3 or span < MIN_SPAN[hours]:
        return None, span
    return max(0.0, lsq_slope(points) * 3600), span


def weekly_metrics(state, obs, now):
    result = {}
    for account, entry in obs.items():
        weekly = entry['buckets'].get('7d')
        if not weekly:
            continue
        used, reset = weekly
        rates = {str(h): burn_rate(state, account + '|7d', h, now, recover=True) for h in WINDOWS}
        etas = {h: exhaustion_time(entry['fetched'], 1 - used, rate) for h, rate in rates.items()}
        fable = entry['buckets'].get('7d-fable')
        result[account] = {
            'remaining_pp': (1 - used) * 100, 'reset': reset, 'burn_per_hour': rates,
            'eta': etas, 'effective_fable_pp': min(1 - fable[0], 2 * (1 - used)) * 100 if fable else None,
        }
    return result


def runway(state, obs, inventory, dead, now, *, recover=False):
    """The gate is independent of alert latches and uses the specified strict brake."""
    unknown = {'known': False, 'brake': False}
    if set(obs) != set(inventory) or dead or any(a.get('status') != 'active' for a in inventory.values()):
        return {**unknown, 'reason': 'missing or unavailable account evidence'}
    if any('7d' not in entry['buckets'] for entry in obs.values()):
        return {**unknown, 'reason': 'missing weekly bucket or expired reset'}
    rates = {str(h): [] for h in WINDOWS}
    covered = {str(h): True for h in WINDOWS}
    for account, entry in obs.items():
        series = state['series'].get(account + '|7d')
        if (not valid_series(series) or not fresh(series['pts'][-1][0], now)
                or series['pts'][-1][0] > entry['fetched'] + 1
                or abs(series['reset'] - entry['buckets']['7d'][1]) > 120
                or entry['buckets']['7d'][0] < series['pts'][-1][1] - .15):
            return {**unknown, 'reason': 'history missing, stale or reset mismatch'}
        for h in WINDOWS:
            rate, span = burn_rate_span(state, account + '|7d', h, now, recover=recover)
            rates[str(h)].append(rate)
            covered[str(h)] = covered[str(h)] and rate is not None and span >= FULL_SPAN[h]
    totals = {h: sum(values) if all(v is not None for v in values) else None for h, values in rates.items()}
    remaining = sum(1 - entry['buckets']['7d'][0] for entry in obs.values())
    next_reset = min(entry['buckets']['7d'][1] for entry in obs.values())
    hours = (next_reset - now) / 3600
    # Brake on the worst fully covered long window. When the 24h window is
    # short (fresh refill, gap), fall back to the 6h rate and a covered 3h burst.
    basis = ['6', '24'] if covered['24'] and totals['24'] is not None else ['6'] + (
        ['3'] if covered['3'] and totals['3'] is not None else [])
    # Known-ness is unchanged (strict K1: gaps/short history fail open); only
    # the extrapolated rate changes when the 24h fit covers less than 20h.
    result = {'known': totals['6'] is not None and totals['24'] is not None, 'brake_basis': basis,
              'remaining_pp': remaining * 100, 'next_reset': next_reset, 'hours_to_reset': hours,
              'burn_per_hour': totals,
              'runway_hours': {h: remaining / rate if rate else None for h, rate in totals.items()}}
    required = max(totals[h] for h in basis) * hours if result['known'] else None
    # Ignore sub-picofraction representation noise at the strict boundary.
    result['brake'] = result['known'] and remaining < required and not math.isclose(
        remaining, required, rel_tol=0, abs_tol=1e-12)
    if not result['known']:
        result['reason'] = 'insufficient continuous 6h/24h burn history'
    return result


def assess(bucket, series, state, key, now):
    pts, reset = series['pts'], series['reset']
    last, used = pts[-1]
    if used >= 1:
        return False, True, f'{bucket} {used * 100:.0f}% exhausted, resets {local_time(reset)}'
    if bucket == '5h':
        look = [p for p in pts if p[0] >= now - 1800]
        if len(look) < 3 or look[-1][0] - look[0][0] < 900 or used < .4:
            return False, False, ''
        slope = lsq_slope(look)
        if slope <= 0:
            return False, False, ''
        hit = last + (1 - used) / slope
        lockout = reset - hit
        if lockout >= 120:
            return lockout, False, (f'5h {used * 100:.0f}% +{slope * 360000:.0f}pp/h '
                                    f'-> 100% at {local_time(hit)}, reset {local_time(reset)} '
                                    f'(locked ~{lockout // 60:.0f} min)')
        return False, False, ''
    rates = {h: burn_rate(state, key, h, now, recover=True) for h in WINDOWS}
    why, eta_parts = [], []
    for h, rate in rates.items():
        hit = exhaustion_time(last, 1 - used, rate)
        eta_parts.append(f'{h}h ETA {local_time(hit) if hit else "unknown" if rate is None else "no burn"}')
        if hit and hit <= reset - 24 * 3600:
            why.append(f'{h}h exhaustion >=24h before reset')
    six = [p for p in pts if p[0] >= now - 6 * 3600]
    if six and used - six[0][1] >= .25:
        why.append(f'+{(used - six[0][1]) * 100:.0f}pp in {(last - six[0][0]) / 3600:.1f}h')
    text = f'{bucket} {used * 100:.0f}%; ' + '; '.join(eta_parts) + f'; reset {local_time(reset)}'
    if why:
        text += '; ' + ', '.join(why)
    return bool(why), False, text


def evaluate(raw_state, obs, inventory, dead, now):
    state = clean_state(raw_state, now)
    ingest(state, obs, now)
    serving = serving_accounts(inventory, obs, dead)
    alerts = {'5h': [], 'weekly': []}
    notes = {'5h': [], 'weekly': []}
    alerted_accounts = set()
    for account, entry in sorted(obs.items()):
        for bucket in sorted(entry['buckets']):
            key = account + '|' + bucket
            if bucket == '5h' and entry['buckets'][bucket] == (0, None):
                continue
            series = state['series'][key]
            scope = '5h' if bucket == '5h' else 'weekly'
            fire, exhausted, text = assess(bucket, series, state, key, now)
            latch = state['latch'].get(key)
            if latch and latch['reset'] != series['reset']:
                del state['latch'][key]
                latch = None
            others = serving - {account}
            if scope == '5h' and fire and others and fire < 600:
                fire = False
            if fire or (exhausted and (scope == 'weekly' or latch or not others)):
                state['latch'][key] = {'reset': series['reset'], 'text': text, 'quiet': 0,
                                       'since': latch['since'] if latch else now}
            elif latch and scope == 'weekly':
                latch['quiet'] += 1
                if latch['quiet'] >= 6:
                    del state['latch'][key]
            active = state['latch'].get(key)
            if active:
                # Keep per-account severity in the text; weekly monitor status
                # is decided separately from pool-wide evidence below.
                severity = ('CRIT' if exhausted else 'WARN') if scope == 'weekly' else ('WARN' if others else 'CRIT')
                description = text if fire or exhausted or scope == 'weekly' else active['text']
                alerts[scope].append(f'{severity} {account}: {description} [since {local_time(active["since"])}]')
                alerted_accounts.add(account)
            elif text:
                notes[scope].append(f'{account}: {text}')
    for account in sorted(inventory):
        if '5h' in obs.get(account, {}).get('buckets', {}):
            continue
        active = state['latch'].get(account + '|5h')
        if active:
            severity = 'WARN' if serving - {account} else 'CRIT'
            alerts['5h'].append(f'{severity} {account}: {active["text"]} '
                                f'[retained until reset {local_time(active["reset"])}; '
                                f'since {local_time(active["since"])}]')
            alerted_accounts.add(account)
    metrics = weekly_metrics(state, obs, now)
    for account, item in metrics.items():
        if item['effective_fable_pp'] is not None:
            notes['weekly'].append(f'{account}: effective Fable {item["effective_fable_pp"]:.1f}pp (min of scoped left and ~2 x pool left)')
        rate = item['burn_per_hour']['24']
        if account in alerted_accounts:
            state['surplus'][account] = {'reset': item['reset'], 'active': False}
            item['surplus'] = False
            continue
        if rate is None:
            continue
        projected = max(0, item['remaining_pp'] - rate * 100 * (item['reset'] - now) / 3600)
        previous = state['surplus'].get(account, {})
        active = previous.get('active', False) and abs(previous.get('reset', 0) - item['reset']) <= 120
        # Decimal utilization arrives as floats: 10pp may be 9.999999999999998.
        active = round(projected, 9) >= (10 if active else 15)
        state['surplus'][account] = {'reset': item['reset'], 'active': active}
        item['surplus'] = active
        item['projected_remaining_pp'] = projected
        if active:
            notes['weekly'].append(f'SURPLUS {account}: projected {projected:.1f}pp left at reset {local_time(item["reset"])}')
    pool = runway(state, obs, inventory, dead, now, recover=True)
    if pool['known']:
        runs = ', '.join(f'{h}h burn runway {pool["runway_hours"][h]:.1f}h'
                         if pool['runway_hours'][h] is not None else f'{h}h burn runway unknown/no burn'
                         for h in ('3', '24'))
        text = (f'pool {pool["remaining_pp"]:.1f}pp; {runs}; next account reset '
                f'{local_time(pool["next_reset"])} in {pool["hours_to_reset"]:.1f}h')
        if pool['brake']:
            alerts['weekly'].insert(0, 'CRIT runway: ' + text)
        else:
            notes['weekly'].insert(0, text)
    else:
        notes['weekly'].insert(0, 'runway unknown: ' + pool['reason'])
    all_weekly_exhausted = bool(inventory) and all(
        obs.get(account, {}).get('buckets', {}).get('7d', (None,))[0] == 1
        for account in inventory)
    # A single missing/unknown seat must neither fire nor clear the pool signal:
    # it is evidence of nothing, not of recovery.
    pool_evidence_complete = bool(inventory) and all(
        '7d' in obs.get(account, {}).get('buckets', {}) for account in inventory)
    pool_signal = pool_signal_edge(state, all_weekly_exhausted) if pool_evidence_complete else None
    out = {}
    for scope in ('5h', 'weekly'):
        parts = alerts[scope] + notes[scope]
        down = bool(alerts[scope]) if scope == '5h' else pool['brake'] or all_weekly_exhausted
        out[scope] = {'status': 'down' if down else 'up',
                      'message': ' | '.join(parts) or f'no {scope} fast burn; serving: {len(serving)}'}
    missing = sorted(account for account in inventory if '5h' not in obs.get(account, {}).get('buckets', {}))
    out['5h']['source_available'] = not missing
    if missing:
        message = '5h source unavailable: ' + ', '.join(missing) + ' (missing, invalid, or expired bucket; quota unknown)'
        # Unknown is neither idle nor exhausted. Keep genuine alerts from the
        # other observed accounts visible, including their DOWN status.
        out['5h']['message'] = ' | '.join([message] + alerts['5h'] + notes['5h'])
    return state, {'scopes': out, 'accounts': metrics, 'pool': pool, 'pool_signal': pool_signal}


def save_state(path, state):
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    name = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', dir=target.parent, prefix=target.name + '.', delete=False) as handle:
            name = handle.name
            json.dump(state, handle, allow_nan=False, separators=(',', ':'))
            handle.write('\n')
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(name, target)
    finally:
        if name and os.path.exists(name):
            os.unlink(name)


def inspect_snapshot(config, now):
    snapshot = read_json(config['snapshot'])
    if not fresh(parse_iso(snapshot.get('generated')), now):
        raise ValueError('snapshot missing, stale (>15min), or future timestamp')
    inventory = account_inventory(snapshot)
    obs = observations(snapshot, now, inventory)
    if set(obs) != set(inventory) or any('7d' not in e['buckets'] for e in obs.values()):
        raise ValueError('account observations missing, stale, invalid, or reset expired')
    return inventory, obs, dead_accounts(config.get('refresh_dead_dir'))


def push(config, scope, verdict):
    token_path = config.get('push_token_' + scope)
    if not config.get('push_base') or not token_path:
        print(f'{scope}: push skipped (configure push_base and push_token_{scope})', file=sys.stderr)
        return
    # Never include the exception URL (which contains a push credential) in logs.
    try:
        # A socket timeout alone does not bound DNS or a trickling response.
        with deadline(5):
            token = Path(token_path).read_text().strip()
            if not token:
                raise ValueError('empty push token')
            query = urllib.parse.urlencode({'status': verdict['status'], 'msg': verdict['message'][:2000]})
            url = config['push_base'].rstrip('/') + '/' + urllib.parse.quote(token, safe='') + '?' + query
            with urllib.request.urlopen(url, timeout=5) as response:
                response.read(1024)
    except Exception:
        raise ValueError(f'{scope} push failed') from None


POOL_SIGNAL_TEXT = {
    'fire': 'Claude seat pool exhausted: every seat is at 100% of its weekly window.',
    'recover': 'Claude seat pool recovered: at least one seat has weekly capacity again.',
}


def telegram_send(token, chat_id, text, opener=None):
    """Plain sendMessage, no buttons: reused credentials, a distinct one-shot delivery path."""
    opener = opener or urllib.request.build_opener()
    body = json.dumps({'chat_id': str(chat_id), 'text': text}).encode()
    request = urllib.request.Request(f'https://api.telegram.org/bot{token}/sendMessage', data=body,
                                      headers={'Content-Type': 'application/json'}, method='POST')
    with opener.open(request, timeout=5) as response:
        response.read(1024)


def notify_pool_signal(edge, send=telegram_send):
    """Off unless AI_BILLS_POOL_SIGNAL=1 and both Telegram env vars are set; never reads the token or chat id from the repo."""
    if not edge or os.environ.get('AI_BILLS_POOL_SIGNAL') != '1':
        return
    token = os.environ.get('AI_BILLS_TELEGRAM_BOT_TOKEN')
    chat_id = os.environ.get('AI_BILLS_TELEGRAM_CHAT_ID')
    if not token or not chat_id:
        return
    try:
        with deadline(5):
            send(token, chat_id, POOL_SIGNAL_TEXT[edge])
    except Exception:
        print('pool signal: Telegram delivery failed', file=sys.stderr)


def parser(description):
    result = argparse.ArgumentParser(description=description)
    result.add_argument('--config', default=os.environ.get('SEAT_BUDGET_CONFIG'))
    return result


def alert_assessment(config, now):
    """Bound local evidence work separately so both pushes retain their budget."""
    with deadline(20):
        inventory, obs, dead = inspect_snapshot(config, now)
        try:
            raw = read_json(config['state'])
        except TimeoutError:
            # A deadline is not missing/corrupt state: the one-shot alarm has
            # fired, so continuing would be unbounded and could erase history.
            raise
        except (OSError, ValueError):
            raw = {}
        return evaluate(raw, obs, inventory, dead, now)


def alert_main(argv=None):
    args_parser = parser('Claude 5h and weekly seat alerts (explicit JSON config)')
    args_parser.add_argument('--dry-run', action='store_true')
    args_parser.add_argument('--json', action='store_true')
    args = args_parser.parse_args(argv)
    try:
        with deadline(5):
            config = load_config(args.config)
    except (OSError, ValueError, TypeError):
        print('invalid or missing seat alert configuration', file=sys.stderr)
        return 2
    now = time.time()
    try:
        state, result = alert_assessment(config, now)
    except (OSError, ValueError, TypeError):
        result = {'scopes': {scope: {'status': 'down', 'message': 'BLIND: snapshot or account evidence unavailable, stale, or invalid'}
                             for scope in ('5h', 'weekly')}, 'pool': {'known': False, 'brake': False}, 'accounts': {}}
    else:
        if not args.dry_run:
            try:
                with deadline(5):
                    save_state(config['state'], state)
            except (OSError, ValueError):
                print('cannot save seat alert history', file=sys.stderr)
                return 2
            notify_pool_signal(result.get('pool_signal'))
    if args.json:
        print(json.dumps(result, allow_nan=False), flush=True)
    else:
        for scope, verdict in result['scopes'].items():
            print(f'[{scope}] {verdict["status"]}: {verdict["message"]}', flush=True)
    failed = False
    if not args.dry_run:
        for scope, verdict in result['scopes'].items():
            try:
                push(config, scope, verdict)
            except (OSError, ValueError):
                print(f'{scope}: push failed (check configured token and endpoint)', file=sys.stderr)
                failed = True
    return 2 if failed else 0


@contextmanager
def deadline(seconds=1):
    """Linux/macOS hook deadline, including stdin and local filesystem reads."""
    def expired(_signum, _frame):
        raise TimeoutError('hook deadline')
    previous = signal.signal(signal.SIGALRM, expired)
    remaining, _ = signal.getitimer(signal.ITIMER_REAL)
    if remaining > 0:
        seconds = min(seconds, remaining)
    signal.setitimer(signal.ITIMER_REAL, seconds)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


def hook_main(argv=None):
    # No parser error can deny or block a tool: malformed config is fail-open.
    if os.environ.get('SEAT_RUNWAY_OVERRIDE', '').lower() in ('1', 'true', 'yes'):
        return 0
    try:
        with deadline():
            args = parser('Claude Agent/Task runway PreToolUse hook').parse_args(argv)
            payload = sys.stdin.buffer.read(64 * 1024 + 1)
            if len(payload) > 64 * 1024:
                raise ValueError('oversize hook payload')
            request = json.loads(payload)
            if not isinstance(request, dict) or request.get('tool_name') not in ('Agent', 'Task'):
                return 0
            if request.get('hook_event_name', 'PreToolUse') != 'PreToolUse':
                return 0
            config = load_config(args.config)
            now = time.time()
            inventory, obs, dead = inspect_snapshot(config, now)
            raw = read_json(config['state'])
            state = hook_history(raw, inventory, now)
            pool = runway(state, obs, inventory, dead, now)
            if not pool['known']:
                raise ValueError('incomplete burn history')
            if pool['brake']:
                reason = (f'runway CRIT: queue this work or delegate to Codex; '
                          f'{pool["remaining_pp"]:.1f}pp remaining cannot cover '
                          f'{pool["hours_to_reset"]:.1f}h to the next account reset '
                          f'at max({", ".join(h + "h" for h in pool["brake_basis"])}) burn. '
                          f'Explicit override: SEAT_RUNWAY_OVERRIDE=1.')
                print(json.dumps({'hookSpecificOutput': {'hookEventName': 'PreToolUse',
                                  'permissionDecision': 'deny', 'permissionDecisionReason': reason}}))
    except (Exception, SystemExit):
        print('runway hook fail-open: evidence/config unavailable or deadline exceeded', file=sys.stderr)
    return 0
