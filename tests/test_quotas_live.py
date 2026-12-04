"""Fixture-only tests for local quota publishing and targeted collector mode."""
import json
import os
import runpy
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MODULE = runpy.run_path(str(ROOT / 'collector' / 'ai-quotas-live'))
NOW = datetime(2026, 11, 22, tzinfo=timezone.utc)
RESET = (NOW + timedelta(hours=2)).isoformat()
SOON = (NOW + timedelta(hours=1)).isoformat()


def observation(data, at=NOW):
    return {'ok': True, 'fetched_at': at.isoformat(), 'data': data}


class QuotasLiveTests(unittest.TestCase):
    def test_projects_all_providers_without_adding_distinct_limits(self):
        snapshot = {
            'claude_usage': {
                'a': observation({'five_hour': {'utilization': 42, 'resets_at': RESET},
                                  'seven_day': {'utilization': 51, 'resets_at': RESET}}),
                'b': observation({'seven_day': {'utilization': 60, 'resets_at': RESET}}),
            },
            'codex_usage': {
                'a': observation({'rate_limit': {'primary_window': {'used_percent': 100, 'reset_at': RESET}}}),
                'b': observation({'rate_limit': {'secondary_window': {'used_percent': 100, 'reset_at': SOON}}}),
            },
            'antigravity_usage': {'a': observation({'groups': [
                {'key': 'argon', 'buckets': [{'remaining_percent': 0, 'resets_at': RESET}]},
                {'key': 'gemini', 'buckets': [{'remaining_percent': 80, 'resets_at': RESET}, {'remaining_percent': 72, 'resets_at': SOON}]},
                {'key': 'other', 'cooldown_until': SOON, 'buckets': [{'remaining_percent': 90, 'resets_at': RESET}]},
            ]})},
            'cursor_usage': {'a': observation({'currentPeriod': {'planUsage': {'totalPercentUsed': 35}, 'billingCycleEnd': RESET},
                                               'onDemand': {'enabled': True, 'used': 21, 'limit': 1000, 'private': 'discard'}})},
            'meta_usage': {'a': observation({'subs_usage': {'window': {'used_percent': 0, 'resets_at': RESET}}})},
            'xai_usage': {'a': observation({'current_period': {'end': RESET}, 'credit_usage_percent': 20})},
            'proxy_auths': [
                {'provider': 'opencode', 'status': 'active', 'cooldowns': [{'retry_at': RESET, 'reason': '429'}]},
                {'type': 'ollama', 'status': 'active', 'cooldowns': [{'retry_at': SOON, 'reason': 'capacity'}]},
                {'type': 'ollama', 'status': 'active', 'cooldowns': [{'retry_at': RESET, 'model_key': 'model-a'}]},
            ],
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'quotas.json'
            MODULE['publish'](path, snapshot, now=NOW)
            result = json.loads(path.read_text())
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(result['schema_version'], 1)
        self.assertEqual(result['generated_at'], NOW.isoformat())
        providers = result['providers']
        self.assertEqual(set(providers), set(MODULE['PROVIDERS']))
        self.assertEqual(providers['claude']['remaining_fraction'], 0.49)
        self.assertEqual(providers['claude']['max_age_seconds'], 600)
        self.assertEqual(providers['claude']['observed_at'], NOW.isoformat())
        self.assertEqual(providers['codex']['status'], 'exhausted')
        self.assertEqual(providers['codex']['reset_at'], SOON)
        self.assertEqual(providers['antigravity']['remaining_fraction'], 0.72)
        self.assertEqual(providers['antigravity']['groups']['argon']['status'], 'exhausted')
        self.assertEqual(providers['antigravity']['groups']['other']['status'], 'cooldown')
        self.assertEqual(providers['cursor']['remaining_fraction'], 0.65)
        self.assertEqual(providers['cursor']['on_demand'], {'a': {'enabled': True, 'used': 21, 'limit': 1000}})
        self.assertEqual(providers['meta']['remaining_fraction'], 1.0)
        self.assertEqual(providers['xai']['remaining_fraction'], 0.8)
        self.assertEqual(providers['opencode']['status'], 'cooldown')
        self.assertEqual(providers['opencode']['reset_at'], RESET)
        self.assertEqual(providers['ollama']['status'], 'ok')
        self.assertIsNone(providers['ollama']['remaining_fraction'])

    def test_codex_reset_credits_deduplicate_aliases_and_skip_stale_details(self):
        credit = {'id': 'credit', 'status': 'available', 'expires_at': RESET}
        data = {'rate_limit_reset_credits_detail': {'available_count': 1, 'credits': [credit]}}
        stale = {'rate_limit_reset_credits_detail': {'available_count': 1, 'credits': [{'id': 'stale'}]}}
        snapshot = {'codex_usage': {
            'account': observation(data), 'alias': observation(data),
            'stale': observation(stale, NOW - timedelta(minutes=11)),
        }}
        result = MODULE['provider_quota']('codex', snapshot, NOW)
        self.assertEqual(result['reset_credits'], [credit])
        self.assertNotIn('reset_credits', MODULE['provider_quota']('codex', {}, NOW))

    def test_stale_or_absent_evidence_is_unknown(self):
        snapshot = {'claude_usage': {'a': observation({'five_hour': {'utilization': 100, 'resets_at': RESET}},
                                                    NOW - timedelta(minutes=11))}}
        providers = [MODULE['provider_quota'](name, snapshot, NOW) for name in ('claude', 'ollama')]
        for provider in providers:
            self.assertEqual(provider['status'], 'unknown')
            self.assertIsNone(provider['remaining_fraction'])

    def test_targeted_refresh_runs_only_requested_probe_and_preserves_other_providers(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            log = root / 'commands'
            path = root / 'quotas.json'
            cursor = root / 'cursor.json'
            now = datetime.now(timezone.utc)
            cursor.write_text(json.dumps({'a': observation({'currentPeriod': {'planUsage': {'totalPercentUsed': 25}}}, now)}))
            for name, body in {
                'uv': ('printf "%s\\n" "${6##*/}" >> "$TEST_LOG"\n'
                       'case "${6##*/}" in ai-codex-quotas) printf "%s\\n" "$CODEX_FIXTURE";;\n'
                       'ai-quotas-live) shift 5; exec python3 "$@";; *) exit 9;; esac'),
                'curl': 'printf "%s\\n" curl >> "$TEST_LOG"; exit 9',
                'infisical': 'printf "%s\\n" infisical >> "$TEST_LOG"; exit 9',
            }.items():
                command = root / name
                command.write_text('#!/usr/bin/env bash\n' + body + '\n')
                command.chmod(0o700)
            env = {
                'PATH': f'{root}:{os.defpath}', 'TEST_LOG': str(log), 'TMPDIR': tmp,
                'AI_USAGE_KEYS_FILE': str(root / 'missing'), 'AI_BILLS_CLIPROXY_AUTH_DIR': tmp,
                'AI_BILLS_QUOTAS_LIVE_PATH': str(path), 'AI_BILLS_CURSOR_USAGE_FILE': str(cursor),
                'CODEX_FIXTURE': json.dumps({'a': observation({'rate_limit': {'primary_window': {'used_percent': 31}}}, now)}),
            }
            command = ['bash', str(ROOT / 'collector' / 'ai-bill-collect.sh'), '--provider']
            subprocess.run([*command, 'codex'], env=env, check=True, capture_output=True, text=True)
            codex = json.loads(path.read_text())['providers']['codex']
            self.assertEqual(codex['remaining_fraction'], 0.69)
            subprocess.run([*command, 'cursor'], env=env, check=True, capture_output=True, text=True)
            providers = json.loads(path.read_text())['providers']
            self.assertEqual(providers['codex'], codex)
            self.assertEqual(providers['cursor']['remaining_fraction'], 0.75)
            self.assertEqual(log.read_text().splitlines(), ['ai-codex-quotas', 'ai-quotas-live', 'ai-quotas-live'])
            result = subprocess.run([*command, 'unknown'], env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 2)


HOUR, WEEK = 3600, 7 * 86400
LATER = (NOW + timedelta(days=3)).isoformat()
PAST = (NOW - timedelta(minutes=1)).isoformat()


def window(key, fraction, resets_at, seconds, status=None, observed=NOW):
    return {'key': key, 'remaining_fraction': fraction, 'resets_at': resets_at, 'window_seconds': seconds,
            'status': status or ('ok' if fraction else 'exhausted' if fraction == 0 else 'unknown'),
            'observed_at': observed.isoformat()}


def bucket(name, fraction, resets_at, **extra):
    return {'window': name, 'remaining_fraction': fraction, 'resets_at': resets_at, **extra}


class QuotasLiveWindowTests(unittest.TestCase):
    def test_antigravity_keeps_every_window_per_group_and_account(self):
        snapshot = {'antigravity_usage': {
            'a': observation({'groups': [
                {'key': 'gemini', 'buckets': [bucket('5h', 0.3, SOON), bucket('weekly', 0.6, LATER)]},
                {'key': 'claude_gpt', 'buckets': [bucket('weekly', 0.5, LATER), bucket('5h', 1.0, None)]},
            ]}),
            'b': observation({'groups': [
                {'key': 'gemini', 'buckets': [bucket('5h', 0.9, SOON), bucket('weekly', 0.2, RESET)]},
            ]}),
        }}
        result = MODULE['provider_quota']('antigravity', snapshot, NOW)
        gemini = result['groups']['gemini']
        # The scalar summary keeps its meaning: the best usable account's limiting window.
        self.assertEqual(gemini['remaining_fraction'], 0.3)
        self.assertEqual(gemini['reset_at'], SOON)
        # The weekly window is published even where the 5h window binds, at the least available account.
        self.assertEqual(gemini['windows'], [window('5h', 0.3, SOON, 5 * HOUR), window('7d', 0.2, RESET, WEEK)])
        self.assertEqual(result['groups']['claude_gpt']['windows'],
                         [window('7d', 0.5, LATER, WEEK), window('5h', 1.0, None, 5 * HOUR)])
        account = result['accounts'][0]
        self.assertEqual(account['eligible'], True)
        self.assertEqual(account['eligibility'], 'usable')
        self.assertEqual([(w['key'], w['group']) for w in account['windows']],
                         [('gemini/5h', 'gemini'), ('gemini/7d', 'gemini'),
                          ('claude_gpt/7d', 'claude_gpt'), ('claude_gpt/5h', 'claude_gpt')])
        # Provider windows never mix groups: each group's windows under a group-qualified key.
        provider = {w['key']: w for w in result['windows']}
        self.assertEqual(set(provider), {'gemini/5h', 'gemini/7d', 'claude_gpt/7d', 'claude_gpt/5h'})
        self.assertEqual(provider['gemini/7d'], {**window('7d', 0.2, RESET, WEEK), 'key': 'gemini/7d', 'group': 'gemini'})

    def test_antigravity_cooldown_is_a_window_with_its_retry_time(self):
        snapshot = {'antigravity_usage': {'a': observation({'groups': [
            {'key': 'gemini', 'buckets': [bucket('5h', 0.0, SOON, cooldown_until=SOON), bucket('weekly', 0.4, LATER)]},
            {'key': 'argon', 'cooldown_until': RESET, 'buckets': [bucket('weekly', 0.9, LATER)]},
        ]})}}
        result = MODULE['provider_quota']('antigravity', snapshot, NOW)
        self.assertEqual(result['groups']['gemini']['status'], 'cooldown')
        self.assertEqual(result['groups']['gemini']['windows'],
                         [window('5h', 0, SOON, 5 * HOUR, 'cooldown'), window('7d', 0.4, LATER, WEEK)])
        self.assertEqual(result['groups']['argon']['windows'],
                         [window('7d', 0.9, LATER, WEEK), window('cooldown', 0, RESET, None, 'cooldown')])

    def test_claude_windows_carry_durations_and_scoped_limits_without_changing_the_summary(self):
        data = {'five_hour': {'utilization': 42, 'resets_at': SOON}, 'seven_day': {'utilization': 51, 'resets_at': LATER},
                'limits': [{'kind': 'weekly_all', 'percent': 51, 'resets_at': LATER},
                           {'kind': 'weekly_scoped', 'percent': 100, 'resets_at': RESET, 'observed_at': PAST,
                            'scope': {'model': {'id': None, 'display_name': 'Fable'}}}]}
        result = MODULE['provider_quota']('claude', {'claude_usage': {'a': observation(data)}}, NOW)
        self.assertEqual(result['remaining_fraction'], 0.49)
        self.assertEqual(result['status'], 'ok')
        scoped = {**window('7d:fable', 0.0, RESET, WEEK, observed=NOW - timedelta(minutes=1)), 'scope': 'model', 'model': 'Fable'}
        expected = [window('5h', 0.58, SOON, 5 * HOUR), window('7d', 0.49, LATER, WEEK), scoped]
        self.assertEqual(result['accounts'][0]['windows'], expected)
        self.assertEqual(result['windows'], expected)

    def test_codex_window_keys_follow_reported_durations(self):
        snapshot = {'codex_usage': {
            'a': observation({'rate_limit': {
                'primary_window': {'used_percent': 20, 'reset_at': SOON, 'limit_window_seconds': 5 * HOUR},
                'secondary_window': {'used_percent': 40, 'reset_at': LATER, 'limit_window_seconds': WEEK}}}),
            # Some plans report only a weekly window, in the primary slot.
            'b': observation({'rate_limit': {'primary_window': {'used_percent': 70, 'reset_at': RESET, 'limit_window_seconds': WEEK}}}),
            'c': observation({'rate_limit': {'primary_window': {'used_percent': 10, 'reset_at': RESET}}}),
        }}
        result = MODULE['provider_quota']('codex', snapshot, NOW)
        self.assertEqual(result['accounts'][1]['windows'], [window('7d', 0.3, RESET, WEEK)])
        self.assertEqual(result['accounts'][2]['windows'], [window('primary', 0.9, RESET, None)])
        self.assertEqual(result['windows'], [window('5h', 0.8, SOON, 5 * HOUR), window('7d', 0.3, RESET, WEEK),
                                             window('primary', 0.9, RESET, None)])
        self.assertEqual(result['remaining_fraction'], 0.9)

    def test_unknown_window_stays_unknown_in_the_pool(self):
        snapshot = {'claude_usage': {
            'a': observation({'five_hour': {'utilization': 10, 'resets_at': PAST}, 'seven_day': {'utilization': 50, 'resets_at': LATER}}),
            'b': observation({'five_hour': {'utilization': 20, 'resets_at': SOON}}),
        }}
        result = MODULE['provider_quota']('claude', snapshot, NOW)
        # A reset that has passed is not a renewal: the window is unknown until observed again.
        self.assertEqual(result['accounts'][0]['windows'][0], window('5h', None, None, 5 * HOUR))
        self.assertEqual(result['windows'], [window('5h', None, None, 5 * HOUR), window('7d', 0.5, LATER, WEEK)])

    def test_blocked_and_stale_accounts(self):
        snapshot = {'codex_usage': {
            'a': observation({'rate_limit': {'primary_window': {'used_percent': 100, 'reset_at': RESET, 'limit_window_seconds': WEEK}}}),
            'b': observation({'rate_limit': {'primary_window': {'used_percent': 100, 'reset_at': SOON, 'limit_window_seconds': 5 * HOUR},
                                             'secondary_window': {'used_percent': 30, 'reset_at': LATER, 'limit_window_seconds': WEEK}}}),
        }}
        result = MODULE['provider_quota']('codex', snapshot, NOW)
        self.assertEqual(result['status'], 'exhausted')
        self.assertEqual(result['reset_at'], SOON)
        # With every account blocked, the windows are those of the account that recovers first.
        self.assertEqual(result['windows'], [window('5h', 0.0, SOON, 5 * HOUR), window('7d', 0.7, LATER, WEEK)])
        self.assertEqual([(a['eligible'], a['eligibility']) for a in result['accounts']],
                         [(False, 'exhausted'), (False, 'exhausted')])
        stale = {'codex_usage': {'a': observation({'rate_limit': {'primary_window': {'used_percent': 1}}}, NOW - timedelta(minutes=11))}}
        result = MODULE['provider_quota']('codex', stale, NOW)
        self.assertEqual((result['windows'], result['accounts'][0]['windows']), ([], []))
        self.assertEqual((result['accounts'][0]['eligible'], result['accounts'][0]['eligibility']), (None, 'unknown'))

    def test_period_windows_of_other_providers(self):
        start = (NOW - timedelta(days=4)).isoformat()
        cycle_end = (NOW + timedelta(days=26)).isoformat()
        snapshot = {
            'xai_usage': {'a': observation({'credit_usage_percent': 20, 'current_period': {
                'type': 'USAGE_PERIOD_TYPE_WEEKLY', 'start': start, 'end': LATER}})},
            'cursor_usage': {'a': observation({'currentPeriod': {'planUsage': {'totalPercentUsed': 35},
                                                                 'billingCycleStart': start, 'billingCycleEnd': cycle_end}})},
            'meta_usage': {'a': observation({'subs_usage': {
                'window': {'used_percent': 10, 'resets_at': SOON, 'window_duration_mins': 300},
                'weekly': {'used_percent': 30, 'resets_at': LATER}}})},
            'proxy_auths': [{'provider': 'ollama', 'status': 'active', 'cooldowns': [{'retry_at': SOON, 'reason': '429'}]},
                            {'provider': 'opencode', 'status': 'active'}],
        }
        quota = lambda name: MODULE['provider_quota'](name, snapshot, NOW)
        self.assertEqual(quota('xai')['windows'], [window('7d', 0.8, LATER, WEEK)])
        self.assertEqual(quota('cursor')['windows'], [window('billing_cycle', 0.65, cycle_end, 30 * 86400)])
        self.assertEqual(quota('meta')['windows'], [window('5h', 0.9, SOON, 5 * HOUR), window('7d', 0.7, LATER, WEEK)])
        self.assertEqual(quota('ollama')['windows'], [window('cooldown', 0, SOON, None, 'cooldown')])
        self.assertEqual(quota('opencode')['windows'], [])

    def test_published_feed_keeps_scalar_fields(self):
        snapshot = {'claude_usage': {'a': observation({'five_hour': {'utilization': 42, 'resets_at': RESET}})}}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'quotas.json'
            MODULE['publish'](path, snapshot, now=NOW)
            claude = json.loads(path.read_text())['providers']['claude']
        for key in ('remaining_fraction', 'status', 'reset_at', 'observed_at', 'max_age_seconds', 'accounts', 'windows'):
            self.assertIn(key, claude)
        self.assertEqual(claude['windows'], [window('5h', 0.58, RESET, 5 * HOUR)])


if __name__ == '__main__':
    unittest.main()
