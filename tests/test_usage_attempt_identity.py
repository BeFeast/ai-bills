"""Attempt identity property tests (docs/usage-attempt-identity.md); synthetic observations only.

Every scenario is replayed in every import order, with every row duplicated in place, with a
full re-import appended, and with a re-import under other client/account labels. Counts and
tokens must be identical in every variant; accounts must be identical across orders."""
import importlib.machinery
import itertools
import sys
import json
import os
import tempfile
import time
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
DAY = '2026-09-30'
NOW = datetime(2026, 9, 30, 12, 0, tzinfo=timezone.utc)  # every fixture timestamp is inside the rolling 24 h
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
        with patch.object(REPORT, 'local_day', side_effect=lambda ts=None: DAY if ts is None else original(ts)), \
                patch.object(REPORT, 'utc_now', return_value=NOW):
            payload = REPORT.rollup({}, PRICES, projects=[])
        month, recent = payload['month'], payload['last_24h']
        reconciliation = month['reconciliation']
        return {'requests': month['requests'], 'tokens_total': month['tokens_total'], 'counts': month['counts'],
                'last_24h_requests': recent['reconciliation']['confirmed_requests'],
                'last_24h_tokens': recent['reconciliation']['confirmed_tokens'],
                'unreconciled_native_tokens': reconciliation['unreconciled_native_token_observations'],
                'unreconciled_legacy_tokens': reconciliation.get('unreconciled_legacy_token_observations', 0),
                'token_usage_unknown': month['token_usage_unknown'], 'status': reconciliation['status'],
                'confirmed_requests': reconciliation['confirmed_requests'],
                'confirmed_tokens': reconciliation['confirmed_tokens'],
                'unreconciled_native': reconciliation['unreconciled_native_observations'],
                'unreconciled_legacy': reconciliation.get('unreconciled_legacy_observations', 0),
                'accounts': sorted((entry['name'], entry['tokens'], entry['requests']) for entry in month['by_account'])}

    VARIANTS = {'plain': lambda order: order,
                'duplicated': lambda order: [row for row in order for _ in range(2)],
                'reimported': lambda order: order + order,
                'relabelled': lambda order: order + [relabel(row) for row in order]}

    def check(self, rows, variants=tuple(VARIANTS), **expected):
        """Every order and re-import variant gives `expected`; accounts agree across orders per variant."""
        accounts = {}
        for order in itertools.permutations(rows):
            for name in variants:
                build = self.VARIANTS[name]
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
                   unreconciled_native=0, status='partial', confirmed_requests=2, confirmed_tokens=34,
                   unreconciled_native_tokens=0, unreconciled_legacy_tokens=17)

    def test_unreconciled_native_and_legacy_tokens_stay_separate(self):
        same_instant = '2026-09-30T10:00:00Z'
        attempts = [proxy(1, ts=same_instant, failed=True), proxy(2, ts=same_instant, account='fallback-account')]
        stray = native('stray', ts='2026-09-30T11:00:00Z', out=9)  # no account, no join: unreconciled native
        self.check(attempts + [legacy(ts=same_instant), stray], requests=None, unreconciled_legacy=1, unreconciled_native=1,
                   unreconciled_native_tokens=21, unreconciled_legacy_tokens=17, confirmed_requests=2, confirmed_tokens=34)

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

    def test_fingerprint_join_crosses_pages_with_equal_timestamps(self):
        proxies = [proxy(correlation=f'p{i}', tokens={'out': i}) for i in range(1, 5)]
        natives = [native(f'n{i}', account='native@example.test', out=i) for i in range(1, 6)]
        rows = list(reversed(natives)) + proxies
        expected = self.summary(rows)
        self.assertEqual(expected['requests'], 5)
        self.assertEqual(expected['tokens_total'], 75)
        with patch.object(REPORT, 'IDENTITY_BATCH', 2):
            self.assertEqual(self.summary(rows), expected)

    def test_incremental_rollup_reconciles_late_copies_and_exact_window_boundaries(self):
        state = Path(self.directory.name, 'rollup.sqlite')
        first_clock = datetime(2026, 9, 30, 12, 0, 20, tzinfo=timezone.utc)
        previous = Path(self.directory.name, 'ledger-2026-09-29.jsonl')
        self.ledger.write_text('')
        original_day = REPORT.local_day

        def append(path, *rows):
            with path.open('a') as output:
                for row in rows:
                    output.write(json.dumps(row) + '\n')

        def both(clock):
            with patch.object(REPORT, 'utc_now', return_value=clock), patch.object(
                REPORT, 'local_day', side_effect=lambda ts=None: original_day(ts or clock.isoformat())
            ):
                cached = REPORT.incremental_rollup(state, {}, PRICES, projects=[])
                self.assertEqual(cached, REPORT.rollup({}, PRICES, projects=[]))
                return cached

        complete = proxy(correlation='joined', ts='2026-09-29T12:00:30Z', upstream='call')
        append(previous, proxy(correlation='joined', ts=complete['ts'], upstream='call', complete=False),
               proxy(correlation='fuzzy', ts='2026-09-29T12:00:45Z'))
        append(self.ledger, native('exact', upstream='call', account='native@example.test'),
               dict(native('no-time', account='native@example.test'), ts=None))
        cold = both(first_clock)
        self.assertEqual(cold['last_24h']['requests'], 2)

        # A late copy changes the winner and its date. An untimed copy can also acquire
        # a matching time from a different observation of the same message.
        append(self.ledger, complete, native('no-time', ts='2026-09-29T12:00:46Z',
                                              account='native@example.test', out=1))
        warm = both(first_clock)
        self.assertEqual(warm['last_24h']['requests'], 3)
        later = first_clock.replace(second=46)
        self.assertEqual(both(later)['last_24h']['requests'], 1)
        next_day = first_clock.replace(month=10, day=1)
        self.assertEqual(both(next_day)['today']['requests'], 0)

        # Replacing a partition invalidates the projection, including deltas on other files.
        self.ledger.unlink()
        append(self.ledger, proxy(correlation='other'))
        self.assertEqual(both(first_clock)['today']['requests'], 1)

        with patch.object(REPORT, 'ROLLUP_COMPONENT_LIMIT', 1):
            append(self.ledger, proxy(correlation='bulk-1'), proxy(correlation='bulk-2'))
            self.assertEqual(both(first_clock)['today']['requests'], 3)

        encoded = json.dumps(proxy(correlation='tail'))
        with self.ledger.open('a') as output:
            output.write(encoded[:-1])
        self.assertEqual(both(first_clock)['today']['requests'], 3)
        with self.ledger.open('a') as output:
            output.write(encoded[-1:])
        self.assertEqual(both(first_clock)['today']['requests'], 4)
        with self.ledger.open('a') as output:
            output.write('\n')
        append(self.ledger, proxy(correlation='after-tail'))
        self.assertEqual(both(first_clock)['today']['requests'], 5)

    # Review round on #170. Join keys are the union over all copies of one identity (design section 4).
    def test_native_snapshot_without_upstream_keeps_the_upstream_of_an_earlier_snapshot(self):
        served = proxy(upstream='up1')
        early = native('n1', ts='2026-09-30T10:00:30Z', upstream='up1', account='native@example.test')
        late = native('n1', ts='2026-09-30T10:00:40Z', out=10, account='native@example.test')  # updated tokens, no id
        self.check([served, early, late], requests=1, tokens_total=17, token_usage_unknown=0, status='observations_only',
                   accounts=[('proxy-account', 17, 1)])

    def test_upstream_only_on_the_incomplete_proxy_copy_still_joins(self):
        incomplete = proxy(upstream='up1', complete=False)
        complete = proxy()  # same attempt, the complete copy has no upstream id
        observed = native(upstream='up1', out=6, account='native@example.test')
        self.check([incomplete, complete, observed], requests=1, tokens_total=17, token_usage_unknown=0,
                   status='observations_only', accounts=[('proxy-account', 17, 1)])

    # The native/proxy join is strictly one-to-one (design section 5).
    def test_exactly_joined_proxy_never_absorbs_a_second_native(self):
        served = proxy(upstream='up1')
        joined = native('m1', upstream='up1', account='native@example.test')
        other = native('m2', ts='2026-09-30T10:01:00Z', upstream='up2', account='native@example.test')
        self.check([served, joined, other], requests=2, tokens_total=34, status='observations_only',
                   accounts=[('native@example.test', 17, 1), ('proxy-account', 17, 1)])

    def test_exactly_joined_proxy_is_no_fingerprint_candidate(self):
        served = proxy(upstream='up1')
        joined = native('m1', upstream='up1', account='native@example.test')
        other = native('m2', ts='2026-09-30T10:01:00Z', account='native@example.test')  # same buckets, no id
        self.check([served, joined, other], requests=2, tokens_total=34,
                   accounts=[('native@example.test', 17, 1), ('proxy-account', 17, 1)])

    def test_native_with_another_upstream_never_fingerprint_joins(self):
        served = proxy(upstream='up1')
        other = native('m2', ts='2026-09-30T10:01:00Z', upstream='up2')  # same buckets, different upstream call
        self.check([served, other], requests=None, status='partial', confirmed_requests=1, confirmed_tokens=17,
                   unreconciled_native=1, unreconciled_native_tokens=17)

    # Incomplete proxy evidence never accounts for a call; an unknown bucket never equals 0.
    def test_incomplete_legacy_proxy_yields_to_the_complete_native(self):
        incomplete = legacy(upstream='up1')
        del incomplete['out_total']
        observed = native(upstream='up1')
        self.check([incomplete, observed], requests=1, tokens_total=17, token_usage_unknown=0,
                   counts={'in_uncached': 10, 'cache_read': 2, 'cache_write': 0, 'out_total': 5},
                   accounts=[('client-key:old', 17, 1)])

    def test_missing_proxy_bucket_never_fingerprint_matches_an_explicit_zero(self):
        served = legacy()
        del served['cache_write']
        observed = native('m1', write=0)
        self.check([served, observed], requests=None, status='partial', confirmed_requests=1, confirmed_tokens=17,
                   unreconciled_native=1, unreconciled_native_tokens=17)

    def test_absent_bucket_matches_only_another_absent_bucket(self):
        served = legacy()
        del served['cache_write']
        observed = native('m1')
        del observed['cache_write']
        self.check([served, observed], requests=1, tokens_total=17, status='observations_only',
                   accounts=[('client-key:old', 17, 1)])

    # Time and byte-identical copies.
    def test_winner_without_ts_takes_the_time_of_the_dated_copy(self):
        dated = proxy(complete=False, ts='2026-09-30T10:00:00Z')
        undated = proxy()
        del undated['ts']
        self.check([dated, undated], requests=1, tokens_total=17, last_24h_requests=1, last_24h_tokens=17)

    def test_exact_join_winner_without_ts_takes_the_time_of_its_partner(self):
        served = proxy(upstream='up1')  # complete, wins the pair on rank, but has no time of its own
        del served['ts']
        observed = native('m1', upstream='up1', account='native@example.test')  # dated, equally complete
        self.check([served, observed], requests=1, tokens_total=17, status='observations_only',
                   last_24h_requests=1, last_24h_tokens=17, accounts=[('proxy-account', 17, 1)])

    # Review round 2 on #170: --day filters after identity resolution, so every day agrees with the month.
    def per_day(self, rows, days):
        """(requests, tokens) of confirmed rows that `--day` reads for each of `days`."""
        self.ledger.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        original = REPORT.local_day
        totals = {}
        with patch.object(REPORT, 'local_day', side_effect=lambda ts=None: DAY if ts is None else original(ts)):
            for day in days:
                confirmed = [row for row in REPORT.rows_for(day, keymap={})
                             if row.get('accounting_status') not in REPORT.UNRECONCILED_STATUSES]
                totals[day] = (len(confirmed), sum(sum(REPORT.known_token_counts(row).values()) for row in confirmed))
        return totals

    def check_days(self, rows, expected, month_requests, month_tokens):
        days = sorted(expected)
        for order in itertools.permutations(rows):
            for name, build in self.VARIANTS.items():
                variant = build(list(order))
                with self.subTest(variant=name, order=[rows.index(row) for row in order]):
                    actual = self.per_day(variant, days)
                    self.assertEqual(actual, expected)
                    month = self.summary(variant)
                    self.assertEqual((month['requests'], month['tokens_total']), (month_requests, month_tokens))
                    self.assertEqual(sum(value[0] for value in actual.values()), month['requests'])
                    self.assertEqual(sum(value[1] for value in actual.values()), month['tokens_total'])

    def test_day_filter_runs_after_the_winner_takes_its_time(self):
        dated = proxy(complete=False, ts='2026-09-29T10:00:00Z')  # incomplete copy on the previous day
        undated = proxy(ts='2026-09-29T10:00:00Z')
        del undated['ts']  # complete copy of the same C; without a time it would fall on "today"
        self.check_days([dated, undated], {'2026-09-29': (1, 17), DAY: (0, 0)}, 1, 17)

    def test_day_filter_sees_the_exact_join_partners_time(self):
        served = proxy(upstream='up1')
        del served['ts']
        observed = native('m1', ts='2026-09-29T10:00:30Z', upstream='up1', account='native@example.test')
        self.check_days([served, observed], {'2026-09-29': (1, 17), DAY: (0, 0)}, 1, 17)

    def test_byte_identical_rows_without_any_key_count_once(self):
        row = legacy()
        del row['ts']  # request_id alone is no key without the attempt's time
        self.check([row], variants=('plain', 'duplicated', 'reimported'), requests=1, tokens_total=17)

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

    def test_day_report_resolves_copies_written_to_another_month_partition(self):
        # The complete copy sits in the August partition, an incomplete copy of the same
        # attempt was written days later into September. `--day` for a September day must
        # still see the August copy, or the loser would count on its own day.
        winner = proxy(ts='2026-08-31T12:00:00Z')
        loser = proxy(complete=False, ts='2026-09-03T12:00:00Z')
        Path(self.directory.name, 'ledger-2026-08.jsonl').write_text(json.dumps(winner) + '\n')
        self.ledger.write_text(json.dumps(loser) + '\n')
        self.assertEqual(list(REPORT.rows_for('2026-09-03', keymap={})), [])
        self.assertEqual(len(list(REPORT.rows_for('2026-08-31', keymap={}))), 1)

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

    def test_direct_collector_ignores_incomplete_legacy_proxy_rows(self):
        missing = legacy(upstream='legacy-missing-out')
        del missing['out_total']
        rows = [missing, legacy(upstream='legacy-null-write', write=None), legacy(upstream='legacy-complete')]
        self.ledger.write_text(''.join(json.dumps(row) + '\n' for row in rows))
        self.assertEqual(DIRECT.proxy_request_ids(), {'legacy-complete'})


def exact_pairs(count):
    """`count` incomplete proxy attempts, each with a complete native row for the same upstream call:
    every pair is an exact join the native wins, so the account carry runs for every row."""
    template = proxy(complete=False)
    rows = []
    for number in range(count):
        ts = f'2026-09-30T{number % 24:02d}:{number % 60:02d}:{number // 60 % 60:02d}.{number:06d}Z'
        rows.append(dict(template, ts=ts, correlation_id=f'correlation-{number}', request_id=f'request-{number}',
                         upstream_request_id=f'upstream-{number}'))
        rows.append(native(f'message-{number}', ts=ts, upstream=f'upstream-{number}'))
    return rows


class AttemptIdentityPerformance(unittest.TestCase):
    PAIRS = 10_000

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        REPORT.LEDGER_DIR = self.directory.name

    def elapsed(self, count):
        """Seconds spent in resolve() (the joins), and the rows the report then emits."""
        Path(self.directory.name, 'ledger-2026-09.jsonl').write_text(
            ''.join(json.dumps(row) + '\n' for row in exact_pairs(count)))
        files = list(REPORT.ledger_files())
        with tempfile.TemporaryDirectory() as scratch:
            index = REPORT.AttemptIndex(scratch)
            try:
                index.load(REPORT.ledger_rows(files))
                started = time.perf_counter()
                index.resolve()
                elapsed = time.perf_counter() - started
                emitted = list(REPORT._selected(REPORT.ledger_rows(files), index.kept()))
            finally:
                index.close()
        self.assertEqual(len(emitted), count)
        self.assertTrue(all(row['account'] == 'proxy-account' for row in emitted))
        return elapsed

    def test_exact_join_carry_is_not_quadratic(self):
        small, large = self.elapsed(self.PAIRS // 10), self.elapsed(self.PAIRS)
        print(f'resolve: {self.PAIRS // 10} exact pairs {small:.2f} s, {self.PAIRS} exact pairs {large:.2f} s', file=sys.stderr)
        # Linear work grows 10x; the correlated carry over unindexed pairs grew ~70x (3.4 s at 10 000 pairs).
        self.assertLess(large, max(small, 0.05) * 25)


if __name__ == '__main__':
    unittest.main()
