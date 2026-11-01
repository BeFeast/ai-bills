"""Bounded rollup regression tests; fixtures contain synthetic observations only."""
import importlib.machinery
import json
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


if __name__ == '__main__':
    unittest.main()
