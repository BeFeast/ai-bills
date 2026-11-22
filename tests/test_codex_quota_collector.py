import hashlib
import importlib.machinery
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from urllib.error import HTTPError

loader = importlib.machinery.SourceFileLoader('codex_quota', str(Path(__file__).parents[1] / 'collector' / 'ai-codex-quotas'))
spec = importlib.util.spec_from_loader(loader.name, loader)
module = importlib.util.module_from_spec(spec)
loader.exec_module(module)

class CodexQuotaTests(unittest.TestCase):
    def test_read_only_credential_use_and_unambiguous_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'codex-fixture.json'
            raw = json.dumps({'type': 'codex', 'access_token': 'synthetic-secret', 'refresh_token': 'never-use', 'account_id': 'synthetic-account', 'email': 'fixture@example.invalid'})
            path.write_text(raw)
            calls = []
            def request(req, timeout):
                calls.append(req)
                self.assertEqual(req.get_method(), 'GET')
                self.assertEqual(req.headers['Authorization'], 'Bearer synthetic-secret')
                self.assertEqual(req.headers['Chatgpt-account-id'], 'synthetic-account')
                if req.full_url.endswith('/usage'):
                    return io.BytesIO(json.dumps({'rate_limit': {'primary_window': {'used_percent': 25}},
                                                  'rate_limit_reset_credits': {'available_count': 1}}).encode())
                self.assertTrue(req.full_url.endswith('/wham/rate-limit-reset-credits'))
                self.assertEqual(timeout, 5)
                return io.BytesIO(json.dumps({'available_count': 1, 'credits': [
                    {'id': 'credit', 'reset_type': 'codex_rate_limits', 'status': 'available', 'title': 'Full reset',
                     'expires_at': '2026-12-22T12:00:00Z', 'description': 'discard'},
                ]}).encode())
            data = module.collect(directory, request)
            self.assertTrue(data['fixture@example.invalid']['ok'])
            payload = data['fixture@example.invalid']['data']
            self.assertEqual(payload['rate_limit_reset_credits'], {'available_count': 1})
            self.assertEqual(payload['rate_limit_reset_credits_detail'], {'available_count': 1, 'credits': [
                {'id': 'credit', 'reset_type': 'codex_rate_limits', 'status': 'available', 'title': 'Full reset',
                 'expires_at': '2026-12-22T12:00:00Z', 'granted_at': None, 'redeemed_at': None},
            ]})
            self.assertEqual(len(calls), 2)
            self.assertEqual(path.read_text(), raw)
            self.assertNotIn('synthetic-secret', json.dumps(data))
            self.assertNotIn('never-use', json.dumps(data))

    def test_empty_and_failed_reset_details_keep_usage(self):
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / 'codex.json').write_text(json.dumps({
                'type': 'codex', 'access_token': 'fixture', 'account_id': 'fixture',
            }))
            for status in (200, 404, 500):
                with self.subTest(status=status):
                    def request(req, timeout):
                        if req.full_url.endswith('/usage'):
                            return io.BytesIO(b'{"rate_limit": {}, "rate_limit_reset_credits": {"available_count": 0}}')
                        if status == 200:
                            return io.BytesIO(b'{"credits": [], "available_count": 0}')
                        raise HTTPError(req.full_url, status, 'fixture', {}, None)

                    row, = module.collect(directory, request).values()
                    self.assertTrue(row['ok'])
                    self.assertEqual(row['data']['rate_limit_reset_credits'], {'available_count': 0})
                    if status == 200:
                        self.assertEqual(row['data']['rate_limit_reset_credits_detail'], {'available_count': 0, 'credits': []})
                    else:
                        self.assertNotIn('rate_limit_reset_credits_detail', row['data'])

    def test_auth_failure_is_recorded_without_refresh_and_duplicate_emails_not_merged(self):
        with tempfile.TemporaryDirectory() as directory:
            for name in ('codex-a.json', 'codex-b.json'):
                (Path(directory) / name).write_text(json.dumps({'type': 'codex', 'access_token': 'fixture', 'account_id': name, 'email': 'same@example.invalid'}))
            calls = []
            def request(req, timeout):
                calls.append(req.full_url)
                raise HTTPError(req.full_url, 401, 'private provider error', {}, None)
            data = module.collect(directory, request)
            self.assertNotIn('same@example.invalid', data)
            self.assertEqual(len(data), 2)
            self.assertEqual(len(calls), 2)
            self.assertTrue(all(row['status'] == 401 and not row['ok'] for row in data.values()))
            self.assertNotIn('private provider error', json.dumps(data))

    def test_missing_inventory_and_non_object_credentials_do_not_report_success(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(FileNotFoundError):
                module.collect(str(Path(directory) / 'missing'))
            (Path(directory) / 'malformed.json').write_text('[]')
            self.assertEqual(module.collect(directory), {})

class CodexStableKeyTests(unittest.TestCase):
    def test_an_unambiguous_account_is_also_published_under_its_rename_proof_key(self):
        # module-level loader above
        stable = hashlib.sha256(b'oauth-account:codex:a@example.invalid').hexdigest()[:24]
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / 'codex-c0ffee42-a@example.invalid-pro.json').write_text(json.dumps({'type': 'codex', 'email': 'a@example.invalid', 'access_token': 't', 'account_id': 'acct'}))
            result = module.collect(directory, lambda req, timeout: io.BytesIO(b'{"rate_limit":{"allowed":true}}'), sleep=lambda _: None)
        self.assertIs(result[stable], result['a@example.invalid'])


if __name__ == '__main__':
    unittest.main()
