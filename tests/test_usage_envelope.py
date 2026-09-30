import copy
import io
from contextlib import redirect_stdout
import importlib.machinery
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent


def module(name):
    return importlib.machinery.SourceFileLoader(name.replace('-', '_'), str(ROOT / 'collector' / name)).load_module()


def event(number=1, account='account-a', **extra):
    return dict(timestamp='2026-09-30T10:00:00Z', provider='fixture', source=account,
                model='fixture', request_id='downstream-request', correlation_id='correlation',
                session_id='session', attempt_number=number, retry_round=0,
                token_breakdown={'schema_version': 2, 'quality': 'complete', 'total_tokens': 17,
                                 'input': {'uncached_tokens': 10, 'cache_read_tokens': 2, 'cache_write_tokens': 0},
                                 'output': {'total_tokens': 5, 'reasoning_tokens': 1}}, **extra)


class UsageEnvelopeTests(unittest.TestCase):
    def setUp(self):
        self.tap = module('ai-usage-tap')
        self.report = module('ai-usage-report')
        self.direct = module('ai-usage-collect-direct')
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        for item in (self.tap, self.report, self.direct):
            item.LEDGER_DIR = self.directory.name
        self.report.ROUTING_DB = None
        # Never read the operator keymap of the host running the tests.
        self.report.KEYMAP = str(Path(self.directory.name, 'no-keymap.json'))
        self.keymap = {'fixture-key': 'consumer-a'}
        self.prices = {'fixture': {'in': 1, 'out': 2}}

    def rollup(self):
        original = self.report.local_day
        with patch.object(self.report, 'local_day', side_effect=lambda ts=None: '2026-09-30' if ts is None else original(ts)):
            return self.report.rollup({}, self.prices, projects=[])['month']

    def test_versioned_envelope_preserves_unknown_metadata_and_strips_credentials(self):
        raw = event(api_key='fixture-key', accounting_version=9,
                    response_headers={'Request-Id': ['upstream'], 'Set-Cookie': 'private-cookie'},
                    future={'nested': [{'count': 4, 'Authorization': 'private-auth', 'api_key': 'nested-secret'}]},
                    request_headers={'Authorization': 'private-header'}, prompt='private-prompt')
        raw['token_breakdown']['future_bucket'] = {'tokens': 3}
        before = copy.deepcopy(raw)
        row = self.tap.project(raw, self.keymap)
        self.assertEqual(row['ledger_schema_version'], 2)
        self.assertEqual(row['schema'], 2)
        self.assertEqual(row['usage_event']['accounting_version'], 9)
        self.assertEqual(row['usage_event']['future'], {'nested': [{'count': 4}]})
        self.assertEqual(row['usage_event']['token_breakdown'], raw['token_breakdown'])
        self.assertEqual(row['client'], 'consumer-a')
        self.assertEqual(row['upstream_request_id'], 'upstream')
        serialized = json.dumps(row)
        for secret in ('fixture-key', 'private-', 'nested-secret'):
            self.assertNotIn(secret, serialized)
        self.assertEqual(raw, before)

    def test_retry_fallback_and_reimport_keep_physical_attempts(self):
        records = [event(1, api_key='fixture-key', failed=True, fail={'status_code': 502}),
                   event(2, api_key='fixture-key', failed=True, fail={'status_code': 429}),
                   event(3, 'account-b', api_key='fixture-key')]
        records[1]['retry_round'] = 1
        records[2]['retry_round'] = 1
        records[2]['fallback_reason'] = 'quota_cooldown'
        terminal = event(3, 'terminal', terminal={'reason': 'quota_cooldown', 'attempted': 3,
                                                'future_retry': {'mode': 'later'}}, failed=True)
        # Even malformed terminal token payloads must never add usage.
        self.tap.write(records + [terminal], self.keymap)
        first = self.rollup()
        self.tap.write(records + [terminal], self.keymap)
        self.assertEqual(self.rollup(), first)
        self.assertEqual((first['requests'], first['tokens_total'], first['failed']), (3, 51, 2))
        self.assertAlmostEqual(first['api_equivalent_usd'], .000060)  # report rounds each attempt to micro-dollars
        rows = list(self.report.rows_for(None))
        self.assertEqual([row['attempt_number'] for row in rows], [1, 2, 3])
        self.assertEqual(rows[-1]['retry_round'], 1)
        self.assertEqual(rows[-1]['fallback_reason'], 'quota_cooldown')
        ledger = Path(self.directory.name, 'ledger-2026-09.jsonl').read_text().splitlines()
        self.assertEqual(len(ledger), 8)
        self.assertEqual(json.loads(ledger[3])['terminal']['future_retry'], {'mode': 'later'})

    def test_terminal_only_is_retained_without_requests_tokens_cost_or_native_suppression(self):
        terminal = event(terminal={'reason': 'credentials_unavailable', 'attempted': 0},
                         response_headers={'request-id': 'upstream'}, failed=True)
        self.tap.write([terminal], {})
        summary = self.rollup()
        self.assertEqual((summary['requests'], summary['tokens_total'], summary['failed']), (0, 0, 0))
        self.assertEqual(summary['api_equivalent_usd'], 0)
        self.assertEqual(self.direct.proxy_request_ids(), set())
        native = dict(via='direct', client='native', native_kind='claude', native_message_id='message',
                      account='account-a', provider='fixture', upstream_request_id='upstream',
                      ts=terminal['timestamp'], model='fixture', in_uncached=10, cache_read=2, cache_write=0, out_total=5)
        path = Path(self.directory.name, 'ledger-2026-09.jsonl')
        with path.open('a') as stream:
            stream.write(json.dumps(native) + '\n')
        self.assertEqual((self.rollup()['requests'], self.rollup()['tokens_total']), (1, 17))

    def test_attempt_identity_is_scoped_by_consumer_session_provider_and_account(self):
        records = [event(api_key='one'), event(api_key='two'), event(api_key='one')]
        records[-1]['session_id'] = 'another-session'
        records += [dict(event(api_key='one'), provider='other'), event(account='other', api_key='one')]
        self.tap.write(records * 2, {'one': 'consumer-one', 'two': 'consumer-two'})
        self.assertEqual(self.rollup()['requests'], 5)

    def test_reimport_does_not_add_native_fingerprint_slots(self):
        proxy = event()
        self.tap.write([proxy, proxy], {})
        path = Path(self.directory.name, 'ledger-2026-09.jsonl')
        with path.open('a') as stream:
            for number in range(2):
                stream.write(json.dumps(dict(via='direct', client='native', session='session',
                                            native_message_id=str(number), native_kind='claude', account='account-a',
                                            model='fixture', ts=proxy['timestamp'],
                                            in_uncached=10, cache_read=2, cache_write=0, out_total=5)) + '\n')
        self.assertEqual(self.rollup()['requests'], 2)

    def test_unknown_failed_usage_and_new_token_schema_stay_unknown(self):
        missing = event(failed=True, fail={'status_code': 502})
        del missing['token_breakdown']
        unknown_schema = event(2)
        unknown_schema['token_breakdown']['schema_version'] = 99
        self.tap.write([missing, unknown_schema], {})
        rows = list(self.report.rows_for(None))
        self.assertIsNone(rows[0]['in_uncached'])
        self.assertEqual(rows[1]['usage_event']['token_breakdown']['schema_version'], 99)
        summary = self.rollup()
        self.assertEqual(summary['requests'], 2)
        self.assertEqual(summary['token_usage_unknown'], 2)
        self.assertIsNone(summary['tokens_total'])
        self.assertIsNone(summary['api_equivalent_usd'])
        self.assertIsNone(summary['marginal_usd'])
        self.assertEqual(summary['by_account'][0]['tokens'], 0)
        self.assertEqual(summary['reconciliation']['confirmed_tokens'], 0)

    def test_invalid_buckets_do_not_crash_or_match_known_native_usage(self):
        invalid = event()
        invalid['token_breakdown']['input']['uncached_tokens'] = '10'
        unsupported = event(2)
        unsupported['token_breakdown']['schema_version'] = 99
        self.tap.write([invalid, unsupported], {})
        summary = self.rollup()
        self.assertEqual(summary['reconciliation']['confirmed_tokens'], 7)
        self.assertIsNone(summary['tokens_total'])
        self.assertEqual(summary['token_usage_unknown'], 2)
        for row in self.report.rows_for(None):
            self.assertIsNone(self.report.fingerprint(row))
        path = Path(self.directory.name, 'ledger-2026-09.jsonl')
        with path.open('a') as stream:
            stream.write(json.dumps(dict(via='direct', client='native', session='session',
                                        native_message_id='message', native_kind='claude', account='account-a',
                                        model='fixture', ts=invalid['timestamp'],
                                        in_uncached=10, cache_read=2, cache_write=0, out_total=5)) + '\n')
        self.assertEqual(self.rollup()['requests'], 3)
        output = io.StringIO()
        with patch.object(self.report, 'load_pricing', return_value=({}, self.prices)), \
                patch.object(self.report, 'load_projects', return_value=[]), \
                patch('sys.argv', ['ai-usage-report', '--day', 'all', '--json']), redirect_stdout(output):
            self.report.main()
        groups = json.loads(output.getvalue())['groups']
        self.assertEqual(groups['unattributed']['token_usage_unknown'], 2)
        self.assertIsNone(groups['unattributed']['api_equivalent_usd'])

    def test_shared_dashboard_fixture_matches_the_real_report(self):
        missing = event(2, failed=True)
        del missing['token_breakdown']
        self.tap.write([event(), missing], {})
        expected = json.loads((ROOT / 'tests/fixtures/usage-envelope-incomplete.json').read_text())
        self.assertEqual(self.rollup(), expected)

    def test_legacy_rows_remain_readable_and_zero_usage_is_evidence(self):
        raw = event()
        del raw['token_breakdown']
        raw['tokens'] = {'input_tokens': 0, 'cache_read_tokens': 0, 'cache_creation_tokens': 0,
                         'output_tokens': 0, 'total_tokens': 0}
        self.tap.write([raw], {})
        summary = self.rollup()
        self.assertEqual(summary['requests'], 1)
        self.assertEqual(summary['tokens_total'], 0)
        self.assertEqual(summary['token_usage_unknown'], 0)
        legacy = dict(via='proxy', ts=raw['timestamp'], model='fixture', request_id='legacy-request', in_uncached=10)
        path = Path(self.directory.name, 'ledger-2026-09.jsonl')
        with path.open('a') as stream:
            stream.write(json.dumps(legacy) + '\n')
        self.assertEqual(self.rollup()['tokens_total'], 10)

    def report_json(self, by='client'):
        output = io.StringIO()
        with patch.object(self.report, 'load_pricing', return_value=({}, self.prices)), \
                patch.object(self.report, 'load_projects', return_value=[]), \
                patch('sys.argv', ['ai-usage-report', '--day', 'all', '--json', '--by', by]), redirect_stdout(output):
            self.report.main()
        return json.loads(output.getvalue())

    def test_envelope_never_carries_a_key_shaped_source(self):
        # The proxy reports the client key as `source` when no credential identity applies;
        # the envelope copy must be labelled exactly like the `account` column (#112).
        client_key = 'sk-fixture-client-key-0123456789abcdef'
        upstream_key = 'ak-fixture-upstream-key-0123456789abcdef'
        raw = event(account=client_key, api_key=client_key,
                    terminal={'reason': 'quota_cooldown', 'attempts': [{'source': upstream_key, 'status': 429}]})
        row = self.tap.project(raw, {client_key: 'consumer-a'})
        self.assertEqual(row['account'], 'client-key:consumer-a')
        self.assertEqual(row['usage_event']['source'], 'client-key:consumer-a')
        self.assertTrue(row['terminal']['attempts'][0]['source'].startswith('key:sha256:'))
        self.assertEqual(row['usage_event']['terminal']['attempts'][0]['source'], row['terminal']['attempts'][0]['source'])
        serialized = json.dumps(row)
        for secret in (client_key, upstream_key):
            self.assertNotIn(secret, serialized)
        unknown = self.tap.project(event(account=upstream_key), {})
        self.assertEqual(unknown['account'], unknown['usage_event']['source'])
        self.assertTrue(unknown['account'].startswith('key:sha256:'))
        self.assertEqual(self.tap.project(event(account='person@example.com'), {})['usage_event']['source'], 'person@example.com')

    def test_terminal_row_of_a_failed_attempt_is_not_a_second_failure(self):
        # Live shape: the failed attempt carries explicit zero usage, and the terminal row
        # repeats its correlation, attempt number and failed flag.
        zero = {'schema_version': 2, 'quality': 'complete', 'total_tokens': 0,
                'input': {'uncached_tokens': 0, 'cache_read_tokens': 0, 'cache_write_tokens': 0},
                'output': {'total_tokens': 0, 'reasoning_tokens': 0}}
        failed = dict(event(api_key='fixture-key', failed=True, fail={'status_code': 429}), token_breakdown=zero)
        terminal = dict(failed, terminal={'reason': 'quota_cooldown', 'attempted': 1, 'last_status_code': 429})
        self.tap.write([dict(event(api_key='fixture-key'), correlation_id='other'), failed, terminal], self.keymap)
        summary = self.rollup()
        self.assertEqual((summary['requests'], summary['failed'], summary['rate_limited']), (2, 1, 1))
        self.assertEqual((summary['tokens_total'], summary['token_usage_unknown']), (17, 0))
        self.assertEqual(summary['reconciliation']['status'], 'observations_only')
        group = self.report_json()['groups']['consumer-a']
        self.assertEqual((group['attempts'], group['ok']), (2, 1))
        ledger = Path(self.directory.name, 'ledger-2026-09.jsonl').read_text().splitlines()
        self.assertEqual(len(ledger), 3)  # the terminal summary stays in the append-only ledger

    def test_rows_with_and_without_envelope_fields_are_read_together(self):
        # A row written by the tap before the envelope: no ledger_schema_version, usage_event,
        # correlation_id, attempt_number, retry_round or terminal.
        before = dict(via='proxy', ts='2026-09-30T09:00:00Z', client='consumer-a', provider='fixture',
                      model='fixture', account='account-a', failed=False, status=None, request_id='old-request',
                      in_uncached=10, cache_read=2, cache_write=0, out_total=5, total=17, quality='complete', schema=2)
        failed_before = dict(before, request_id='old-failed', failed=True, status=502,
                             in_uncached=0, cache_read=0, cache_write=0, out_total=0, total=0)
        path = Path(self.directory.name, 'ledger-2026-09.jsonl')
        with path.open('a') as stream:
            for row in (before, before, failed_before):  # a legacy reimport still deduplicates by request id
                stream.write(json.dumps(row) + '\n')
        self.tap.write([event(api_key='fixture-key')], self.keymap)
        summary = self.rollup()
        self.assertEqual((summary['requests'], summary['failed'], summary['tokens_total']), (3, 1, 34))
        self.assertEqual(summary['token_usage_unknown'], 0)
        self.assertEqual(summary['reconciliation']['status'], 'observations_only')
        self.assertEqual(self.report_json()['groups']['consumer-a']['attempts'], 3)


if __name__ == '__main__':
    unittest.main()
