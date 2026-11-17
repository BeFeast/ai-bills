import importlib.machinery
import importlib.util
import io
import json
from contextlib import redirect_stdout
from pathlib import Path
import tempfile
import unittest
from urllib.error import HTTPError, URLError

loader = importlib.machinery.SourceFileLoader('quota_priority', str(Path(__file__).parents[1] / 'collector' / 'ai-quota-priority'))
spec = importlib.util.spec_from_loader(loader.name, loader)
qp = importlib.util.module_from_spec(spec)
loader.exec_module(qp)

NOW = 1_800_000_000.0
DAY = 86400
A = 'a@example.invalid'
B = 'b@example.invalid'
C = 'c@example.invalid'


def iso(epoch):
    from datetime import datetime, timezone
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat()


def claude_signals(used, reset, status=None, five=None):
    signals = {
        'Anthropic-Ratelimit-Unified-7d-Status': status or ('rejected' if used >= 1.0 else 'allowed'),
        'Anthropic-Ratelimit-Unified-7d-Utilization': str(used),
        'Anthropic-Ratelimit-Unified-7d-Reset': str(int(reset)),
    }
    if five:
        f_used, f_reset = five
        signals.update({
            'Anthropic-Ratelimit-Unified-5h-Status': 'rejected' if f_used >= 1.0 else 'allowed',
            'Anthropic-Ratelimit-Unified-5h-Utilization': str(f_used),
            'Anthropic-Ratelimit-Unified-5h-Reset': str(int(f_reset)),
        })
    return signals


def claude_auth(email, priority=None, signals=None, observed=NOW - 5, **extra):
    entry = {'name': 'claude-%s.json' % email.split('@')[0], 'provider': 'claude', 'email': email,
             'status': 'active', 'disabled': False, 'cooldowns': []}
    if priority is not None:
        entry['priority'] = priority
    if signals is not None:
        entry['quota'] = {'observed_at': iso(observed), 'signals': signals}
    entry.update(extra)
    return entry


def claude_snap(used_pct, reset, fetched=NOW - 60, five=None):
    return {'ok': True, 'fetched_at': iso(fetched), 'status': 200,
            'data': {'seven_day': {'utilization': used_pct, 'resets_at': iso(reset)},
                     'five_hour': None if five is None else {'utilization': five[0], 'resets_at': iso(five[1])}}}


def codex_snap(windows, fetched=NOW - 60, limit_reached=False):
    rate = {'allowed': True, 'limit_reached': limit_reached}
    for slot, (seconds, used, reset) in zip(('primary_window', 'secondary_window'), windows):
        rate[slot] = {'used_percent': used, 'limit_window_seconds': seconds, 'reset_at': int(reset)}
    return {'ok': True, 'fetched_at': iso(fetched), 'status': 200, 'data': {'rate_limit': rate}}


def plan_for(provider, files, snapshot=None, **kw):
    creds = qp.credentials_from({'files': files}, snapshot or {}, NOW)
    return qp.decide(provider, creds[provider], NOW, **kw)


def desired(plan):
    return {row.cred.email: row.desired for row in plan.rows}


class OrderingTests(unittest.TestCase):
    def test_earliest_weekly_reset_first_then_lower_exhausted_lowest(self):
        files = [claude_auth(A, signals=claude_signals(0.2, NOW + 5 * DAY)),
                 claude_auth(B, signals=claude_signals(0.9, NOW + 2 * DAY)),
                 claude_auth(C, signals=claude_signals(1.0, NOW + 1 * DAY))]
        plan = plan_for('claude', files)
        self.assertFalse(plan.frozen)
        self.assertEqual(desired(plan), {B: 30, A: 20, C: 0})

    def test_tie_keeps_current_order_both_ways(self):
        for top, other in ((A, B), (B, A)):
            files = [claude_auth(top, priority=20, signals=claude_signals(0.1, NOW + 3 * DAY + 60)),
                     claude_auth(other, priority=10, signals=claude_signals(0.1, NOW + 3 * DAY))]
            plan = plan_for('claude', files)
            self.assertEqual(desired(plan), {top: 20, other: 10})
            self.assertFalse(any(row.changed for row in plan.rows))

    def test_no_patch_when_desired_equals_current(self):
        files = [claude_auth(A, priority=20, signals=claude_signals(0.5, NOW + DAY)),
                 claude_auth(B, priority=0, signals=claude_signals(1.0, NOW + 4 * DAY))]
        plan = plan_for('claude', files)
        self.assertEqual([row.changed for row in plan.rows], [False, False])

    def test_disabled_credentials_are_left_alone(self):
        files = [claude_auth(A, signals=claude_signals(0.5, NOW + DAY)),
                 claude_auth(B, priority=7, signals=claude_signals(0.5, NOW + 3600), disabled=True)]
        plan = plan_for('claude', files)
        self.assertEqual(desired(plan), {A: 10})


class ExhaustionTests(unittest.TestCase):
    def test_fresh_429_signal_demotes_even_if_older_snapshot_shows_quota(self):
        files = [claude_auth(A, priority=20, signals=claude_signals(1.0, NOW + DAY), observed=NOW - 3),
                 claude_auth(B, priority=10, signals=claude_signals(0.4, NOW + 5 * DAY))]
        snapshot = {'claude_usage': {A: claude_snap(97.0, NOW + DAY, fetched=NOW - 300)}}
        plan = plan_for('claude', files, snapshot)
        self.assertEqual(desired(plan), {B: 20, A: 0})

    def test_fable_only_rejection_does_not_exhaust(self):
        signals = claude_signals(0.6, NOW + DAY)
        signals.update({'Anthropic-Ratelimit-Unified-7d_oi-Status': 'rejected',
                        'Anthropic-Ratelimit-Unified-Status': 'rejected'})
        plan = plan_for('claude', [claude_auth(A, signals=signals)])
        self.assertEqual(plan.rows[0].verdict.state, 'eligible')

    def test_five_hour_window_full_exhausts_until_its_reset(self):
        files = [claude_auth(A, signals=claude_signals(0.3, NOW + DAY, five=(1.0, NOW + 1800))),
                 claude_auth(B, signals=claude_signals(0.3, NOW + 2 * DAY))]
        plan = plan_for('claude', files)
        self.assertEqual(desired(plan), {B: 20, A: 0})
        self.assertEqual(plan.rows[1].verdict.until, NOW + 1800)

    def test_codex_proxy_gate_and_credential_cooldown_exhaust_model_cooldown_does_not(self):
        files = [
            {'name': 'codex-a.json', 'provider': 'codex', 'email': A, 'status': 'active', 'priority': 0,
             'quota_exhausted_until': iso(NOW + 3600)},
            {'name': 'codex-b.json', 'provider': 'codex', 'email': B, 'status': 'active',
             'cooldowns': [{'scope': 'credential', 'retry_at': iso(NOW + 600), 'reason': 'quota'}]},
            {'name': 'codex-c.json', 'provider': 'codex', 'email': C, 'status': 'active',
             'cooldowns': [{'scope': 'model', 'model_key': 'x', 'retry_at': iso(NOW + 600)}]},
        ]
        snapshot = {'codex_usage': {e: codex_snap([(604800, 10, NOW + 2 * DAY)]) for e in (A, B, C)}}
        plan = plan_for('codex', files, snapshot)
        self.assertEqual(desired(plan), {C: 30, A: 0, B: 0})

    def test_codex_plus_and_pro_windows_sorted_by_weekly_reset(self):
        snapshot = {'codex_usage': {
            A: codex_snap([(18000, 20, NOW + 3600), (604800, 16, NOW + 6 * DAY)]),   # plus: 5h + weekly
            B: codex_snap([(604800, 50, NOW + 2 * DAY)]),                            # pro: weekly only
        }}
        files = [{'name': 'codex-a.json', 'provider': 'codex', 'email': A, 'status': 'active'},
                 {'name': 'codex-b.json', 'provider': 'codex', 'email': B, 'status': 'active'}]
        self.assertEqual(desired(plan_for('codex', files, snapshot)), {B: 20, A: 10})
        snapshot['codex_usage'][A] = codex_snap([(18000, 100, NOW + 3600), (604800, 16, NOW + 6 * DAY)])
        snapshot['codex_usage'][B] = codex_snap([(604800, 50, NOW + 7 * DAY)])
        self.assertEqual(desired(plan_for('codex', files, snapshot)), {B: 20, A: 0})

    def test_codex_proxy_header_signals(self):
        signals = {'X-Codex-Primary-Used-Percent': '100', 'X-Codex-Primary-Window-Minutes': '300',
                   'X-Codex-Primary-Reset-At': str(int(NOW + 900)),
                   'X-Codex-Secondary-Used-Percent': '10', 'X-Codex-Secondary-Window-Minutes': '10080',
                   'X-Codex-Secondary-Reset-At': str(int(NOW + DAY))}
        files = [{'name': 'codex-a.json', 'provider': 'codex', 'email': A, 'status': 'active',
                  'quota': {'observed_at': iso(NOW - 10), 'signals': signals}}]
        verdict = plan_for('codex', files).rows[0].verdict
        self.assertEqual((verdict.state, verdict.until, verdict.weekly_reset), ('exhausted', NOW + 900, NOW + DAY))


class RecoveryTests(unittest.TestCase):
    def test_returns_after_reset_time_without_fresh_data(self):
        old = NOW - 2 * DAY
        files = [claude_auth(A, priority=0, signals=claude_signals(1.0, NOW - 60), observed=old),
                 claude_auth(B, priority=20, signals=claude_signals(0.2, NOW + 3 * DAY))]
        plan = plan_for('claude', files)
        self.assertFalse(plan.frozen)
        # A is eligible again; its new window resets a week later, so B (3 days) stays first.
        self.assertEqual(desired(plan), {B: 20, A: 10})
        self.assertEqual(plan.rows[1].verdict.state, 'eligible')
        self.assertEqual(plan.rows[1].verdict.weekly_reset, NOW - 60 + 7 * DAY)

    def test_stale_data_with_an_unrelated_rolled_window_stays_unknown(self):
        old = NOW - 3 * 3600
        signals = claude_signals(0.5, NOW + 2 * DAY, five=(0.3, NOW - 600))
        plan = plan_for('claude', [claude_auth(A, priority=10, signals=signals, observed=old)])
        self.assertTrue(plan.frozen)
        self.assertEqual(plan.rows[0].verdict.state, 'unknown')

    def test_manual_reset_seen_in_newer_snapshot(self):
        files = [claude_auth(A, priority=0, signals=claude_signals(1.0, NOW + 5 * DAY), observed=NOW - 900),
                 claude_auth(B, priority=20, signals=claude_signals(0.2, NOW + 6 * DAY))]
        snapshot = {'claude_usage': {A: claude_snap(3.0, NOW + 5 * DAY, fetched=NOW - 120)}}
        self.assertEqual(desired(plan_for('claude', files, snapshot)), {A: 20, B: 10})

    def test_snapshot_found_by_rename_proof_alias(self):
        alias = qp.hashlib.sha256(('oauth-account:claude:' + A).encode()).hexdigest()[:24]
        files = [claude_auth(A)]
        snapshot = {'claude_usage': {alias: claude_snap(10.0, NOW + DAY)}}
        self.assertEqual(plan_for('claude', files, snapshot).rows[0].verdict.state, 'eligible')


class StaleDataTests(unittest.TestCase):
    def test_stale_data_freezes_and_never_promotes(self):
        files = [claude_auth(A, priority=10, signals=claude_signals(0.2, NOW + DAY), observed=NOW - 3 * 3600),
                 claude_auth(B, priority=20, signals=claude_signals(0.2, NOW + 3 * DAY))]
        plan = plan_for('claude', files)
        self.assertTrue(plan.frozen)
        self.assertIn(A, plan.note)
        self.assertEqual(desired(plan), {A: 10, B: 20})

    def test_missing_data_for_all_changes_nothing(self):
        files = [claude_auth(A, priority=20), claude_auth(B, priority=10)]
        plan = plan_for('claude', files)
        self.assertTrue(plan.frozen)
        self.assertFalse(any(row.changed for row in plan.rows))

    def test_frozen_still_demotes_positively_exhausted(self):
        files = [claude_auth(A, priority=20, signals=claude_signals(1.0, NOW + DAY), observed=NOW - 2),
                 claude_auth(B, priority=10)]
        plan = plan_for('claude', files)
        self.assertTrue(plan.frozen)
        self.assertEqual(desired(plan), {A: 0, B: 10})


class FakeOpen:
    def __init__(self, files, fail=False, hold_patch=False):
        self.files = files
        self.fail = fail
        self.hold_patch = hold_patch
        self.patches = []
        self.headers = []

    def __call__(self, request, timeout):
        if self.fail:
            raise URLError('refused')
        self.headers.append((request.get_method(), {k.lower(): v for k, v in request.header_items()}))
        if request.get_method() == 'PATCH':
            self.patches.append(json.loads(request.data))
            if self.hold_patch:
                body = b'{"error":{"type":"managed_admission_hold","code":"authentication_failed"}}'
                raise HTTPError(request.full_url, 403, 'Forbidden', {}, io.BytesIO(body))
            return io.BytesIO(b'{"status":"ok"}')
        return io.BytesIO(json.dumps({'files': self.files}).encode())


class MainTests(unittest.TestCase):
    def run_main(self, fake, *extra, keys_text='APIKEY=synthetic-client\nMGMT=synthetic-mgmt\n'):
        with tempfile.TemporaryDirectory() as directory:
            keys = Path(directory) / 'keys'
            keys.write_text(keys_text)
            original = qp.urlopen
            qp.urlopen = fake
            out = io.StringIO()
            try:
                with redirect_stdout(out):
                    code = qp.main(['--keys-file', str(keys), '--snapshot', str(Path(directory) / 'none.json'), *extra])
            finally:
                qp.urlopen = original
        return code, out.getvalue()

    def files(self):
        return [claude_auth(A, signals=claude_signals(0.5, NOW + DAY), observed=qp.time.time()),
                claude_auth(B, priority=0, signals=claude_signals(1.0, qp.time.time() + 4 * DAY), observed=qp.time.time())]

    def test_dry_run_writes_nothing(self):
        fake = FakeOpen(self.files())
        code, out = self.run_main(fake, '--dry-run')
        self.assertEqual(code, 0)
        self.assertEqual(fake.patches, [])
        self.assertIn('0 -> 20 *', out)
        self.assertNotIn('synthetic-mgmt', out)

    def test_live_run_patches_only_changes(self):
        fake = FakeOpen(self.files())
        code, out = self.run_main(fake)
        self.assertEqual(code, 0)
        self.assertEqual(fake.patches, [{'name': 'claude-a.json', 'priority': 20}])
        self.assertNotIn('synthetic-mgmt', out)

    def test_patch_carries_management_bearer_and_client_key(self):
        fake = FakeOpen(self.files())
        code, out = self.run_main(fake)
        self.assertEqual(code, 0)
        patches = [h for m, h in fake.headers if m == 'PATCH']
        self.assertEqual(len(patches), 1)
        self.assertEqual(patches[0]['authorization'], 'Bearer synthetic-mgmt')
        self.assertEqual(patches[0]['x-api-key'], 'synthetic-client')
        gets = [h for m, h in fake.headers if m == 'GET']
        self.assertEqual(gets[0]['authorization'], 'Bearer synthetic-mgmt')
        self.assertNotIn('synthetic-client', out)

    def test_managed_admission_403_is_a_clear_error_and_exit_zero(self):
        files = self.files() + [claude_auth(C, signals=claude_signals(0.2, NOW + 2 * DAY), observed=qp.time.time())]
        fake = FakeOpen(files, hold_patch=True)
        code, out = self.run_main(fake)
        self.assertEqual(code, 0)
        self.assertIn('managed_admission_hold/authentication_failed', out)
        self.assertIn('X-Api-Key', out)
        self.assertEqual(len(fake.patches), 1, 'stops writing after the first held PATCH')
        self.assertIn('skipped (managed_admission_hold)', out)
        self.assertNotIn('synthetic-mgmt', out)
        self.assertNotIn('synthetic-client', out)

    def test_live_run_without_client_key_writes_nothing(self):
        fake = FakeOpen(self.files())
        code, out = self.run_main(fake, keys_text='MGMT=synthetic-mgmt\n')
        self.assertEqual(code, 2)
        self.assertEqual(fake.patches, [])
        self.assertIn('APIKEY', out)

    def test_dry_run_without_client_key_still_works(self):
        fake = FakeOpen(self.files())
        code, out = self.run_main(fake, '--dry-run', keys_text='MGMT=synthetic-mgmt\n')
        self.assertEqual(code, 0)
        self.assertIn('0 -> 20 *', out)

    def test_proxy_unreachable_exits_zero(self):
        code, out = self.run_main(FakeOpen([], fail=True))
        self.assertEqual(code, 0)
        self.assertIn('frozen', out)


if __name__ == '__main__':
    unittest.main()
