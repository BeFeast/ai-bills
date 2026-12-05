"""Attempt identity property tests (docs/usage-attempt-identity.md); synthetic observations only.

Every scenario is replayed in every import order, with every row duplicated in place, with a
full re-import appended, and with a re-import under other client/account labels. Counts and
tokens must be identical in every variant; accounts must be identical across orders."""
import importlib.machinery
import itertools
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
DAY = '2026-09-30'
PRICES = {'fixture': {'in': 1, 'out': 2}}


def module(name):
    return importlib.machinery.SourceFileLoader(name.replace('-', '_'), str(ROOT / 'collector' / name)).load_module()


TAP = module('ai-usage-tap')
REPORT = module('ai-usage-report')
DIRECT = module('ai-usage-collect-direct')
REPORT.ROUTING_DB = None


def breakdown(uncached=10, read=2, write=0, out=5):
    return {'schema_version': 2, 'quality': 'complete', 'total_tokens': uncached + read + write + out,
            'input': {'uncached_tokens': uncached, 'cache_read_tokens': read, 'cache_write_tokens': write},
            'output': {'total_tokens': out, 'reasoning_tokens': 0}}


def proxy(number=1, *, ts='2026-09-30T10:00:00Z', correlation='correlation', request='downstream-request',
          upstream=None, account='proxy-account', tokens=None, complete=True, **extra):
    """A v2 ledger row exactly as the tap writes it."""
    record = dict(timestamp=ts, provider='fixture', source=account, model='fixture', request_id=request,
                  correlation_id=correlation, attempt_number=number, retry_round=0, api_key='client-a', **extra)
    if complete:
        record['token_breakdown'] = breakdown(**(tokens or {}))
    if upstream:
        record['response_headers'] = {'Request-Id': upstream}
    return TAP.project(record, {'client-a': 'consumer-a'})


def legacy(*, ts='2026-09-30T10:00:00Z', request='downstream-request', upstream=None, account='client-key:old',
           uncached=10, read=2, write=0, out=5, **extra):
    """A proxy row written before the envelope: no ledger_schema_version, no attempt telemetry."""
    return dict(ts=ts, via='proxy', client='client-key:old', provider='fixture', model='fixture', account=account,
                failed=False, status=None, request_id=request, upstream_request_id=upstream,
                in_uncached=uncached, cache_read=read, cache_write=write, out_total=out, **extra)


def native(message='message', *, ts='2026-09-30T10:00:30Z', upstream=None, account=None, uncached=10, read=2,
           write=0, out=5, session='session', kind='claude'):
    return dict(ts=ts, via='direct', client='host:claude', provider='fixture' if account else None, model='fixture',
                account=account, in_uncached=uncached, cache_read=read, cache_write=write, out_total=out,
                quality='client-log', schema=3, request_id=upstream, upstream_request_id=upstream,
                session=session, native_kind=kind, native_message_id=message, native_event_id=message + ts)


def relabel(row):
    """The same observation drained again under another keymap: labels change, ids do not."""
    changed = dict(row)
    if changed.get('client'):
        changed['client'] = changed['client'] + '-renamed'
    if changed.get('account'):
        changed['account'] = changed['account'] + '-renamed'
    return changed


class AttemptIdentityProperties(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        REPORT.LEDGER_DIR = self.directory.name
        REPORT.KEYMAP = str(Path(self.directory.name, 'no-keymap.json'))
        self.ledger = Path(self.directory.name, 'ledger-2026-09.jsonl')

    def summary(self, rows):
        self.ledger.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        original = REPORT.local_day
        with patch.object(REPORT, 'local_day', side_effect=lambda ts=None: DAY if ts is None else original(ts)):
            month = REPORT.rollup({}, PRICES, projects=[])['month']
        reconciliation = month['reconciliation']
        return {'requests': month['requests'], 'tokens_total': month['tokens_total'], 'counts': month['counts'],
                'token_usage_unknown': month['token_usage_unknown'], 'status': reconciliation['status'],
                'confirmed_requests': reconciliation['confirmed_requests'],
                'confirmed_tokens': reconciliation['confirmed_tokens'],
                'unreconciled_native': reconciliation['unreconciled_native_observations'],
                'unreconciled_legacy': reconciliation.get('unreconciled_legacy_observations', 0),
                'accounts': sorted((entry['name'], entry['tokens'], entry['requests']) for entry in month['by_account'])}

    def check(self, rows, **expected):
        """Every order and re-import variant gives `expected`; accounts agree across orders per variant."""
        variants = {'plain': lambda order: order,
                    'duplicated': lambda order: [row for row in order for _ in range(2)],
                    'reimported': lambda order: order + order,
                    'relabelled': lambda order: order + [relabel(row) for row in order]}
        accounts = {}
        for order in itertools.permutations(rows):
            for name, build in variants.items():
                actual = self.summary(build(list(order)))
                with self.subTest(variant=name, order=[rows.index(row) for row in order]):
                    for field, value in expected.items():
                        if field == 'accounts' and name == 'relabelled':
                            continue  # the winning copy may carry the new label; checked for stability below
                        self.assertEqual(actual[field], value, field)
                    self.assertEqual(accounts.setdefault(name, actual['accounts']), actual['accounts'])

    def test_incomplete_proxy_then_complete_proxy_then_native_counts_once(self):
        upstream = 'upstream-1'
        incomplete = proxy(upstream=upstream, complete=False, failed=True, fail={'status_code': 502})
        complete = proxy(upstream=upstream)
        observed = native(upstream=upstream)
        self.check([incomplete, complete, observed], requests=1, tokens_total=17, token_usage_unknown=0,
                   counts={'in_uncached': 10, 'cache_read': 2, 'cache_write': 0, 'out_total': 5},
                   status='observations_only', accounts=[('proxy-account', 17, 1)])

    def test_complete_native_replaces_incomplete_proxy_and_keeps_its_account(self):
        upstream = 'upstream-2'
        incomplete = proxy(upstream=upstream, complete=False)
        observed = native(upstream=upstream)
        self.check([incomplete, observed], requests=1, tokens_total=17, token_usage_unknown=0,
                   status='observations_only', accounts=[('proxy-account', 17, 1)])

    def test_native_snapshots_out_of_ts_order_keep_the_final_snapshot(self):
        snapshots = [native(ts='2026-09-30T10:00:01Z', out=1, account='native@example.test'),
                     native(ts='2026-09-30T10:00:02Z', out=5, account='native@example.test'),
                     native(ts='2026-09-30T10:00:03Z', out=9, account='native@example.test'),
                     native(ts='2026-09-30T10:00:03Z', out=7, account='native@example.test')]
        self.check(snapshots, requests=1, tokens_total=21, token_usage_unknown=0,
                   counts={'in_uncached': 10, 'cache_read': 2, 'cache_write': 0, 'out_total': 9},
                   accounts=[('native@example.test', 21, 1)])

    def test_legacy_copies_of_retries_attach_to_their_own_attempt(self):
        first = dict(ts='2026-09-30T10:00:00.120000Z')
        second = dict(ts='2026-09-30T10:00:01.480000Z')
        attempts = [proxy(1, failed=True, fail={'status_code': 502}, tokens=dict(uncached=3, read=0, write=0, out=0), **first),
                    proxy(2, account='fallback-account', **second)]
        copies = [legacy(uncached=3, read=0, write=0, out=0, **first), legacy(**second)]
        self.check(attempts + copies, requests=2, tokens_total=20, token_usage_unknown=0, unreconciled_legacy=0,
                   status='observations_only', accounts=[('fallback-account', 17, 1), ('proxy-account', 3, 1)])

    def test_legacy_copy_matching_two_attempts_is_unreconciled_not_guessed(self):
        same_instant = '2026-09-30T10:00:00Z'
        attempts = [proxy(1, ts=same_instant, failed=True), proxy(2, ts=same_instant, account='fallback-account')]
        self.check(attempts + [legacy(ts=same_instant)], requests=None, tokens_total=None, unreconciled_legacy=1,
                   unreconciled_native=0, status='partial', confirmed_requests=2, confirmed_tokens=34)

    def test_legacy_reimport_under_another_keymap_counts_once(self):
        old = legacy(upstream=None, account='client-key:old')
        renamed = legacy(upstream=None, account='client-key:new')
        untracked = proxy(correlation=None, account='consumer-renamed')  # v2 without attempt telemetry
        self.check([old, renamed, untracked], requests=1, tokens_total=17, token_usage_unknown=0)

    def test_fingerprint_join_is_one_to_one_and_order_independent(self):
        served = proxy(correlation='fingerprint')
        first = native('m1', ts='2026-09-30T10:01:00Z')
        second = native('m2', ts='2026-09-30T10:02:00Z')
        self.check([served, first, second], requests=None, status='partial', confirmed_requests=1,
                   confirmed_tokens=17, unreconciled_native=1, accounts=[('proxy-account', 17, 1)])

    def test_retry_chain_with_terminal_counts_each_attempt(self):
        attempts = [proxy(1, failed=True, fail={'status_code': 502}), proxy(2, failed=True, fail={'status_code': 429}),
                    proxy(3, account='fallback-account')]
        terminal = proxy(3, terminal={'reason': 'done', 'attempted': 3})
        self.check(attempts + [terminal], requests=3, tokens_total=51, token_usage_unknown=0,
                   accounts=[('fallback-account', 17, 1), ('proxy-account', 34, 2)])


class AttemptIdentityUnits(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        REPORT.LEDGER_DIR = DIRECT.LEDGER_DIR = self.directory.name
        REPORT.KEYMAP = str(Path(self.directory.name, 'no-keymap.json'))
        self.ledger = Path(self.directory.name, 'ledger-2026-09.jsonl')

    def test_request_id_alone_never_merges_retries(self):
        keys = [REPORT.attempt_keys(proxy(number)) for number in (1, 2)]
        self.assertNotEqual(keys[0]['C'], keys[1]['C'])
        self.assertEqual(keys[0]['R'], keys[1]['R'])  # same instant; only the anchor tells them apart
        self.assertNotIn('C', REPORT.attempt_keys(legacy()))

    def test_identity_ignores_labels(self):
        row = proxy()
        self.assertEqual(REPORT.attempt_keys(row), REPORT.attempt_keys(relabel(row)))

    def test_rows_are_emitted_in_ledger_order_and_the_index_is_removed(self):
        rows = [proxy(number, account=f'account-{number}') for number in range(1, 6)]
        self.ledger.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        scratch = Path(self.directory.name, 'scratch')
        scratch.mkdir()
        with patch.object(tempfile, 'tempdir', str(scratch)):
            emitted = list(REPORT.rows_for(None, keymap={}))
            self.assertEqual(os.listdir(scratch), [])
            stream = REPORT.rows_for(None, keymap={})
            next(stream)
            self.assertEqual(len(os.listdir(scratch)), 1)
            stream.close()
            self.assertEqual(os.listdir(scratch), [])
        self.assertEqual([row['attempt_number'] for row in emitted], [1, 2, 3, 4, 5])

    def test_direct_collector_ignores_incomplete_proxy_rows(self):
        rows = [proxy(upstream='incomplete-upstream', complete=False),
                proxy(2, upstream='complete-upstream'), legacy(upstream='legacy-upstream')]
        self.ledger.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        self.assertEqual(DIRECT.proxy_request_ids(), {'complete-upstream', 'legacy-upstream'})


if __name__ == '__main__':
    unittest.main()
