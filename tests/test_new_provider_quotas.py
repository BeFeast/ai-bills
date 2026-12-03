import hashlib
import importlib.machinery
import importlib.util
import io
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.error import HTTPError


def load_script(name, filename):
    path = Path(__file__).parents[1] / 'collector' / filename
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module


antigravity_mod = load_script('antigravity_quotas', 'ai-antigravity-quotas')
meta_mod = load_script('meta_quotas', 'ai-meta-quotas')
xai_mod = load_script('xai_quotas', 'ai-xai-quotas')
projection_mod = load_script('quota_projection', 'ai-quota-projection')

NOW = datetime(2026, 11, 21, 14, 0, 0, tzinfo=timezone.utc)
MGMT_URL = 'http://127.0.0.1:23020/v0/management'


def fake_response(obj):
    return io.BytesIO(json.dumps(obj).encode('utf-8'))


class AntigravityCollectorTests(unittest.TestCase):
    def test_three_groups_and_active_argon_cooldown_merge(self):
        with tempfile.TemporaryDirectory() as directory:
            auth_dir = Path(directory) / 'auths'
            auth_dir.mkdir()
            (auth_dir / 'antigravity-user@example.invalid.json').write_text(json.dumps({
                'type': 'antigravity',
                'email': 'user@example.invalid',
                'project_id': 'synthetic-project',
                'access_token': 'ya29.synthetic-never-leak',
            }))
            auth_files = Path(directory) / 'auth-files.json'
            auth_files.write_text(json.dumps({'files': [{
                'name': 'antigravity-user@example.invalid.json',
                'type': 'antigravity',
                'email': 'user@example.invalid',
                'auth_index': 'ag-idx-1',
                'status': 'active',
                'cooldowns': [
                    {'scope': 'model', 'model_key': 'gemini-4-argon-high', 'retry_at': '2026-11-23T18:00:00Z', 'reason': 'quota'},
                    {'scope': 'model', 'model_key': 'gemini-4-argon-old', 'retry_at': '2026-11-20T00:00:00Z', 'reason': 'quota'},
                ],
            }]}))

            upstream = {
                'groups': [
                    {
                        'displayName': 'Gemini Models',
                        'description': 'Gemini 4 Neon, Gemini 3.8 Flash',
                        'buckets': [
                            {'bucketId': 'gemini-weekly', 'displayName': 'Weekly Limit Remaining', 'window': 'weekly', 'resetTime': '2026-11-28T09:07:24Z', 'remainingFraction': 0.9384},
                            {'bucketId': 'gemini-5h', 'displayName': 'Five Hour Limit Remaining', 'window': '5h', 'resetTime': '2026-11-21T16:07:24Z', 'remainingFraction': 0.7844},
                        ],
                    },
                    {
                        'displayName': 'Claude & GPT Models',
                        'buckets': [
                            {'bucketId': '3p-weekly', 'window': 'weekly', 'resetTime': '2026-11-26T17:02:21Z', 'remainingFraction': 1.0},
                            {'bucketId': '3p-5h', 'window': '5h', 'resetTime': '2026-11-21T19:00:00Z', 'remainingFraction': 1.0},
                        ],
                    },
                    {
                        'displayName': 'Gemini 4 Argon',
                        'buckets': [
                            {'bucketId': 'argon-weekly', 'window': 'weekly', 'resetTime': '2026-11-26T00:00:00Z', 'remainingFraction': 0.4},
                        ],
                    },
                ],
            }

            calls = []

            def open_url(req, timeout):
                calls.append(json.loads(req.data.decode()))
                self.assertEqual(req.headers['X-api-key'], 'synthetic-client-key')
                self.assertEqual(req.headers['X-management-key'], 'synthetic-mgmt-key')
                self.assertEqual(calls[-1]['header']['User-Agent'], antigravity_mod.USER_AGENT)
                self.assertEqual(calls[-1]['data'], '{"project": "synthetic-project"}')
                return fake_response({'status_code': 200, 'body': json.dumps(upstream)})

            result = antigravity_mod.collect(
                auth_dir,
                mgmt_url=MGMT_URL,
                mgmt_key='synthetic-mgmt-key',
                client_key='synthetic-client-key',
                auth_files_path=auth_files,
                open_url=open_url,
                sleep=lambda _: None,
                now=NOW,
            )

            self.assertEqual(len(calls), 1)
            entry = result['user@example.invalid']
            self.assertTrue(entry['ok'])
            self.assertEqual(entry['source'], 'direct')
            groups = {g['key']: g for g in entry['data']['groups']}
            self.assertEqual(set(groups.keys()), {'gemini', 'claude_gpt', 'argon'})
            gemini_buckets = {b['window']: b for b in groups['gemini']['buckets']}
            self.assertAlmostEqual(gemini_buckets['weekly']['remaining_percent'], 93.84)
            self.assertAlmostEqual(gemini_buckets['5h']['remaining_percent'], 78.44)
            # Active Argon cooldown overrides Argon bucket to exhausted 0% and keeps model name; expired cooldown is ignored.
            argon = groups['argon']
            self.assertEqual(argon['cooldown_until'], '2026-11-23T18:00:00+00:00')
            self.assertEqual(argon['cooldown_models'], ['gemini-4-argon-high'])
            self.assertTrue(argon['buckets'][0]['exhausted'])
            self.assertEqual(argon['buckets'][0]['remaining_percent'], 0.0)
            self.assertEqual(len(entry['data']['cooldowns']), 1)
            # No secret tokens leaked.
            serialized = json.dumps(result)
            self.assertNotIn('ya29.synthetic-never-leak', serialized)
            self.assertNotIn('synthetic-mgmt-key', serialized)
            self.assertNotIn('synthetic-client-key', serialized)

            # Stable rename-proof key and projection work.
            stable = hashlib.sha256(b'oauth-account:antigravity:user@example.invalid').hexdigest()[:24]
            self.assertIs(result[stable], entry)
            projected = projection_mod.project({'antigravity_usage': result}, now=NOW)
            self.assertEqual(projected[stable]['remaining_fraction'], 0.0)
            self.assertIsNotNone(projected[stable]['reset_at'])

    def test_host_fallback_and_retained_previous_on_transient_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            auth_dir = Path(directory) / 'auths'
            auth_dir.mkdir()
            (auth_dir / 'antigravity-user@example.invalid.json').write_text(json.dumps({
                'type': 'antigravity', 'email': 'user@example.invalid', 'project_id': 'p1',
            }))
            auth_files = Path(directory) / 'auth-files.json'
            auth_files.write_text(json.dumps({'files': [{
                'name': 'antigravity-user@example.invalid.json', 'type': 'antigravity', 'email': 'user@example.invalid', 'auth_index': 'ag-1',
            }]}))

            urls_tried = []

            def open_url(req, timeout):
                body = json.loads(req.data.decode())
                urls_tried.append(body['url'])
                if 'sandbox' in body['url']:
                    return fake_response({'status_code': 200, 'body': json.dumps({
                        'groups': [{'displayName': 'Gemini Models', 'buckets': [{'bucketId': 'gemini-5h', 'window': '5h', 'remainingFraction': 0.5, 'resetTime': '2026-11-21T18:00:00Z'}]}],
                    })})
                return fake_response({'status_code': 503, 'body': '{"error":"unavailable"}'})

            first = antigravity_mod.collect(auth_dir, MGMT_URL, 'mgmt', None, auth_files, open_url=open_url, sleep=lambda _: None, now=NOW)
            self.assertTrue(first['user@example.invalid']['ok'])
            self.assertTrue(any('sandbox' in u for u in urls_tried))

            # Transient 429 retains previous valid observation.
            retained = antigravity_mod.collect(
                auth_dir, MGMT_URL, 'mgmt', None, auth_files,
                open_url=lambda req, timeout: fake_response({'status_code': 429, 'body': '{}'}),
                previous=first, sleep=lambda _: None, now=NOW + timedelta(minutes=10),
            )
            self.assertTrue(retained['user@example.invalid']['ok'])
            self.assertEqual(retained['user@example.invalid']['source'], 'retained')
            self.assertEqual(retained['user@example.invalid']['direct']['status'], 429)

            # Definite 401 is NEVER hidden behind retained.
            rejected = antigravity_mod.collect(
                auth_dir, MGMT_URL, 'mgmt', None, auth_files,
                open_url=lambda req, timeout: fake_response({'status_code': 401, 'body': '{}'}),
                previous=first, sleep=lambda _: None, now=NOW + timedelta(minutes=10),
            )
            self.assertFalse(rejected['user@example.invalid']['ok'])
            self.assertEqual(rejected['user@example.invalid']['status'], 401)
            self.assertEqual(rejected['user@example.invalid']['proxy_auth']['state'], 'expired')


class MetaMuseCollectorTests(unittest.TestCase):
    def _setup(self, directory, cooldowns=None):
        auth_dir = Path(directory) / 'auths'
        auth_dir.mkdir()
        (auth_dir / 'meta-user@example.invalid.json').write_text(json.dumps({
            'type': 'meta',
            'email': 'user@example.invalid',
            'dca_token': 'dca:synthetic-secret-dca-token-12345',
            'api_key': 'LLM|synthetic-stored-key-99999',
        }))
        auth_files = Path(directory) / 'auth-files.json'
        auth_files.write_text(json.dumps({'files': [{
            'name': 'meta-user@example.invalid.json',
            'type': 'meta',
            'email': 'user@example.invalid',
            'auth_index': 'meta-idx-1',
            'status': 'active',
            'cooldowns': cooldowns or [],
        }]}))
        return auth_dir, auth_files

    def _mint_payload(self, extra=None):
        payload = {
            'api_key': 'LLM|synthetic-minted-api-key-NEVER-LEAK',
            'base_url': 'https://api.meta.ai/v1',
            'has_payment_method': True,
            'require_payment': False,
            'is_subs_active': True,
            'user_full_name': 'Private Person',
            'user_email': 'user@example.invalid',
            'user_avatar_url': 'https://cdn.example.invalid/private-avatar.jpg?oh=secret',
            'payment_method': 'Card-9999',
            'subs_tier_id': '999999999',
            'subs_tier_name': 'Muse Code Power Usage',
        }
        if extra:
            payload.update(extra)
        return payload

    def _assert_no_secrets(self, result):
        blob = json.dumps(result)
        for forbidden in (
            'LLM|synthetic-minted-api-key-NEVER-LEAK',
            'LLM|synthetic-stored-key-99999',
            'dca:synthetic-secret-dca-token-12345',
            'private-avatar.jpg',
            'Card-9999',
            'Private Person',
            '"api_key"',
            '"dca_token"',
            '"user_avatar_url"',
            '"payment_method"',
        ):
            self.assertNotIn(forbidden, blob)

    def test_subs_usage_present_and_strict_secret_stripping(self):
        with tempfile.TemporaryDirectory() as directory:
            auth_dir, auth_files = self._setup(directory)
            body = self._mint_payload({
                'subs_usage': {
                    'tier': 'Muse Code Power Usage',
                    'window': {'used_percent': 35.5, 'resets_at': '2026-11-21T19:00:00Z', 'window_duration_mins': 300},
                    'weekly': {'used_percent': 72.0, 'resets_at': '2026-11-25T00:00:00Z'},
                },
            })

            def open_url(req, timeout):
                req_json = json.loads(req.data.decode())
                self.assertEqual(req_json['url'], 'https://api.meta.ai/muse-code/key')
                self.assertEqual(req_json['header']['x-api-version'], '1.0.0')
                self.assertEqual(req_json['header']['Authorization'], 'Bearer dca:synthetic-secret-dca-token-12345')
                self.assertEqual(req_json['data'], '{}')
                return fake_response({'status_code': 200, 'body': json.dumps(body)})

            result = meta_mod.collect(auth_dir, MGMT_URL, 'mgmt', 'client', auth_files, open_url=open_url, sleep=lambda _: None, now=NOW)
            self._assert_no_secrets(result)
            entry = result['user@example.invalid']
            self.assertTrue(entry['ok'])
            self.assertEqual(entry['data']['status_mode'], 'usage')
            self.assertEqual(entry['data']['subs_tier_name'], 'Muse Code Power Usage')
            self.assertEqual(entry['data']['subs_usage']['window']['used_percent'], 35.5)
            self.assertEqual(entry['data']['subs_usage']['window']['window_duration_mins'], 300)
            self.assertEqual(entry['data']['subs_usage']['weekly']['used_percent'], 72.0)

            stable = hashlib.sha256(b'oauth-account:meta:user@example.invalid').hexdigest()[:24]
            projected = projection_mod.project({'meta_usage': result}, now=NOW)
            self.assertAlmostEqual(projected[stable]['remaining_fraction'], 0.28)
            self.assertEqual(projected[stable]['reset_at'], '2026-11-25T00:00:00+00:00')

    def _portal_quota(self):
        # Synthetic values in the subscription_quota response's field format.
        return {
            'as_of': int(NOW.timestamp()) - 30,
            'window_duration_secs': 18000,
            'window_weighted_limit': '2000000',
            'window_weighted_used': '0',
            'window_resets_at': None,
            'weekly_weighted_limit': '5000000',
            'weekly_weighted_used': '2761000',
            'weekly_resets_at': int((NOW + timedelta(days=5)).timestamp()),
            'api_key': 'LLM|synthetic-minted-api-key-NEVER-LEAK',
        }

    def _collect_portal(self, auth_dir, auth_files, reader, **kwargs):
        return meta_mod.collect(
            auth_dir, MGMT_URL, 'mgmt', None, auth_files,
            open_url=lambda req, timeout: fake_response({'status_code': 200, 'body': self._mint_payload()}),
            sleep=lambda _: None, now=NOW,
            portal=('http://example.invalid:9222', '42', 'user@example.invalid'),
            read_portal=reader, **kwargs,
        )

    def test_portal_quota_fills_both_windows_and_projects_weekly_when_idle(self):
        with tempfile.TemporaryDirectory() as directory:
            auth_dir, auth_files = self._setup(directory)

            def reader(endpoint, team_id, email):
                self.assertEqual((endpoint, team_id, email), ('http://example.invalid:9222', '42', 'user@example.invalid'))
                return self._portal_quota()

            result = self._collect_portal(auth_dir, auth_files, reader)
            self._assert_no_secrets(result)
            entry = result['user@example.invalid']
            self.assertEqual(entry['source'], 'web')
            self.assertEqual(entry['fetched_at'], '2026-11-21T13:59:30+00:00')
            self.assertEqual(entry['data']['status_mode'], 'usage')
            self.assertEqual(entry['data']['subs_usage'], {
                'window': {'used_percent': 0.0, 'resets_at': None, 'window_duration_mins': 300},
                'weekly': {'used_percent': 55.22, 'resets_at': '2026-11-26T14:00:00+00:00'},
            })
            stable = meta_mod.credential_id('meta', 'user@example.invalid')
            projected = projection_mod.project({'meta_usage': result}, now=NOW)
            self.assertAlmostEqual(projected[stable]['remaining_fraction'], 0.4478)
            self.assertEqual(projected[stable]['reset_at'], '2026-11-26T14:00:00+00:00')

    def test_portal_invalid_response_retains_observation_without_freshening_it(self):
        with tempfile.TemporaryDirectory() as directory:
            auth_dir, auth_files = self._setup(directory)
            valid = self._collect_portal(auth_dir, auth_files, lambda *args: self._portal_quota())
            for change in ({'weekly_weighted_used': None}, {'window_weighted_limit': '0'}, {'as_of': 1}):
                with self.subTest(change=change):
                    def malformed(*args):
                        return {**self._portal_quota(), **change}

                    failed = self._collect_portal(auth_dir, auth_files, malformed)
                    self.assertFalse(failed['user@example.invalid']['ok'])
                    self.assertNotIn('data', failed['user@example.invalid'])
                    retained = self._collect_portal(auth_dir, auth_files, malformed, previous=valid)
                    entry = retained['user@example.invalid']
                    self.assertEqual(entry['source'], 'retained')
                    self.assertEqual(entry['fetched_at'], valid['user@example.invalid']['fetched_at'])
                    self.assertEqual(entry['data']['subs_usage']['weekly']['used_percent'], 55.22)

    def test_portal_window_has_reset_while_active(self):
        reset = NOW + timedelta(hours=1)
        raw = {**self._portal_quota(), 'window_weighted_used': '400000', 'window_resets_at': int(reset.timestamp())}
        quota, _ = meta_mod.parse_portal_quota(raw, NOW)
        self.assertEqual(quota['window']['used_percent'], 20)
        self.assertEqual(quota['window']['resets_at'], reset.isoformat())
        raw['window_resets_at'] = None
        with self.assertRaises(ValueError):
            meta_mod.parse_portal_quota(raw, NOW)

    def test_subs_usage_absent_with_active_cooldown_yields_zero_percent(self):
        with tempfile.TemporaryDirectory() as directory:
            auth_dir, auth_files = self._setup(directory, cooldowns=[
                {'scope': 'credential', 'retry_at': '2026-11-23T00:00:00Z', 'reason': 'quota'},
            ])
            body = self._mint_payload()
            result = meta_mod.collect(
                auth_dir, MGMT_URL, 'mgmt', None, auth_files,
                open_url=lambda req, timeout: fake_response({'status_code': 200, 'body': json.dumps(body)}),
                sleep=lambda _: None, now=NOW,
            )
            self._assert_no_secrets(result)
            entry = result['user@example.invalid']
            self.assertTrue(entry['ok'])
            self.assertEqual(entry['data']['status_mode'], 'cooldown')
            self.assertIsNone(entry['data']['subs_usage'])
            self.assertEqual(entry['data']['cooldowns'][0]['retry_at'], '2026-11-23T00:00:00+00:00')

            stable = hashlib.sha256(b'oauth-account:meta:user@example.invalid').hexdigest()[:24]
            projected = projection_mod.project({'meta_usage': result}, now=NOW)
            self.assertEqual(projected[stable]['remaining_fraction'], 0.0)
            self.assertEqual(projected[stable]['reset_at'], '2026-11-23T00:00:00+00:00')

    def test_subs_usage_absent_no_cooldown_active_subscription_is_healthy_active(self):
        with tempfile.TemporaryDirectory() as directory:
            auth_dir, auth_files = self._setup(directory, cooldowns=[])
            body = self._mint_payload()
            result = meta_mod.collect(
                auth_dir, MGMT_URL, 'mgmt', None, auth_files,
                open_url=lambda req, timeout: fake_response({'status_code': 200, 'body': json.dumps(body)}),
                sleep=lambda _: None, now=NOW,
            )
            self._assert_no_secrets(result)
            entry = result['user@example.invalid']
            self.assertTrue(entry['ok'])
            self.assertEqual(entry['data']['status_mode'], 'active')
            self.assertTrue(entry['data']['is_subs_active'])
            self.assertIsNone(entry['data']['subs_usage'])

            stable = hashlib.sha256(b'oauth-account:meta:user@example.invalid').hexdigest()[:24]
            projected = projection_mod.project({'meta_usage': result}, now=NOW)
            # No invented percentage when Meta omits subs_usage and no cooldown is active.
            self.assertIsNone(projected[stable]['remaining_fraction'])
            self.assertIsNone(projected[stable]['reset_at'])


class XaiCollectorTests(unittest.TestCase):
    def test_weekly_credits_user_subscription_and_projection(self):
        with tempfile.TemporaryDirectory() as directory:
            auth_dir = Path(directory) / 'auths'
            auth_dir.mkdir()
            (auth_dir / 'xai-user@example.invalid.json').write_text(json.dumps({
                'type': 'xai', 'email': 'user@example.invalid', 'access_token': 'xai-secret-token',
            }))
            auth_files = Path(directory) / 'auth-files.json'
            auth_files.write_text(json.dumps({'files': [{
                'name': 'xai-user@example.invalid.json', 'type': 'xai', 'email': 'user@example.invalid', 'auth_index': 'xai-idx-1', 'status': 'active',
            }]}))

            billing_resp = {
                'config': {
                    'currentPeriod': {
                        'type': 'USAGE_PERIOD_TYPE_WEEKLY',
                        'start': '2026-11-19T14:10:59.078496+00:00',
                        'end': '2026-11-26T14:10:59.078496+00:00',
                    },
                    'creditUsagePercent': 85.0,
                    'onDemandCap': {'val': 2500},
                    'onDemandUsed': {'val': 420},
                    'productUsage': [{'product': 'GrokBuild', 'usagePercent': 85.0}],
                    'isUnifiedBillingUser': True,
                    'prepaidBalance': {'val': 0},
                },
            }
            user_resp = {
                'userId': 'private-user-uuid',
                'email': 'user@example.invalid',
                'firstName': 'Private User',
                'profileImageAssetId': 'users/private/avatar.webp',
                'subscriptionTier': 'XPremiumPlus',
                'hasGrokCodeAccess': True,
            }

            def open_url(req, timeout):
                req_json = json.loads(req.data.decode())
                if 'billing' in req_json['url']:
                    return fake_response({'status_code': 200, 'body': json.dumps(billing_resp)})
                if 'user' in req_json['url']:
                    return fake_response({'status_code': 200, 'body': json.dumps(user_resp)})
                raise AssertionError('unexpected url ' + req_json['url'])

            result = xai_mod.collect(auth_dir, MGMT_URL, 'mgmt', 'client', auth_files, open_url=open_url, sleep=lambda _: None, now=NOW)
            entry = result['user@example.invalid']
            self.assertTrue(entry['ok'])
            data = entry['data']
            self.assertEqual(data['credit_usage_percent'], 85.0)
            self.assertEqual(data['subscription_tier'], 'XPremiumPlus')
            self.assertTrue(data['has_grok_code_access'])
            self.assertEqual(data['on_demand_cap'], 2500.0)
            self.assertEqual(data['on_demand_used'], 420.0)
            self.assertEqual(data['prepaid_balance'], 0.0)
            self.assertEqual(data['current_period']['end'], '2026-11-26T14:10:59.078496+00:00')
            self.assertEqual(data['product_usage'], [{'product': 'GrokBuild', 'usage_percent': 85.0}])

            # Private user profile fields & tokens must never appear.
            blob = json.dumps(result)
            self.assertNotIn('xai-secret-token', blob)
            self.assertNotIn('private-user-uuid', blob)
            self.assertNotIn('avatar.webp', blob)
            self.assertNotIn('Private User', blob)

            stable = hashlib.sha256(b'oauth-account:xai:user@example.invalid').hexdigest()[:24]
            projected = projection_mod.project({'xai_usage': result}, now=NOW)
            self.assertAlmostEqual(projected[stable]['remaining_fraction'], 0.15)
            self.assertEqual(projected[stable]['reset_at'], '2026-11-26T14:10:59.078496+00:00')


    def test_omitted_credit_usage_with_period_means_zero(self):
        period = {
            'type': 'USAGE_PERIOD_TYPE_WEEKLY',
            'start': '2026-12-03T14:10:59.078496+00:00',
            'end': '2026-12-10T14:10:59.078496+00:00',
        }
        # Fresh period after a plan change: proto3 JSON drops zero-valued fields.
        billing = {'config': {'currentPeriod': period, 'onDemandCap': {'val': 0}, 'prepaidBalance': {'val': 0}}}
        data = xai_mod.sanitize_xai_payload(billing, {'subscriptionTier': 'GrokPro'}, [])
        self.assertEqual(data['credit_usage_percent'], 0.0)
        self.assertEqual(data['subscription_tier'], 'GrokPro')
        self.assertEqual(data['product_usage'], [])
        self.assertEqual(data['current_period']['end'], period['end'])

        for cfg in ({}, {'currentPeriod': {'start': period['end'], 'end': period['start']}}, {'currentPeriod': period, 'creditUsagePercent': 'n/a'}):
            with self.subTest(cfg=cfg), self.assertRaisesRegex(ValueError, 'creditUsagePercent'):
                xai_mod.sanitize_xai_payload({'config': cfg}, None, [])


if __name__ == '__main__':
    unittest.main()
