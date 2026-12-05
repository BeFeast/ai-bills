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
                model='fixture', request_id=f'downstream-request-{number}', correlation_id='correlation',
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

    def test_usage_event_is_an_allow_list_that_never_hashes_ids_or_models(self):
        # The manager's design: usage_event is built from an explicit allow-list, so a
        # transport payload (headers, prompt) or an unknown future field never reaches it
        # by construction, and the ids/model it does carry are copied verbatim — never run
        # through the key-shaped-token heuristic that previously mis-hashed a long id.
        long_model = 'claude-opus-4-5-20251101-fixture-model-0123456789'
        uuid_correlation = '123e4567-e89b-12d3-a456-426614174000'
        long_session = 'session-0123456789abcdef0123456789ab'
        long_request = 'req-0123456789abcdef0123456789abcdef'
        raw = event(api_key='fixture-key', accounting_version=9,
                    response_headers={'Request-Id': ['upstream'], 'Set-Cookie': 'private-cookie'},
                    future={'nested': [{'count': 4, 'Authorization': 'private-auth', 'api_key': 'nested-secret'}]},
                    request_headers={'Authorization': 'private-header'}, prompt='private-prompt')
        raw.update(model=long_model, correlation_id=uuid_correlation, session_id=long_session, request_id=long_request)
        raw['token_breakdown']['future_bucket'] = {'tokens': 3}
        before = copy.deepcopy(raw)
        row = self.tap.project(raw, self.keymap)
        self.assertEqual(row['ledger_schema_version'], 2)
        self.assertEqual(row['schema'], 2)
        # ids and the model id survive verbatim: never hashed, even though they are long
        # and alphanumeric enough to have matched the old opaque-secret heuristic.
        self.assertEqual(row['usage_event']['model'], long_model)
        self.assertEqual(row['usage_event']['correlation_id'], uuid_correlation)
        self.assertEqual(row['usage_event']['session_id'], long_session)
        self.assertEqual(row['usage_event']['request_id'], long_request)
        # token_breakdown is typed: known buckets survive, an unknown one is dropped.
        expected_breakdown = copy.deepcopy(raw['token_breakdown'])
        del expected_breakdown['future_bucket']
        self.assertEqual(row['usage_event']['token_breakdown'], expected_breakdown)
        # fields outside the allow-list never reach the envelope, known or not.
        for field in ('accounting_version', 'future', 'response_headers', 'request_headers', 'prompt', 'api_key'):
            self.assertNotIn(field, row['usage_event'])
        self.assertEqual(row['client'], 'consumer-a')
        self.assertEqual(row['upstream_request_id'], 'upstream')
        serialized = json.dumps(row)
        for secret in ('fixture-key', 'private-', 'nested-secret'):
            self.assertNotIn(secret, serialized)
        self.assertEqual(raw, before)

    def test_retry_fallback_and_reimport_keep_attempts_and_drop_unknown_terminal_fields(self):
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
        # terminal_summary copies allow-listed typed fields only.
        self.assertEqual(json.loads(ledger[3])['terminal'], {'reason': 'quota_cooldown', 'attempted': 3})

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

    def test_error_bodies_and_terminal_messages_are_never_copied_at_all(self):
        # CLIProxyAPI puts upstream error text into fail.body and a terminal summary's
        # message, and both have carried an echoed-back credential. The manager's fix is
        # not to scrub-and-keep that free text but to never copy it: only a fixed status
        # category survives. `source` is still a compound "Bearer <key>" that whole-field
        # masking alone would skip (the space); the last-resort scrubber must still catch it.
        bearer_key = 'sk-fixture-bearer-0123456789abcdef'
        opaque = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8'
        raw = event(account=f'Bearer {bearer_key}',
                    fail={'status_code': 401, 'body': f'upstream rejected credentials: Bearer {bearer_key}'},
                    terminal={'reason': 'auth_failed', 'attempted': 1,
                              'message': f'retry denied, x-api-key: {opaque} was rejected'})
        row = self.tap.project(raw, {})
        serialized = json.dumps(row)
        for secret in (bearer_key, opaque):
            self.assertNotIn(secret, serialized)
        self.assertTrue(row['account'].startswith('Bearer key:sha256:'))
        self.assertTrue(row['usage_event']['source'].startswith('Bearer key:sha256:'))
        self.assertNotIn('body', row['usage_event']['fail'])
        self.assertEqual(row['usage_event']['fail']['status_code'], 401)
        self.assertEqual(row['usage_event']['fail']['category'], 'auth_failed')
        self.assertNotIn('message', row['terminal'])
        self.assertNotIn('message', row['usage_event']['terminal'])
        self.assertEqual(row['terminal']['attempted'], 1)
        self.assertEqual(row['usage_event']['terminal'], row['terminal'])

    def test_embedded_key_in_json_encoded_source_is_masked(self):
        key = 'sk-fixture-embedded-0123456789abcdef'
        source = 'operator@example.com {"x-api-key": "%s"}' % key
        row = self.tap.project(event(account=source), {})
        serialized = json.dumps(row)
        self.assertNotIn(key, serialized)
        self.assertIn('key:sha256:', row['account'])
        self.assertIn('operator@example.com', row['account'])

    def test_embedded_key_in_percent_encoded_query_param_is_masked(self):
        key = 'sk-fixture-percent-0123456789abcdef'
        source = 'operator@example.com https://upstream/v1?x-api-key%3D' + key
        row = self.tap.project(event(account=source), {})
        self.assertNotIn(key, json.dumps(row))
        self.assertIn('key:sha256:', row['account'])

    def test_short_x_api_key_header_value_is_masked(self):
        source = 'operator@example.com x-api-key: abc12'
        row = self.tap.project(event(account=source), {})
        self.assertNotIn('abc12', json.dumps(row))

    def test_key_split_across_a_newline_is_masked(self):
        key = 'sk-fixture-wrapped-0123456789abcdef'
        half = len(key) // 2
        source = 'operator@example.com x-api-key: ' + key[:half] + '\n' + key[half:]
        row = self.tap.project(event(account=source), {})
        serialized = json.dumps(row)
        self.assertNotIn(key[:half], serialized)
        self.assertNotIn(key[half:], serialized)

    def test_source_containing_at_sign_never_bypasses_scrubbing(self):
        # The old bug: any `source` containing '@' skipped scrubbing entirely. An
        # e-mail-like label must still be published as-is, but a key-shaped token
        # elsewhere in the same string must still be masked.
        key = 'sk-fixture-companion-0123456789abcdef'
        source = 'operator@example.com key=' + key
        row = self.tap.project(event(account=source), {})
        self.assertNotIn(key, json.dumps(row))
        self.assertIn('operator@example.com', row['account'])
        self.assertIn('key:sha256:', row['account'])

    def test_unpriced_never_grows_for_incomplete_evidence_without_an_unpriced_request(self):
        # A model with a confirmed tariff but one invalid token bucket is incomplete, not
        # unpriced: it must not appear in `unpriced` while `unpriced_requests` stays at 0.
        incomplete = event()
        incomplete['token_breakdown']['input']['uncached_tokens'] = 'not-a-number'
        self.tap.write([incomplete], {})
        summary = self.rollup()
        self.assertEqual(summary['unpriced'], {})
        self.assertEqual(summary['unpriced_requests'], 0)
        self.assertGreater(summary['token_usage_unknown'], 0)

    def test_terminal_row_of_a_failed_attempt_is_not_a_second_failure(self):
        # Live shape: the failed attempt carries explicit zero usage, and the terminal row
        # repeats its correlation, attempt number and failed flag.
        zero = {'schema_version': 2, 'quality': 'complete', 'total_tokens': 0,
                'input': {'uncached_tokens': 0, 'cache_read_tokens': 0, 'cache_write_tokens': 0},
                'output': {'total_tokens': 0, 'reasoning_tokens': 0}}
        failed = dict(event(api_key='fixture-key', failed=True, fail={'status_code': 429}), token_breakdown=zero)
        terminal = dict(failed, terminal={'reason': 'quota_cooldown', 'attempted': 1, 'last_status_code': 429})
        other = dict(event(api_key='fixture-key'), correlation_id='other', request_id='other-request')
        self.tap.write([other, failed, terminal], self.keymap)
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

    def test_typed_schema_never_coerces_and_nulls_what_fails(self):
        raw = dict(event(api_key='fixture-key', latency_ms=1.5, ttft_ms=-1, auth_index=7, policy_version='policy.v3',
                         fail={'status_code': '429', 'code': 'RESOURCE_EXHAUSTED', 'extra': 'dropped'}),
                   attempt_number='2', retry_round=True, provider='Fixture Provider')
        raw['token_breakdown']['input']['uncached_tokens'] = '10'
        row = self.tap.project(raw, self.keymap)
        for field in ('attempt_number', 'retry_round', 'latency_ms', 'ttft_ms', 'provider', 'status', 'in_uncached'):
            self.assertIsNone(row[field], field)
        self.assertEqual((row['auth_index'], row['policy_version']), (7, 'policy.v3'))
        self.assertEqual(row['usage_event']['fail'], {'status_code': None, 'category': 'unknown', 'code': None})
        self.assertIsNone(row['usage_event']['token_breakdown']['input']['uncached_tokens'])
        self.assertEqual(row['cache_read'], 2)
        # A non-string source or keymap label is null, never str()-ed.
        odd = self.tap.project(event(account=12345, api_key='fixture-key'), {'fixture-key': {'label': 'x'}})
        self.assertIsNone(odd['account'])
        self.assertIsNone(odd['usage_event']['source'])
        self.assertIsNone(odd['client'])
        self.assertEqual(self.tap.project(event(api_key=['unhashable']), self.keymap)['client'], 'unattributed')

    def test_endpoint_is_reduced_to_a_path_template(self):
        template = self.tap.endpoint_template
        self.assertEqual(template('POST /v1/messages?beta=true'), 'POST /v1/messages')
        self.assertEqual(template('https://internal.example/v1/files/123/content?key=abc#frag'), '/v1/files/{id}/content')
        self.assertEqual(template('/v1beta/models/gemini-2.5-pro:generateContent'), '/v1beta/models/gemini-2.5-pro:generateContent')
        self.assertEqual(template('/v1/threads/123e4567-e89b-12d3-a456-426614174000/runs'), '/v1/threads/{id}/runs')
        self.assertEqual(template('/v1/keys/sk-fixture-0123/usage'), '/v1/keys/{param}/usage')
        self.assertEqual(template('/v1/x/Zx9q8w7e6r5t4y3u2i1o0pQ/y'), '/v1/x/{param}/y')
        self.assertEqual(template('/v1/a%20b'), '/v1/{param}')
        for invalid in ('v1/messages', 'FETCH /v1/messages', 'POST /v1/a b', 42, None, ['/v1']):
            self.assertIsNone(template(invalid), invalid)

    def test_invalid_schema_or_quality_withholds_every_token_bucket(self):
        # A null schema/quality reads back as "supported and complete", so a value that
        # fails validation must not leave the buckets looking like confirmed usage.
        bad_quality = event()
        bad_quality['token_breakdown']['quality'] = 'Complete!'
        bad_schema = event(2)
        bad_schema['token_breakdown']['schema_version'] = '2'
        broken = dict(event(3), token_breakdown='not-an-object')
        rows = [self.tap.project(raw, {}) for raw in (bad_quality, bad_schema, broken)]
        for row in rows:
            self.assertEqual([row[f] for f in ('in_uncached', 'cache_read', 'cache_write', 'out_total', 'total')], [None] * 5)
            self.assertFalse(self.report.token_usage_known(row))
        self.tap.write([bad_quality, bad_schema, broken], {})
        summary = self.rollup()
        self.assertEqual((summary['requests'], summary['token_usage_unknown'], summary['tokens_total']), (3, 3, None))

    def test_malformed_terminal_still_closes_a_request_without_copying_it(self):
        raw = event(terminal='retry denied: Bearer sk-fixture-terminal-0123456789')
        row = self.tap.project(raw, {})
        self.assertEqual((row['terminal'], row['usage_event']['terminal']), ({}, {}))
        self.tap.write([raw], {})
        self.assertEqual(self.rollup()['requests'], 0)

    def test_trailing_newline_never_passes_a_typed_pattern_and_invalid_failed_is_null(self):
        # `$` also matches before a final newline; every typed pattern must be a full match.
        self.assertIsNone(self.tap.typed_code('rate_limited\n'))
        self.assertIsNone(self.tap.typed_id('upstream-1\n'))
        self.assertIsNone(self.tap.typed_model('fixture\n'))
        self.assertEqual(self.tap.typed_code('rate_limited'), 'rate_limited')
        # Real request ids are UUIDs or prefixed; a bare 32+ run is not kept as an id.
        self.assertEqual(self.tap.typed_id('3f2a9c1e-5b2d-4086-ab90-cd1e7f3a9c1e'), '3f2a9c1e-5b2d-4086-ab90-cd1e7f3a9c1e')
        self.assertEqual(self.tap.typed_id('req_011CVxYz1234567890abcdEF'), 'req_011CVxYz1234567890abcdEF')
        self.assertIsNone(self.tap.typed_id('a3f9c1e5b2d4086ab90cd1e7f3a9c1e5'))
        self.assertEqual(self.tap.endpoint_template('/v1/zecorileakmarkerabcdefghijklmnopqr'), '/v1/{param}')
        self.assertEqual(self.tap.endpoint_template('POST /v1/chat/completions'), 'POST /v1/chat/completions')
        self.tap.write([dict(event(), failed='yes')], self.keymap)
        rows = [json.loads(line) for path in Path(self.directory.name).glob('ledger-*.jsonl') for line in path.read_text().splitlines()]
        self.assertIsNone(rows[-1]['failed'])

    def test_key_marker_in_any_input_field_never_reaches_the_ledger_line(self):
        # Property-style: every node of a full queue record (nested included) and every
        # dict level's extra field gets a synthetic key marker in several shapes. Whatever
        # survives typing, the serialised ledger line never contains the marker.
        markers = ('sk-zecori-leak-marker-7f3a9c1e5b2d',      # prefixed, lowercase: fits the code pattern
                   'zecorileakmarker7f3a9c1e5b2d4086ab90cd1e',  # unprefixed opaque token
                   '90071992547409931234567890123456',         # int-like
                   'a3f9c1e5b2d4086ab90cd1e7f3a9c1e5',         # bare 32-hex, the shape of an id
                   'zecorileakmarkerabcdefghijklmnopqr')       # all letters, no digit
        def encoded(marker):
            return ''.join('%%%02X' % ord(ch) for ch in marker)
        def variants(marker):
            return (marker, f'Bearer {marker}', f'person@example.com key={marker}', f'/v1/{marker}?k={marker}',
                    f'https://callback.example.test/cb?token={encoded(marker)}',
                    f'person@example.com key={marker[:12]}\n{marker[12:]}',
                    f'person@example.com key={marker[:12]}\r\n    {marker[12:]}',
                    f'person@example.com key={marker[:12]} \n\t{marker[12:]}',
                    f'person@example.com key={marker[:12]}\r{marker[12:]}',
                    f'person@example.com key={marker[:12]}%0D{marker[12:]}',
                    {'nested': marker}, {marker: marker}, [marker], [{'deeper': [marker]}])
        def fragments_absent(line, marker, where):
            # A key split by a newline must not survive as its larger half either.
            self.assertNotIn(marker, line, where)
            self.assertNotIn(marker[12:], line, where)
        def full_record():
            breakdown = {'schema_version': 2, 'quality': 'complete', 'total_tokens': 17,
                         'input': {'uncached_tokens': 10, 'cache_read_tokens': 2, 'cache_write_tokens': 0},
                         'output': {'total_tokens': 5, 'reasoning_tokens': 1}}
            return dict(event(api_key='fixture-key', account='person@example.com'), token_breakdown=breakdown,
                        alias='fixture-alias', endpoint='POST /v1/messages?beta=true', attempt_id='attempt-1',
                        managed_request_id='managed-1', policy_version='policy-1', role='worker',
                        reservation_id='reservation-1', billing_mode='subscription', fallback_reason='quota_cooldown',
                        auth_type='oauth', auth_index='idx-1', latency_ms=120, ttft_ms=40, failed=True,
                        fail={'status_code': 429, 'code': 'rate_limited', 'body': 'upstream text'},
                        terminal={'reason': 'quota_cooldown', 'attempted': 2, 'last_status_code': 429,
                                  'source': 'person@example.com', 'message': 'text', 'correlation_id': 'correlation',
                                  'attempts': [{'source': 'person@example.com', 'status': 429, 'code': 'rate_limited',
                                                'attempt_number': 1, 'model': 'fixture', 'auth_index': 'idx-1'}]},
                        response_headers={'Request-Id': ['upstream-1']},
                        tokens={'input_tokens': 10, 'cache_read_tokens': 2, 'cache_creation_tokens': 0,
                                'output_tokens': 5, 'reasoning_tokens': 1, 'total_tokens': 17})
        def paths(node, prefix=()):
            children = node.items() if isinstance(node, dict) else enumerate(node) if isinstance(node, list) else ()
            for key, child in children:
                yield prefix + (key,)
                yield from paths(child, prefix + (key,))
        def containers(node, prefix=()):
            if isinstance(node, dict):
                yield prefix
                for key, child in node.items():
                    yield from containers(child, prefix + (key,))
            elif isinstance(node, list):
                for index, child in enumerate(node):
                    yield from containers(child, prefix + (index,))
        def at(record, path):
            for key in path:
                record = record[key]
            return record
        def ledger_text(records, keymap):
            self.tap.write(records, keymap)
            text = ''
            for path in Path(self.directory.name).glob('ledger-*.jsonl'):
                text += path.read_text()
                path.unlink()
            return text
        base = full_record()
        all_paths, all_containers = list(paths(base)), list(containers(base))
        self.assertGreater(len(all_paths), 60)
        cases = 0
        for marker in markers:
            for path in all_paths:
                for value in variants(marker) + (int(markers[2]),):
                    record = copy.deepcopy(base)
                    at(record, path[:-1])[path[-1]] = value
                    line = ledger_text([record], self.keymap)
                    fragments_absent(line, marker, (path, value))
                    self.assertNotIn(markers[2], line, (path, value))
                    cases += 1
            for path in all_containers:
                record = copy.deepcopy(base)
                at(record, path).update({'injected': marker, marker: {'nested': [marker]}})
                self.assertNotIn(marker, ledger_text([record], self.keymap), path)
            # The client key itself, and a keymap label that is a key.
            self.assertNotIn(marker, ledger_text([dict(base, api_key=marker)], {marker: 'consumer-a'}))
            self.assertNotIn(marker, ledger_text([base], {'fixture-key': marker}))
        self.assertGreater(cases, 1000)
        # The untouched record still carries its typed fields.
        row = json.loads(ledger_text([base], self.keymap))
        self.assertEqual((row['endpoint'], row['status'], row['account'], row['upstream_request_id']),
                         ('POST /v1/messages', 429, 'person@example.com', 'upstream-1'))
        self.assertEqual(row['terminal']['attempts'][0]['code'], 'rate_limited')

if __name__ == '__main__':
    unittest.main()
