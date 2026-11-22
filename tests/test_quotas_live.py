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


if __name__ == '__main__':
    unittest.main()
