"""Synthetic seat budgets only; no collector or inference calls."""
import copy
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import selectors
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location('seat_budget', ROOT / 'ops/seat_budget.py')
seat = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(seat)
NOW = datetime(2030, 1, 2, 12, tzinfo=timezone.utc).timestamp()


def iso(timestamp):
    return datetime.fromtimestamp(timestamp, timezone.utc).isoformat()


def fixture(now=NOW, remaining=.2, reset_hours=20, slope=.01):
    inventory = {key: {'provider': 'claude', 'email': key, 'status': 'active', 'unavailable': False}
                 for key in ('seat-a', 'seat-b')}
    obs = {}
    state = {'series': {}, 'archive': {}, 'latch': {}, 'surplus': {}, 'updated_at': now}
    for key, used, reset in (('seat-a', 1 - remaining, now + 80 * 3600),
                            ('seat-b', 1, now + reset_hours * 3600)):
        obs[key] = {'fetched': now, 'buckets': {'7d': (used, reset), '5h': (.2, now + 4 * 3600),
                                             '7d-fable': (.32, reset)}}
        # Exhausted seat is flat, live seat has 24h of continuous burn history.
        rate = slope if key == 'seat-a' else 0
        state['series'][key + '|7d'] = {'reset': reset,
            'pts': [[now + minute * 60, used + rate * minute / 60] for minute in range(-1440, 1, 5)]}
    return state, obs, inventory


def snapshot(obs, inventory, now=NOW):
    result = {'generated': iso(now), 'proxy_auths': list(inventory.values()), 'claude_usage': {}}
    for key, entry in obs.items():
        data = {}
        for bucket, field in (('7d', 'seven_day'), ('5h', 'five_hour')):
            if bucket in entry['buckets']:
                used, reset = entry['buckets'][bucket]
                data[field] = {'utilization': used * 100, 'resets_at': iso(reset)}
        result['claude_usage'][key] = {'ok': True, 'fetched_at': iso(entry['fetched']), 'data': data}
    return result


class ProjectionTests(unittest.TestCase):
    def test_burst_short_eta_warns_before_exhaustion(self):
        now = NOW
        reset = now + 48 * 3600
        # Slow daytime burn followed by a 3h burst; actual synthetic exhaustion
        # continues at 10pp/h. Long average would alert too late.
        pts = []
        for minute in range(-1440, 1, 5):
            hours = minute / 60
            used = .1 + (hours + 24) * .01 if hours <= -3 else .31 + (hours + 3) * .1
            pts.append([now + minute * 60, used])
        state, obs, inventory = fixture()
        state['series']['seat-a|7d'] = {'reset': reset, 'pts': pts}
        obs['seat-a']['buckets']['7d'] = (.61, reset)
        # Second seat remains available, so the bucket alert is WARN.
        obs['seat-b']['buckets']['7d'] = (.2, now + 100 * 3600)
        state['series']['seat-b|7d'] = {'reset': now + 100 * 3600,
            'pts': [[now + m * 60, .2] for m in range(-1440, 1, 5)]}
        _, result = seat.evaluate(state, obs, inventory, set(), now)
        item = result['accounts']['seat-a']
        actual_exhaustion = now + .39 / .1 * 3600
        self.assertLessEqual(item['eta']['3'], actual_exhaustion + 1)
        self.assertGreater(item['eta']['24'], item['eta']['3'] + 6 * 3600)
        message = result['scopes']['weekly']['message']
        self.assertEqual(result['scopes']['weekly']['status'], 'down')
        for text in ('WARN seat-a', '3h ETA', '6h ETA', '24h ETA', 'IST'):
            self.assertIn(text, message)

    def test_pool_includes_exhausted_seat_burn(self):
        state, obs, inventory = fixture(slope=.003)
        # A second seat was exhausted during the recent window; its demand must
        # not disappear from the pool estimate when traffic switches seats.
        state['series']['seat-b|7d']['pts'] = [[NOW + m * 60, 1 + .02 * m / 60]
                                             for m in range(-1440, 1, 5)]
        pool = seat.runway(state, obs, inventory, set(), NOW)
        self.assertTrue(pool['brake'])
        self.assertAlmostEqual(pool['burn_per_hour']['6'], .023)
        self.assertAlmostEqual(pool['runway_hours']['3'], .2 / .023)
        self.assertEqual(pool['next_reset'], obs['seat-b']['buckets']['7d'][1])

    def test_strict_brake_boundary_and_zero_burn(self):
        state, obs, inventory = fixture(slope=0)
        result = seat.runway(state, obs, inventory, set(), NOW)
        self.assertTrue(result['known'])
        self.assertFalse(result['brake'])
        with patch.object(seat, 'burn_rate', return_value=.005):
            # 1 - .8 is not exactly .2 in binary floating point.
            self.assertFalse(seat.runway(state, obs, inventory, set(), NOW)['brake'])
            obs['seat-a']['buckets']['7d'] = (.75, obs['seat-a']['buckets']['7d'][1])
            # Total burn .01 x 25h = .25, remaining .25. Equality must allow.
            obs['seat-b']['buckets']['7d'] = (1, NOW + 25 * 3600)
            state['series']['seat-b|7d']['reset'] = NOW + 25 * 3600
            self.assertFalse(seat.runway(state, obs, inventory, set(), NOW)['brake'])

    def test_effective_fable_is_min_and_exhausted_pool_is_zero(self):
        state, obs, inventory = fixture(remaining=.2)
        _, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertAlmostEqual(result['accounts']['seat-a']['effective_fable_pp'], 40)
        self.assertEqual(result['accounts']['seat-b']['effective_fable_pp'], 0)
        obs['seat-a']['buckets']['7d-fable'] = (.9, NOW + 80 * 3600)
        _, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertAlmostEqual(result['accounts']['seat-a']['effective_fable_pp'], 10)

    def test_surplus_hysteresis_per_account_and_reset(self):
        state, obs, inventory = fixture(remaining=.2, slope=0)
        for projection, expected in ((15, True), (12, True), (10, True), (9, False), (12, False), (16, True)):
            obs['seat-a']['buckets']['7d'] = (1 - projection / 100, NOW + 80 * 3600)
            with patch.object(seat, 'burn_rate', return_value=0):
                state, result = seat.evaluate(state, obs, inventory, set(), NOW)
            self.assertEqual(result['accounts']['seat-a']['surplus'], expected, projection)
            self.assertFalse(result['accounts']['seat-b']['surplus'])
        obs['seat-a']['buckets']['7d'] = (.88, NOW + 100 * 3600)
        with patch.object(seat, 'burn_rate', return_value=0):
            state, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertFalse(result['accounts']['seat-a']['surplus'])

    def test_surplus_41pp_unused_fixture(self):
        state, obs, inventory = fixture(remaining=.41, slope=0)
        obs['seat-a']['buckets']['7d'] = (.59, NOW + 3600)
        state['series']['seat-a|7d']['reset'] = NOW + 3600
        _, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertTrue(result['accounts']['seat-a']['surplus'])
        self.assertIn('projected 41.0pp left', result['scopes']['weekly']['message'])

    def test_five_hour_latch_survives_quiet_and_exhaustion_then_resets(self):
        state, obs, inventory = fixture()
        reset = NOW + 3600
        state['series']['seat-a|5h'] = {'reset': reset, 'pts': [[NOW - 1800, .4], [NOW - 900, .6], [NOW, .8]]}
        obs['seat-a']['buckets']['5h'] = (.8, reset)
        state, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertEqual(result['scopes']['5h']['status'], 'down')
        for minutes, used in ((5, .8), (20, .8), (30, 1)):
            now = NOW + minutes * 60
            obs['seat-a']['fetched'] = now
            obs['seat-a']['buckets']['5h'] = (used, reset)
            state, result = seat.evaluate(state, obs, inventory, set(), now)
            self.assertEqual(result['scopes']['5h']['status'], 'down')
        now = reset + 60
        obs['seat-a']['fetched'] = now
        obs['seat-a']['buckets']['5h'] = (.01, now + 5 * 3600)
        state, result = seat.evaluate(state, obs, inventory, set(), now)
        self.assertEqual(result['scopes']['5h']['status'], 'up')
        self.assertNotIn('seat-a|5h', state['latch'])

    def test_five_hour_solo_and_pooled_thresholds(self):
        state, obs, inventory = fixture()
        # 50% used, 50pp/h => dry in 1h; only 5min until reset after that.
        reset = NOW + 65 * 60
        state['series']['seat-a|5h'] = {'reset': reset, 'pts': [[NOW - 1800, .25], [NOW - 900, .375], [NOW, .5]]}
        obs['seat-a']['buckets']['5h'] = (.5, reset)
        obs['seat-b']['buckets']['7d'] = (.5, NOW + 48 * 3600)
        _, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertEqual(result['scopes']['5h']['status'], 'up')
        obs['seat-b']['buckets']['7d'] = (1, NOW + 48 * 3600)
        _, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertEqual(result['scopes']['5h']['status'], 'down')
        self.assertIn('CRIT', result['scopes']['5h']['message'])

    def test_five_hour_latch_survives_same_reset_meter_correction(self):
        state, obs, inventory = fixture()
        key = 'seat-a|5h'
        reset = NOW + 3600
        state['series'][key] = {'reset': reset, 'pts': [[NOW - 300, .8]]}
        state['latch'][key] = {'reset': reset, 'text': 'prior burst', 'quiet': 0, 'since': NOW - 600}
        obs['seat-a']['buckets']['5h'] = (.2, reset)
        state, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertEqual(result['scopes']['5h']['status'], 'down')
        self.assertIn(key, state['latch'])

    def test_effective_fable_prints_without_history(self):
        _, obs, inventory = fixture()
        _, result = seat.evaluate({}, obs, inventory, set(), NOW)
        self.assertIn('effective Fable 40.0pp', result['scopes']['weekly']['message'])
        self.assertIn('runway unknown', result['scopes']['weekly']['message'])

    def test_weekly_latches_on_exhaustion_and_clears_after_six_quiet_runs(self):
        state, obs, inventory = fixture(slope=0)
        key = 'seat-a|7d'
        state['latch'][key] = {'reset': state['series'][key]['reset'], 'text': 'prior burst', 'quiet': 0, 'since': NOW - 600}
        for n in range(6):
            state, _ = seat.evaluate(state, obs, inventory, set(), NOW)
            self.assertEqual(key in state['latch'], n < 5)
        state['latch'][key] = {'reset': state['series'][key]['reset'], 'text': 'prior burst', 'quiet': 0, 'since': NOW - 600}
        obs['seat-a']['buckets']['7d'] = (1, obs['seat-a']['buckets']['7d'][1])
        obs['seat-a']['fetched'] = NOW + 1
        state, _ = seat.evaluate(state, obs, inventory, set(), NOW + 1)
        self.assertIn(key, state['latch'])

    def test_reset_rollover_preserves_pool_burn_without_negative_delta(self):
        reset = NOW - 3600
        state, obs, inventory = fixture(slope=.01)
        key = 'seat-a|7d'
        state['series'][key] = {'reset': reset, 'pts': [[NOW + m * 60, .4 + .01 * (m / 60 + 24)]
                                                       for m in range(-1440, -60, 5)]}
        obs['seat-a']['fetched'] = reset + 60
        obs['seat-a']['buckets']['7d'] = (.0002, NOW + 7 * 86400)
        seat.ingest(state, obs, reset + 60)
        for minute in range(-55, 1, 5):
            obs['seat-a']['fetched'] = NOW + minute * 60
            obs['seat-a']['buckets']['7d'] = (.01 * (minute / 60 + 1), NOW + 7 * 86400)
            seat.ingest(state, obs, NOW + minute * 60)
        rate = seat.burn_rate(state, key, 24, NOW)
        self.assertIsNotNone(rate)
        self.assertAlmostEqual(rate, .01, delta=.0001)
        self.assertTrue(seat.runway(state, obs, inventory, set(), NOW)['known'])

    def test_unknown_gap_short_history_and_correction(self):
        for mode in ('gap', 'short', 'nan', 'drop', 'future', 'mismatch'):
            state, obs, inventory = fixture()
            series = state['series']['seat-a|7d']
            if mode == 'gap':
                series['pts'] = series['pts'][:100] + series['pts'][130:]
            elif mode == 'short':
                series['pts'] = series['pts'][-10:]
            elif mode == 'nan':
                series['pts'][-1][1] = float('nan')
            elif mode == 'drop':
                obs['seat-a']['buckets']['7d'] = (.01, obs['seat-a']['buckets']['7d'][1])
            elif mode == 'future':
                series['pts'][-1][0] = NOW + 300
            else:
                series['reset'] += 86400
            self.assertFalse(seat.runway(state, obs, inventory, set(), NOW)['known'], mode)

    def test_israel_timezone_in_summer_and_winter(self):
        self.assertIn('14:00 IST', seat.local_time(NOW))
        summer = datetime(2030, 7, 1, 12, tzinfo=timezone.utc).timestamp()
        self.assertIn('15:00 IDT', seat.local_time(summer))
        self.assertIsNone(seat.parse_iso('2030-01-01T00:00:00'))


class CliTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.now = time.time()
        self.state, self.obs, self.inventory = fixture(self.now, remaining=.15, slope=.02)
        self.config = {'snapshot': 'snapshot.json', 'state': 'state.json'}
        self.snap = snapshot(self.obs, self.inventory, self.now)
        self.write()

    def write(self):
        for name, data in (('config.json', self.config), ('snapshot.json', self.snap), ('state.json', self.state)):
            (self.directory / name).write_text(json.dumps(data))

    def run_cli(self, entry, payload=None, extra=(), env=None):
        environment = {k: v for k, v in os.environ.items() if k not in (
            'SEAT_BUDGET_CONFIG', 'SEAT_RUNWAY_OVERRIDE',
            'AI_BILLS_POOL_SIGNAL', 'AI_BILLS_TELEGRAM_BOT_TOKEN', 'AI_BILLS_TELEGRAM_CHAT_ID')}
        environment.update(env or {})
        return subprocess.run([sys.executable, str(ROOT / 'ops' / entry), '--config', str(self.directory / 'config.json'), *extra],
                              input=payload, text=True, capture_output=True, timeout=15, env=environment)

    def hook(self, tool='Agent', **kwargs):
        return self.run_cli('claude-runway-hook', json.dumps({'tool_name': tool, 'hook_event_name': 'PreToolUse'}), **kwargs)

    def assert_open(self, result):
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, '', result.stdout)

    def test_deny_agent_and_task_and_read_only(self):
        before = (self.directory / 'state.json').read_bytes()
        for name in ('Agent', 'Task'):
            result = self.hook(name)
            self.assertEqual(result.returncode, 0, result.stderr)
            output = json.loads(result.stdout)['hookSpecificOutput']
            self.assertEqual(output['permissionDecision'], 'deny')
            self.assertIn('queue this work or delegate to Codex', output['permissionDecisionReason'])
        self.assertEqual((self.directory / 'state.json').read_bytes(), before)
        self.assert_open(self.hook('Bash'))

    def test_allow_and_override(self):
        self.assert_open(self.hook(env={'SEAT_RUNWAY_OVERRIDE': '1'}))
        self.state, self.obs, self.inventory = fixture(self.now, remaining=.5, slope=.001)
        self.snap = snapshot(self.obs, self.inventory, self.now)
        self.write()
        self.assert_open(self.hook())

    def test_fail_open_missing_malformed_stale_nan_and_rollover(self):
        original_state, original_snap = copy.deepcopy(self.state), copy.deepcopy(self.snap)
        for case in ('missing_snapshot', 'missing_state', 'malformed', 'nan', 'stale_snapshot', 'stale_account',
                     'stale_history', 'old_samples', 'missing_bucket', 'missing_account', 'expired_reset',
                     'rollover', 'future_snapshot', 'future_history', 'null_usage', 'null_auth',
                     'bad_point', 'bad_archive', 'oversize'):
            with self.subTest(case=case):
                self.state, self.snap = copy.deepcopy(original_state), copy.deepcopy(original_snap)
                if case == 'stale_snapshot':
                    self.snap['generated'] = iso(self.now - 901)
                elif case == 'stale_account':
                    self.snap['claude_usage']['seat-a']['fetched_at'] = iso(self.now - 901)
                elif case == 'stale_history':
                    self.state['updated_at'] = self.now - 901
                elif case == 'old_samples':
                    self.state['series']['seat-a|7d']['pts'] = self.state['series']['seat-a|7d']['pts'][:-10]
                elif case == 'missing_bucket':
                    del self.snap['claude_usage']['seat-a']['data']['seven_day']
                elif case == 'missing_account':
                    del self.snap['claude_usage']['seat-b']
                elif case == 'expired_reset':
                    self.snap['claude_usage']['seat-a']['data']['seven_day']['resets_at'] = iso(self.now - 1)
                elif case == 'rollover':
                    self.snap['claude_usage']['seat-a']['data']['seven_day']['resets_at'] = iso(self.now + 7 * 86400)
                elif case == 'future_snapshot':
                    self.snap['generated'] = iso(self.now + 100)
                elif case == 'future_history':
                    self.state['series']['seat-a|7d']['pts'].append([self.now + 100, .9])
                elif case == 'bad_archive':
                    self.state['archive']['seat-a|7d'] = [None]
                elif case == 'nan':
                    self.snap['claude_usage']['seat-a']['data']['seven_day']['utilization'] = float('nan')
                elif case == 'null_usage':
                    self.snap['claude_usage'] = None
                elif case == 'null_auth':
                    self.snap['proxy_auths'] = None
                elif case == 'bad_point':
                    self.state['series']['seat-a|7d']['pts'][-1] = [self.now, None]
                self.write()
                if case == 'missing_snapshot':
                    (self.directory / 'snapshot.json').unlink()
                elif case == 'missing_state':
                    (self.directory / 'state.json').unlink()
                elif case == 'malformed':
                    (self.directory / 'state.json').write_text('{')
                elif case == 'oversize':
                    (self.directory / 'state.json').write_text(' ' * (seat.MAX_FILE + 1))
                self.assert_open(self.hook())

    def test_bad_hook_input_and_missing_config_fail_open(self):
        for payload in ('{', 'null', '[]', '{"tool_name":"Agent"' , ' ' * (64 * 1024 + 1)):
            self.assert_open(self.run_cli('claude-runway-hook', payload))
        (self.directory / 'config.json').unlink()
        self.assert_open(self.hook())

    def test_hook_deadline_bounds_unclosed_stdin(self):
        # Synchronize after interpreter/import startup: CPU contention before the
        # hook runs is not evidence that its input-read deadline failed.
        script = ('import sys; sys.path.insert(0, sys.argv.pop(1)); '
                  'from seat_budget import hook_main; '
                  'print("READY", flush=True); raise SystemExit(hook_main())')
        process = subprocess.Popen([sys.executable, '-c', script, str(ROOT / 'ops'), '--config', str(self.directory / 'config.json')],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                self.assertTrue(selector.select(timeout=15), 'interpreter did not become ready')
            self.assertEqual(process.stdout.readline(), b'READY\n')
            start = time.monotonic()
            process.wait(timeout=2)
            self.assertEqual(process.returncode, 0)
            self.assertLess(time.monotonic() - start, 1.8)
            self.assertEqual(process.stdout.read(), b'')
        finally:
            process.kill() if process.poll() is None else None
            process.stdin.close()
            process.stdout.close()
            process.stderr.close()

    def test_launcher_deadline_covers_slow_shared_module_import(self):
        launcher = self.directory / 'claude-runway-hook'
        launcher.write_bytes((ROOT / 'ops/claude-runway-hook').read_bytes())
        (self.directory / 'seat_budget.py').write_text('import time; time.sleep(5)\n')
        start = time.monotonic()
        result = subprocess.run([sys.executable, str(launcher)], text=True,
                                input='{"tool_name":"Agent"}', capture_output=True, timeout=3)
        self.assert_open(result)
        self.assertIn('startup deadline', result.stderr)
        self.assertLess(time.monotonic() - start, 2)

    def test_dry_run_no_write_and_blind_alert(self):
        before = (self.directory / 'state.json').read_bytes()
        result = self.run_cli('check-claude-fastburn', extra=('--dry-run', '--json'))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(json.loads(result.stdout)['pool']['brake'])
        self.assertEqual(before, (self.directory / 'state.json').read_bytes())
        (self.directory / 'snapshot.json').unlink()
        result = self.run_cli('check-claude-fastburn', extra=('--dry-run', '--json'))
        self.assertTrue(all(x['status'] == 'down' for x in json.loads(result.stdout)['scopes'].values()))

    def test_missing_five_hour_is_unavailable_without_erasing_weekly_budget(self):
        del self.snap['claude_usage']['seat-a']['data']['five_hour']
        self.write()
        result = self.run_cli('check-claude-fastburn', extra=('--dry-run', '--json'))
        result = json.loads(result.stdout)
        self.assertIn('source unavailable', result['scopes']['5h']['message'])
        self.assertEqual(result['scopes']['5h']['status'], 'up')
        self.assertTrue(result['pool']['brake'])

    def test_idle_five_hour_on_weekly_exhausted_seat_preserves_up_and_weekly_crit(self):
        # Real upstream shape: an unused rolling window has an explicit null
        # reset, including on a seat whose weekly allowance is exhausted.
        self.snap['claude_usage']['seat-b']['data']['five_hour'] = {
            'utilization': 0.0, 'resets_at': None}
        key = 'seat-b|5h'
        reset = self.now + 3600
        self.state['series'][key] = {'reset': reset, 'pts': [[self.now - 300, 1]]}
        self.state['latch'][key] = {'reset': reset, 'text': 'old window exhausted',
                                   'quiet': 0, 'since': self.now - 300}
        self.write()
        before = (self.directory / 'state.json').read_bytes()
        result = self.run_cli('check-claude-fastburn', extra=('--dry-run', '--json'))
        self.assertEqual(result.returncode, 0, result.stderr)
        verdict = json.loads(result.stdout)
        self.assertEqual(verdict['scopes']['5h']['status'], 'up')
        self.assertEqual(verdict['scopes']['weekly']['status'], 'down')
        self.assertIn('CRIT runway', verdict['scopes']['weekly']['message'])
        self.assertTrue(verdict['pool']['brake'])
        self.assertEqual(before, (self.directory / 'state.json').read_bytes())
        obs = seat.observations(self.snap, self.now + 1, self.inventory)
        state, _ = seat.evaluate(self.state, obs, self.inventory, set(), self.now)
        self.assertNotIn(key, state['series'])
        self.assertNotIn(key, state['latch'])
        # An idle seat with weekly allowance can serve; no fabricated reset.
        obs['seat-b']['buckets']['7d'] = (.5, self.now + 3600)
        self.assertIn('seat-b', seat.serving_accounts(self.inventory, obs, set()))
        self.assertEqual(obs['seat-b']['buckets']['5h'], (0, None))

    def test_invalid_five_hour_does_not_masquerade_as_idle(self):
        for bucket in ({'utilization': 1, 'resets_at': None},
                       {'utilization': False, 'resets_at': None},
                       {'utilization': 0},
                       {'utilization': 0, 'resets_at': 'invalid'},
                       {'utilization': 0, 'resets_at': iso(self.now - 1)}):
            with self.subTest(bucket=bucket):
                self.snap['claude_usage']['seat-b']['data']['five_hour'] = bucket
                obs = seat.observations(self.snap, self.now + 1, self.inventory)
                _, verdict = seat.evaluate(self.state, obs, self.inventory, set(), self.now)
                self.assertIn('source unavailable', verdict['scopes']['5h']['message'])
                self.assertFalse(verdict['scopes']['5h']['source_available'])

    def test_alert_persists_history_and_skips_unconfigured_push(self):
        result = self.run_cli('check-claude-fastburn', extra=('--json',))
        self.assertEqual(result.returncode, 0, result.stderr)
        state = json.loads((self.directory / 'state.json').read_text())
        self.assertGreaterEqual(state['updated_at'], self.now)
        self.assertIn('weekly: push skipped', result.stderr)

    def test_invalid_utilizations_never_become_budget(self):
        for value in (True, -1, 101, '50', None, float('inf')):
            with self.subTest(value=value):
                self.snap['claude_usage']['seat-a']['data']['seven_day']['utilization'] = value
                self.write()
                self.assert_open(self.hook())

    def test_aliases_not_double_counted(self):
        self.snap['claude_usage']['alias-a'] = self.snap['claude_usage']['seat-a']
        self.write()
        result = self.run_cli('check-claude-fastburn', extra=('--dry-run', '--json'))
        self.assertEqual(len(json.loads(result.stdout)['accounts']), 2)


if __name__ == '__main__':
    unittest.main()
