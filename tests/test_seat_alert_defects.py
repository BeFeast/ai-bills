"""Regression fixtures for alert policy; no production evidence or network calls."""
import copy
from contextlib import contextmanager
import io
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from test_seat_budget import NOW, fixture, seat


class AlertRegressionTests(unittest.TestCase):
    def healthy(self):
        state, obs, inventory = fixture(slope=0)
        reset = NOW + 80 * 3600
        obs['seat-b']['buckets']['7d'] = (.2, reset)
        state['series']['seat-b|7d'] = {'reset': reset,
            'pts': [[NOW + m * 60, .2] for m in range(-1440, 1, 5)]}
        return state, obs, inventory

    def test_single_weekly_exhaustion_stays_up_and_latched_until_reset(self):
        state, obs, inventory = self.healthy()
        key = 'seat-a|7d'
        reset = obs['seat-a']['buckets']['7d'][1]
        state['latch'][key] = {'reset': reset, 'since': NOW - 600, 'quiet': 0, 'text': 'prior burst'}
        state, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertEqual(result['scopes']['weekly']['status'], 'up')
        self.assertIn('WARN seat-a', result['scopes']['weekly']['message'])
        for minutes in (5, 10, 45, 600):
            now = NOW + minutes * 60
            for entry in obs.values():
                entry['fetched'] = now
            obs['seat-a']['buckets']['7d'] = (1, reset)
            state, result = seat.evaluate(state, obs, inventory, set(), now)
            self.assertEqual(result['scopes']['weekly']['status'], 'up')
            self.assertIn('CRIT seat-a: 7d 100% exhausted', result['scopes']['weekly']['message'])
            self.assertIn(key, state['latch'])
        # A new window clears the exhausted latch even without useful burn history.
        now = reset + 1
        for entry in obs.values():
            entry['fetched'] = now
            entry['buckets']['7d'] = (.01, now + 7 * 86400)
            entry['buckets']['5h'] = (0, None)
            entry['buckets'].pop('7d-fable')
        state, result = seat.evaluate(state, obs, inventory, set(), now)
        self.assertNotIn(key, state['latch'])
        self.assertEqual(result['scopes']['weekly']['status'], 'up')

    def test_cold_start_single_weekly_or_scoped_exhaustion_stays_up(self):
        for bucket in ('7d', '7d-fable'):
            _, obs, inventory = self.healthy()
            obs['seat-a']['buckets'][bucket] = (1, NOW + 3600)
            state, result = seat.evaluate({}, obs, inventory, set(), NOW)
            self.assertIn('seat-a|' + bucket, state['latch'])
            self.assertEqual(result['scopes']['weekly']['status'], 'up')
            self.assertIn(f'CRIT seat-a: {bucket} 100% exhausted', result['scopes']['weekly']['message'])

    def test_all_canonical_weekly_accounts_exhausted_is_down_without_history(self):
        for count in (1, 2, 3):
            inventory = {f'seat-{n}': {'status': 'active'} for n in range(count)}
            obs = {account: {'fetched': NOW, 'buckets': {'7d': (1, NOW + 3600)}}
                   for account in inventory}
            state, result = seat.evaluate({}, obs, inventory, set(), NOW)
            self.assertFalse(result['pool']['known'])
            self.assertFalse(result['pool']['brake'])
            self.assertEqual(result['scopes']['weekly']['status'], 'down')
            self.assertTrue(all(account + '|7d' in state['latch'] for account in inventory))
            if count > 1:
                obs['seat-0']['buckets']['7d'] = (.99, NOW + 3600)
                _, result = seat.evaluate({}, obs, inventory, set(), NOW)
                self.assertEqual(result['scopes']['weekly']['status'], 'up')

    def test_both_fable_buckets_exhausted_alone_stay_up(self):
        state, obs, inventory = self.healthy()
        for entry in obs.values():
            entry['buckets']['7d-fable'] = (1, NOW + 3600)
        state, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertFalse(result['pool']['brake'])
        self.assertEqual(result['scopes']['weekly']['status'], 'up')
        for account in inventory:
            self.assertIn(f'CRIT {account}: 7d-fable 100% exhausted', result['scopes']['weekly']['message'])
            self.assertIn(account + '|7d-fable', state['latch'])
            self.assertFalse(result['accounts'][account]['surplus'])

    def test_pool_runway_crit_is_down_even_without_any_exhausted_account(self):
        state, obs, inventory = fixture(remaining=.1, slope=.02, reset_hours=20)
        obs['seat-b']['buckets']['7d'] = (.99, NOW + 20 * 3600)
        for point in state['series']['seat-b|7d']['pts']:
            point[1] = .99
        _, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertTrue(result['pool']['brake'])
        self.assertEqual(result['scopes']['weekly']['status'], 'down')
        self.assertIn('CRIT runway:', result['scopes']['weekly']['message'])
        self.assertNotIn('100% exhausted', result['scopes']['weekly']['message'])

    def test_surplus_suppressed_only_for_alerted_account_including_5h(self):
        for bucket in ('7d', '7d-fable', '5h'):
            state, obs, inventory = self.healthy()
            reset = obs['seat-a']['buckets'][bucket][1]
            state['latch']['seat-a|' + bucket] = {'reset': reset, 'since': NOW - 300, 'quiet': 0, 'text': 'burst'}
            state['surplus']['seat-a'] = {'reset': obs['seat-a']['buckets']['7d'][1], 'active': True}
            state, result = seat.evaluate(state, obs, inventory, set(), NOW)
            self.assertFalse(result['accounts']['seat-a']['surplus'])
            self.assertFalse(state['surplus']['seat-a']['active'])
            self.assertNotIn('SURPLUS seat-a', result['scopes']['weekly']['message'])
            self.assertIn('SURPLUS seat-b', result['scopes']['weekly']['message'])

    def test_missing_5h_never_erases_other_account_alert(self):
        state, obs, inventory = self.healthy()
        del obs['seat-b']['buckets']['5h']
        reset = NOW + 3600
        obs['seat-a']['buckets']['5h'] = (1, reset)
        _, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertEqual(result['scopes']['5h']['status'], 'down')
        self.assertIn('source unavailable: seat-b', result['scopes']['5h']['message'])
        self.assertIn('seat-a: 5h 100% exhausted', result['scopes']['5h']['message'])
        self.assertFalse(result['scopes']['5h']['source_available'])

    def test_both_null_5h_sources_are_not_idle_or_exhausted(self):
        state, obs, inventory = self.healthy()
        for entry in obs.values():
            del entry['buckets']['5h']
        _, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertEqual(result['scopes']['5h']['status'], 'up')
        self.assertFalse(result['scopes']['5h']['source_available'])
        self.assertIn('quota unknown', result['scopes']['5h']['message'])
        self.assertEqual(seat.serving_accounts(inventory, obs, set()), set())

    def test_fired_5h_latch_survives_own_source_outage_but_not_reset_or_idle(self):
        state, obs, inventory = self.healthy()
        reset = NOW + 3600
        key = 'seat-a|5h'
        state['series'][key] = {'reset': reset, 'pts': [[NOW - 1800, .4], [NOW - 900, .6], [NOW, .8]]}
        obs['seat-a']['buckets']['5h'] = (.8, reset)
        state, result = seat.evaluate(state, obs, inventory, set(), NOW)
        self.assertEqual(result['scopes']['5h']['status'], 'down')
        del obs['seat-a']['buckets']['5h']
        state, result = seat.evaluate(state, obs, inventory, set(), NOW + 300)
        self.assertEqual(result['scopes']['5h']['status'], 'down')
        self.assertIn('source unavailable: seat-a', result['scopes']['5h']['message'])
        self.assertIn('retained until reset', result['scopes']['5h']['message'])
        self.assertFalse(result['accounts']['seat-a']['surplus'])
        _, result = seat.evaluate(state, obs, inventory, set(), reset + 1)
        self.assertEqual(result['scopes']['5h']['status'], 'up')
        obs['seat-a']['buckets']['5h'] = (0, None)
        state, result = seat.evaluate(state, obs, inventory, set(), NOW + 600)
        self.assertEqual(result['scopes']['5h']['status'], 'up')
        self.assertNotIn(key, state['latch'])

    def test_alert_recovers_contiguous_suffix_but_k1_remains_strict(self):
        for gap in (1200.4, 3600):
            state, obs, inventory = fixture(slope=.01)
            for series in state['series'].values():
                # Last discontinuity is exactly 6h before now; new observations
                # suffice for the documented warm-up, without bridging the gap.
                used = series['pts'][-1][1]
                series['pts'] = [[NOW - 6 * 3600 - gap - 300, used - .2],
                                 [NOW - 6 * 3600 - gap, used - .19]] + [
                    [NOW + m * 60, used + .01 * m / 60] for m in range(-360, 1, 5)]
            raw_before = copy.deepcopy(state)
            self.assertIsNone(seat.burn_rate(state, 'seat-a|7d', 24, NOW))
            self.assertAlmostEqual(seat.burn_rate(state, 'seat-a|7d', 24, NOW, recover=True), .01)
            self.assertFalse(seat.runway(state, obs, inventory, set(), NOW)['known'])
            _, result = seat.evaluate(state, obs, inventory, set(), NOW)
            self.assertTrue(result['pool']['known'])
            self.assertEqual(state, raw_before)
            self.assertIsNone(seat.burn_rate(state, 'seat-a|7d', 24, NOW - 1, recover=True))

    def test_bad_reset_transition_does_not_poison_alert_forever(self):
        state, obs, inventory = fixture(slope=.01)
        key = 'seat-a|7d'
        series = state['series'][key]
        old = {'reset': NOW + 3600, 'pts': series['pts'][:-73]}
        state['archive'][key] = [old]
        series['pts'] = series['pts'][-73:]
        self.assertIsNone(seat.burn_rate(state, key, 24, NOW))
        self.assertAlmostEqual(seat.burn_rate(state, key, 24, NOW, recover=True), .01)

    def test_push_deadline_covers_dns_response_and_token_read_without_network(self):
        original_deadline = seat.deadline
        with tempfile.TemporaryDirectory() as directory:
            token = Path(directory) / 'token'
            token.write_text('synthetic-token')
            config = {'push_base': 'https://example.invalid/push', 'push_token_5h': str(token)}
            for phase in ('dns', 'read', 'token'):
                def delay(*args, **kwargs):
                    time.sleep(.5)
                response = unittest.mock.MagicMock()
                response.__enter__.return_value = response
                response.read.side_effect = delay if phase == 'read' else None
                with patch.object(seat, 'deadline', side_effect=lambda seconds: original_deadline(.05)), \
                     patch.object(seat.urllib.request, 'urlopen', side_effect=delay if phase == 'dns' else None,
                                  return_value=response), \
                     patch.object(Path, 'read_text', side_effect=delay if phase == 'token' else None,
                                  return_value='synthetic-token'):
                    started = time.monotonic()
                    with self.assertRaisesRegex(ValueError, '^5h push failed$'):
                        seat.push(config, '5h', {'status': 'up', 'message': 'fixture'})
                    self.assertLess(time.monotonic() - started, .4)

    def test_assessment_timeout_preserves_state_and_still_attempts_both_pushes(self):
        with patch.object(seat, 'load_config', return_value={'state': 'unused'}), \
             patch.object(seat, 'alert_assessment', side_effect=TimeoutError), \
             patch.object(seat, 'save_state') as save, patch.object(seat, 'push') as push, \
             patch('sys.stdout', new_callable=io.StringIO):
            self.assertEqual(seat.alert_main(['--config', 'fixture']), 0)
            save.assert_not_called()
            self.assertEqual([call.args[1] for call in push.call_args_list], ['5h', 'weekly'])

    def test_history_read_deadline_never_becomes_a_cold_start(self):
        original_deadline = seat.deadline
        _, obs, inventory = self.healthy()
        with patch.object(seat, 'deadline', side_effect=lambda seconds: original_deadline(.05)), \
             patch.object(seat, 'inspect_snapshot', return_value=(inventory, obs, set())), \
             patch.object(seat, 'read_json', side_effect=lambda path: time.sleep(.5)), \
             patch.object(seat, 'evaluate') as evaluate:
            started = time.monotonic()
            with self.assertRaises(TimeoutError):
                seat.alert_assessment({'state': 'fixture'}, NOW)
            evaluate.assert_not_called()
            self.assertLess(time.monotonic() - started, .4)


if __name__ == '__main__':
    unittest.main()
