"""Bounded rollup regression tests; fixtures contain synthetic observations only."""
import importlib.machinery
import json
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / 'tests/fixtures/rollup'
NOW = datetime(2026, 11, 1, 10, tzinfo=timezone.utc)
MODELS = {'priced': {'in': 1, 'out': 2}, 'gpt-5.1': {'in': 2, 'out': 4}}
PROJECTS = [{'project': 'native-project', 'client': 'native'}]


IDENTITY_ROWS = 50_000
RSS_GROWTH_BUDGET_MIB = 12  # docs/usage-attempt-identity.md, section 6

# Runs in a fresh interpreter so peak RSS belongs to this measurement only. Peak RSS covers
# Python objects and SQLite's page cache alike. Pass "trace" to also report the Python heap
# peak (tracemalloc slows the run several times, so the test does not).
MEASURE = r"""
import importlib.machinery, json, resource, sys, tracemalloc
report = importlib.machinery.SourceFileLoader('measured_report', sys.argv[1]).load_module()
report.LEDGER_DIR, report.ROUTING_DB = sys.argv[2], None
trace = sys.argv[3:] == ['trace']
if trace:
    tracemalloc.start()
rows = tokens = 0
for row in report.rows_for(None, keymap={}):
    rows += 1
    tokens += sum(report.known_token_counts(row).values())
heap = tracemalloc.get_traced_memory()[1] if trace else None
print(json.dumps({'rows': rows, 'tokens': tokens, 'heap': heap, 'rss_kib': resource.getrusage(resource.RUSAGE_SELF).ru_maxrss}))
"""


def synthetic_ledger(path, total):
    """`total` lines mixing what the identity index has to resolve: retried v2 attempts with
    upstream ids, legacy copies, a re-imported attempt, exact-join native rows with streamed
    snapshots and fingerprint-join native rows without ids."""
    written = 0
    request = 0
    with open(path, 'w') as stream:
        def emit(row):
            nonlocal written
            if written < total:
                stream.write(json.dumps(row) + '\n')
                written += 1
        while written < total:
            request += 1
            ts = f'2026-10-{1 + request % 28:02d}T{request % 24:02d}:{request % 60:02d}:{(request * 7) % 60:02d}.{request % 1_000_000:06d}Z'
            tokens = dict(in_uncached=request % 997, cache_read=request % 13, cache_write=0, out_total=1 + request % 89)
            base = dict(ts=ts, via='proxy', provider='fixture', model='priced', client='client', account=f'account-{request % 5}',
                        request_id=f'request-{request}', **tokens)
            attempts = 2 if request % 5 == 0 else 1
            for number in range(1, attempts + 1):
                emit(dict(base, ledger_schema_version=2, schema=2, quality='complete', correlation_id=f'correlation-{request}',
                          attempt_number=number, upstream_request_id=f'upstream-{request}-{number}'))
            if request % 10 == 0:
                emit(dict(base, upstream_request_id=f'upstream-{request}-1'))   # legacy copy
            if request % 11 == 0:
                emit(dict(base, ledger_schema_version=2, schema=2, quality='complete', correlation_id=f'correlation-{request}',
                          attempt_number=1, upstream_request_id=f'upstream-{request}-1', account='renamed'))  # re-import
            if request % 3 == 0:
                for snapshot in range(1 + request % 2):
                    emit(dict(tokens, ts=ts, via='direct', model='priced', client='host:claude', session=f'session-{request % 50}',
                              native_kind='claude', native_message_id=f'message-{request}', account='native@example.test',
                              upstream_request_id=f'upstream-{request}-1', out_total=tokens['out_total'] - snapshot))
            if request % 7 == 0:
                emit(dict(tokens, ts=ts, via='direct', model='priced', client='host:claude', session='fingerprint',
                          native_kind='claude', native_message_id=f'print-{request}', account='native@example.test'))


def measure(directory, *extra, report=ROOT / 'collector/ai-usage-report'):
    output = subprocess.run([sys.executable, '-c', MEASURE, str(report), str(directory), *extra],
                            check=True, capture_output=True, text=True).stdout
    return json.loads(output.strip().splitlines()[-1])


def report_module():
    report = importlib.machinery.SourceFileLoader('rollup_report', str(ROOT / 'collector/ai-usage-report')).load_module()
    report.REPORT_TZ = ZoneInfo('Asia/Jerusalem')
    report.ROUTING_DB = None
    report.KEYMAP = str(FIXTURE / 'absent-keymap.json')
    return report


class RollupMemoryTests(unittest.TestCase):
    def test_rollup_matches_pre_streaming_golden(self):
        report = report_module()
        report.LEDGER_DIR = str(FIXTURE)
        original = report.local_day
        with patch.object(report, 'local_day', side_effect=lambda ts=None: original(ts or NOW.isoformat())), patch.object(report, 'utc_now', return_value=NOW):
            actual = report.rollup({}, MODELS, projects=PROJECTS)
        self.assertEqual(actual, json.loads((FIXTURE / 'expected.json').read_text()))

    def test_old_and_future_partitions_are_never_opened(self):
        report = report_module()
        with tempfile.TemporaryDirectory() as directory:
            report.LEDGER_DIR = directory
            for month in ('2020-01', '2026-09', '2026-10', '2026-11', '2027-01'):
                (Path(directory) / f'ledger-{month}.jsonl').write_text('{}\n')
            opened = []
            real_open = open
            def checked_open(path, *args, **kwargs):
                opened.append(Path(path).name)
                self.assertNotIn(Path(path).name, ('ledger-2020-01.jsonl', 'ledger-2027-01.jsonl'))
                return real_open(path, *args, **kwargs)
            original = report.local_day
            with patch('builtins.open', side_effect=checked_open), patch.object(report, 'utc_now', return_value=NOW), patch.object(report, 'local_day', side_effect=lambda ts=None: original(ts or NOW.isoformat())):
                report.rollup({}, MODELS, projects=[])
            self.assertIn('ledger-2026-09.jsonl', opened)  # timezone/fingerprint halo
            self.assertIn('ledger-2026-11.jsonl', opened)

    def test_month_is_preserved_with_a_short_trend_and_timezone_boundary(self):
        report = report_module()
        with tempfile.TemporaryDirectory() as directory:
            report.LEDGER_DIR = directory
            row = dict(ts='2026-10-31T22:01:00Z', via='proxy', model='priced', in_uncached=5)
            (Path(directory) / 'ledger-2026-10.jsonl').write_text(json.dumps(row))
            original = report.local_day
            with patch.object(report, 'utc_now', return_value=NOW), patch.object(report, 'local_day', side_effect=lambda ts=None: original(ts or NOW.isoformat())):
                result = report.rollup({}, MODELS, days=0, projects=[])
            self.assertEqual(result['month']['tokens_total'], 5)
            self.assertEqual(result['today']['tokens_total'], 5)
            self.assertEqual(result['last_24h']['tokens_total'], 5)

    def test_routing_consumes_bounded_batches_and_preserves_order(self):
        report = report_module()
        consumed = []
        def source():
            for value in range(1201):
                consumed.append(value)
                yield {'value': value}
        with patch.object(report, 'attribute_routing', side_effect=lambda rows: rows) as route:
            stream = report.routed_rows(source())
            self.assertEqual(next(stream), {'value': 0})
            self.assertLessEqual(len(consumed), 400)
            self.assertEqual([row['value'] for row in stream], list(range(1, 1201)))
            self.assertTrue(all(len(call.args[0]) <= 400 for call in route.call_args_list))

    def test_appends_between_passes_do_not_change_the_snapshot(self):
        report = report_module()
        with tempfile.TemporaryDirectory() as directory:
            report.LEDGER_DIR = directory
            path = Path(directory) / 'ledger-2026-11.jsonl'
            row = dict(via='direct', native_kind='codex', native_message_id='message', ts=NOW.isoformat(), out_total=1)
            path.write_text(json.dumps(row) + '\n')
            original = report.ledger_rows
            calls = []
            def read(files, day=None):
                calls.append(True)
                if len(calls) == 2:
                    with path.open('a') as fh:
                        fh.write(json.dumps(dict(row, out_total=99)) + '\n')
                yield from original(files, day)
            with patch.object(report, 'ledger_rows', side_effect=read):
                rows = list(report.rows_for(None, keymap={}))
            self.assertEqual([row['out_total'] for row in rows], [1])

    def test_identity_index_memory_is_bounded_at_50k_rows(self):
        results = {}
        for rows in (IDENTITY_ROWS // 10, IDENTITY_ROWS):
            with tempfile.TemporaryDirectory() as directory:
                synthetic_ledger(Path(directory) / 'ledger-2026-10.jsonl', rows)
                results[rows] = measure(directory)
        small, large = results[IDENTITY_ROWS // 10], results[IDENTITY_ROWS]
        print(f"identity index: {IDENTITY_ROWS} rows -> {large['rows']} kept, "
              f"peak RSS {small['rss_kib'] / 1024:.1f} MiB at {IDENTITY_ROWS // 10} rows -> {large['rss_kib'] / 1024:.1f} MiB",
              file=sys.stderr)
        self.assertGreater(large['rows'], IDENTITY_ROWS // 2)
        self.assertLess(large['rss_kib'] - small['rss_kib'], RSS_GROWTH_BUDGET_MIB * 1024)


if __name__ == '__main__':
    unittest.main()
