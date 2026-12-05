import hashlib
import importlib.machinery
import importlib.util
import io
import json
from pathlib import Path
import tempfile
from datetime import datetime, timedelta, timezone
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
                    return io.BytesIO(json.dumps({'rate_limit': {'primary_window': {'used_percent': 25, 'limit_window_seconds': 18000}},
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
                            return io.BytesIO(b'{"rate_limit": {"primary_window": {"used_percent": 1, "limit_window_seconds": 18000, "reset_at": 1}}, "rate_limit_reset_credits": {"available_count": 0}}')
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


class CodexRateLimitTests(unittest.TestCase):
    """#96: the same Retry-After handling and 5 h cap as the Claude collector (#95)."""
    NOW = datetime(2026, 9, 21, 8, 35, tzinfo=timezone.utc)
    USAGE = {'rate_limit': {'primary_window': {'used_percent': 12, 'limit_window_seconds': 18000, 'reset_at': 1790000000}}}

    def write(self, directory, token='synthetic', name='codex-a.json'):
        (Path(directory) / name).write_text(json.dumps({'type': 'codex', 'access_token': token, 'account_id': 'acct', 'email': 'a@example.invalid'}))
        return hashlib.sha256(('oauth:' + name).encode()).hexdigest()[:24]

    def rejecting(self, codes, headers=None):
        calls = []
        def request(req, timeout):
            if not req.full_url.endswith('/usage'):
                raise HTTPError(req.full_url, 404, 'x', {}, None)
            calls.append(req.full_url)
            code = codes[min(len(calls), len(codes)) - 1]
            if code == 200:
                return io.BytesIO(json.dumps(self.USAGE).encode())
            raise HTTPError(req.full_url, code, 'x', headers or {}, None)
        return request, calls

    def collect(self, request, now=None, previous=None, proxy_quota=None, token='synthetic', slept=None):
        with tempfile.TemporaryDirectory() as directory:
            identity = self.write(directory, token)
            result = module.collect(directory, request, previous=previous, proxy_quota=proxy_quota,
                                    sleep=(slept.append if slept is not None else (lambda _: None)), now=now or self.NOW)
        return result[identity], identity

    def test_rate_limit_is_not_retried_and_the_next_runs_wait_for_retry_after(self):
        slept = []
        request, calls = self.rejecting([429, 200], headers={'Retry-After': '120'})
        entry, identity = self.collect(request, slept=slept)
        self.assertEqual((len(calls), slept, entry['ok'], entry['status']), (1, [], False, 429))
        self.assertEqual(entry['direct']['retry_after_until'], (self.NOW + timedelta(seconds=120)).isoformat())
        self.assertEqual(entry['direct']['token_fp'], module.token_fingerprint('synthetic'))
        # Inside the deadline the next run sends nothing and says when it will try again.
        request, calls = self.rejecting([200])
        later = self.NOW + timedelta(seconds=60)
        entry2, _ = self.collect(request, now=later, previous={identity: entry})
        self.assertEqual((len(calls), entry2['ok'], entry2['status']), (0, False, 429))
        self.assertEqual(entry2['error'], 'Rate limited by the provider; next attempt after 08:37 UTC')
        self.assertEqual(entry2['direct']['retry_after_until'], entry['direct']['retry_after_until'])
        # After the deadline the direct request runs again.
        entry3, _ = self.collect(request, now=self.NOW + timedelta(seconds=121), previous={identity: entry2})
        self.assertEqual((len(calls), entry3['ok'], entry3['source']), (1, True, 'direct'))

    def test_retry_after_forms_default_and_cap(self):
        request, _ = self.rejecting([429])
        self.assertEqual(self.collect(request)[0]['direct']['retry_after_until'], (self.NOW + timedelta(minutes=15)).isoformat())
        request, _ = self.rejecting([429], headers={'retry-after': 'Mon, 21 Sep 2026 08:45:00 GMT'})
        self.assertEqual(self.collect(request)[0]['direct']['retry_after_until'], '2026-09-21T08:45:00+00:00')
        request, _ = self.rejecting([429], headers={'Retry-After': '999999'})
        self.assertEqual(self.collect(request)[0]['direct']['retry_after_until'], (self.NOW + timedelta(hours=5)).isoformat())

    def test_server_errors_are_still_retried(self):
        slept = []
        request, calls = self.rejecting([503, 200])
        entry, _ = self.collect(request, slept=slept)
        self.assertEqual((len(calls), len(slept), entry['ok'], entry['source']), (2, 1, True, 'direct'))

    def test_a_backoff_belongs_to_the_refused_token(self):
        request, _ = self.rejecting([429], headers={'Retry-After': '600'})
        entry, identity = self.collect(request)
        request, calls = self.rejecting([200])
        fresh, _ = self.collect(request, now=self.NOW + timedelta(minutes=1), previous={identity: entry}, token='re-issued')
        self.assertEqual((len(calls), fresh['ok'], fresh['source']), (1, True, 'direct'))

    def test_a_rate_limited_run_falls_back_to_recent_numbers_with_its_deadline(self):
        request, _ = self.rejecting([429], headers={'Retry-After': '600'})
        prior = {'ok': True, 'status': 200, 'source': 'direct', 'fetched_at': (self.NOW - timedelta(minutes=20)).isoformat(), 'data': self.USAGE}
        identity = hashlib.sha256(b'oauth:codex-a.json').hexdigest()[:24]
        entry, _ = self.collect(request, previous={identity: prior})
        self.assertEqual((entry['ok'], entry['source'], entry['direct']['status']), (True, 'retained', 429))
        self.assertEqual(entry['direct']['retry_after_until'], (self.NOW + timedelta(minutes=10)).isoformat())
        # The next run, still inside the deadline, keeps the deadline and the fallback number.
        request, calls = self.rejecting([200])
        entry2, _ = self.collect(request, now=self.NOW + timedelta(minutes=5), previous={identity: entry})
        self.assertEqual((len(calls), entry2['ok'], entry2['source'], entry2['direct']['retry_after_until']), (0, True, 'retained', entry['direct']['retry_after_until']))

    def test_an_absurd_retry_after_does_not_overflow_timedelta_and_aborts_cleanly(self):
        # A Retry-After far beyond timedelta's own range must not raise OverflowError and abort the whole run.
        request, _ = self.rejecting([429], headers={'Retry-After': '99999999999999999999999999999999'})
        entry, _ = self.collect(request)
        self.assertEqual(entry['direct']['retry_after_until'], (self.NOW + timedelta(hours=5)).isoformat())

    def test_a_clock_rollback_cannot_stretch_a_saved_retry_after_past_five_hours(self):
        identity = hashlib.sha256(b'oauth:codex-a.json').hexdigest()[:24]
        # However this got onto disk — a bogus value, or a clock that has since rolled forward — a stored
        # deadline far beyond now + 5 h must be re-capped on every read, not trusted as an absolute truth.
        prior = {'status': 429, 'direct': {'status': 429, 'error': 'x', 'attempted_at': self.NOW.isoformat(),
                                            'retry_after_until': (self.NOW + timedelta(hours=20)).isoformat(),
                                            'token_fp': module.token_fingerprint('synthetic')}}
        request, calls = self.rejecting([200])
        run1_now = self.NOW + timedelta(hours=6)
        entry1, _ = self.collect(request, now=run1_now, previous={identity: prior})
        self.assertEqual((len(calls), entry1['ok'], entry1['status']), (0, False, 429))
        self.assertEqual(entry1['direct']['retry_after_until'], (run1_now + timedelta(hours=5)).isoformat())
        # Past the re-capped deadline (but still many hours before the stale, rollback-inflated one), the hold lifts.
        entry2, _ = self.collect(request, now=run1_now + timedelta(hours=5, minutes=1), previous={identity: entry1})
        self.assertEqual((len(calls), entry2['ok'], entry2['source']), (1, True, 'direct'))

    def test_a_definite_rejection_records_last_usable_at_without_a_fake_number(self):
        # A 401 one minute after a good reading must stay failed (no data, no `ok`) but still say when the
        # credential last had usable quota, so a guard judging staleness is not fooled by this one bad minute.
        request, calls = self.rejecting([401])
        identity = hashlib.sha256(b'oauth:codex-a.json').hexdigest()[:24]
        prior = {'ok': True, 'status': 200, 'source': 'direct', 'fetched_at': (self.NOW - timedelta(minutes=1)).isoformat(), 'data': self.USAGE}
        entry, _ = self.collect(request, previous={identity: prior})
        self.assertEqual((len(calls), entry['ok'], entry['status']), (1, False, 401))
        self.assertNotIn('data', entry)
        self.assertEqual(entry['last_usable_at'], (self.NOW - timedelta(minutes=1)).isoformat())
        # Without any recent good reading there is nothing to record.
        entry2, _ = self.collect(self.rejecting([401])[0])
        self.assertNotIn('last_usable_at', entry2)

    def test_last_usable_at_survives_a_second_consecutive_rejection(self):
        # success -> 401 -> 401 (6 min later): the second 401's previous record is itself a failed entry with
        # no `data`, so last_usable_at must be carried forward from that record's own last_usable_at, not re-derived
        # from an `ok:true` record that no longer exists two runs back.
        good = (self.NOW - timedelta(minutes=1)).isoformat()
        identity = hashlib.sha256(b'oauth:codex-a.json').hexdigest()[:24]
        prior = {'ok': True, 'status': 200, 'source': 'direct', 'fetched_at': good, 'data': self.USAGE}
        entry1, _ = self.collect(self.rejecting([401])[0], previous={identity: prior})
        self.assertEqual((entry1['ok'], entry1['status'], entry1['last_usable_at']), (False, 401, good))
        later = self.NOW + timedelta(minutes=6)
        entry2, _ = self.collect(self.rejecting([401])[0], now=later, previous={identity: entry1})
        self.assertEqual((entry2['ok'], entry2['status']), (False, 401))
        self.assertEqual(entry2['last_usable_at'], good)

    def test_last_usable_at_survives_a_transient_failure_after_a_rejection(self):
        # success -> 401 -> 429/503 (7 min later): the transient run has no honest fallback (the previous record
        # holds no data), yet it must still carry last_usable_at forward instead of dropping it.
        good = (self.NOW - timedelta(minutes=1)).isoformat()
        identity = hashlib.sha256(b'oauth:codex-a.json').hexdigest()[:24]
        prior = {'ok': True, 'status': 200, 'source': 'direct', 'fetched_at': good, 'data': self.USAGE}
        entry1, _ = self.collect(self.rejecting([401])[0], previous={identity: prior})
        self.assertEqual(entry1['last_usable_at'], good)
        for code in (429, 503):
            entry2, _ = self.collect(self.rejecting([code] * 5)[0], now=self.NOW + timedelta(minutes=7), previous={identity: entry1})
            self.assertFalse(entry2['ok'])
            self.assertEqual(entry2['last_usable_at'], good, code)

    def test_last_usable_at_ages_past_five_hours_without_being_refreshed(self):
        # Many hours of consecutive failures must not keep bumping last_usable_at to the latest failed attempt;
        # it stays pinned to the real last-good time, so a guard judging staleness correctly reads this as down.
        good = (self.NOW - timedelta(minutes=1)).isoformat()
        identity = hashlib.sha256(b'oauth:codex-a.json').hexdigest()[:24]
        entry = {'ok': True, 'status': 200, 'source': 'direct', 'fetched_at': good, 'data': self.USAGE}
        when = self.NOW
        for _ in range(6):
            when += timedelta(hours=1)
            entry, _ = self.collect(self.rejecting([401])[0], now=when, previous={identity: entry})
            self.assertEqual((entry['ok'], entry['status'], entry['last_usable_at']), (False, 401, good))
        self.assertGreater((when - datetime.fromisoformat(good)).total_seconds(), 5 * 3600)

    def test_last_usable_at_never_appears_without_a_usable_reading_ever(self):
        # A credential that has never answered with usable quota has nothing to carry forward, across any
        # number of consecutive failures.
        identity = hashlib.sha256(b'oauth:codex-a.json').hexdigest()[:24]
        entry = None
        for _ in range(3):
            entry, _ = self.collect(self.rejecting([401])[0], previous={identity: entry} if entry else None)
            self.assertNotIn('last_usable_at', entry)

    def test_a_stale_ok_record_with_an_empty_window_does_not_seed_last_usable_at(self):
        # An old ok:true record whose window is `{}` was never a usable reading (the same rule validate()
        # applies), so a 401 right after it must not fabricate a last_usable_at from it.
        identity = hashlib.sha256(b'oauth:codex-a.json').hexdigest()[:24]
        stale_empty = {'ok': True, 'status': 200, 'source': 'direct', 'fetched_at': (self.NOW - timedelta(hours=10)).isoformat(),
                       'data': {'rate_limit': {'primary_window': {}}}}
        entry, _ = self.collect(self.rejecting([401])[0], previous={identity: stale_empty})
        self.assertEqual((entry['ok'], entry['status']), (False, 401))
        self.assertNotIn('last_usable_at', entry)

    def test_rate_limit_window_with_no_numbers_is_not_accepted_as_a_usable_observation(self):
        def request(req, timeout):
            if req.full_url.endswith('/usage'):
                return io.BytesIO(b'{"rate_limit": {"primary_window": {}}}')
            raise HTTPError(req.full_url, 404, 'x', {}, None)
        identity = hashlib.sha256(b'oauth:codex-a.json').hexdigest()[:24]
        prior = {'ok': True, 'status': 200, 'source': 'direct', 'fetched_at': (self.NOW - timedelta(minutes=20)).isoformat(), 'data': self.USAGE}
        entry, _ = self.collect(request, previous={identity: prior})
        self.assertEqual((entry['ok'], entry['source']), (True, 'retained'))

    def test_an_empty_rate_limit_is_not_accepted_as_a_usable_observation(self):
        def request(req, timeout):
            if req.full_url.endswith('/usage'):
                return io.BytesIO(b'{"rate_limit": {}}')
            raise HTTPError(req.full_url, 404, 'x', {}, None)
        identity = hashlib.sha256(b'oauth:codex-a.json').hexdigest()[:24]
        prior = {'ok': True, 'status': 200, 'source': 'direct', 'fetched_at': (self.NOW - timedelta(minutes=20)).isoformat(), 'data': self.USAGE}
        entry, _ = self.collect(request, previous={identity: prior})
        self.assertEqual((entry['ok'], entry['source']), (True, 'retained'))

    def test_a_disabled_account_still_falls_back_to_a_recent_reading(self):
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / 'codex-a.json').write_text(json.dumps({'type': 'codex', 'access_token': 't', 'account_id': 'acct', 'email': 'a@example.invalid', 'disabled': True}))
            identity = hashlib.sha256(b'oauth:codex-a.json').hexdigest()[:24]
            prior = {'ok': True, 'status': 200, 'source': 'direct', 'fetched_at': (self.NOW - timedelta(minutes=20)).isoformat(), 'data': self.USAGE}

            def must_not_be_called(req, timeout):
                raise AssertionError('a disabled account must never be queried')
            row = module.collect(directory, must_not_be_called, previous={identity: prior}, now=self.NOW)[identity]
            self.assertEqual((row['ok'], row['source']), (True, 'retained'))
            self.assertEqual(row['direct']['error'], 'Proxy account is disabled; quota was not queried')

    def test_header_and_retained_fallbacks_expire_after_five_hours(self):
        request, _ = self.rejecting([503])
        signals = {'x-codex-primary-used-percent': '30', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': '1790000000'}
        old = (self.NOW - timedelta(hours=5, minutes=1)).isoformat()
        recent = (self.NOW - timedelta(hours=4, minutes=59)).isoformat()
        with tempfile.TemporaryDirectory() as directory:
            identity = self.write(directory)
        prior = lambda when: {identity: {'ok': True, 'fetched_at': when, 'data': self.USAGE, 'source': 'direct'}}
        headers = lambda when: {'a@example.invalid': {'observed_at': when, 'signals': signals}}
        self.assertFalse(self.collect(request, previous=prior(old))[0]['ok'])
        self.assertFalse(self.collect(request, proxy_quota=headers(old))[0]['ok'])
        self.assertEqual(self.collect(request, previous=prior(recent))[0]['source'], 'retained')
        self.assertEqual(self.collect(request, proxy_quota=headers(recent))[0]['source'], 'proxy_headers')


if __name__ == '__main__':
    unittest.main()
