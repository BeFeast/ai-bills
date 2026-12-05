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
        self.assertEqual(row['usage_event']['token_breakdown'], raw['token_breakdown'])
        # fields outside the allow-list never reach the envelope, known or not.
        for field in ('accounting_version', 'future', 'response_headers', 'request_headers', 'prompt', 'api_key'):
            self.assertNotIn(field, row['usage_event'])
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

    def test_full_telemetry_reimport_still_collapses_with_a_legacy_duplicate(self):
        # Unlike test_legacy_and_v2_duplicates_of_one_physical_attempt_collapse, the
        # reimported row here KEEPS its correlation_id and attempt_number: the identity
        # computed from telemetry alone would differ from the legacy row's request-id
        # identity, yet they are the same physical attempt and must still collapse to one.
        legacy = dict(via='proxy', ts='2026-09-30T10:00:00Z', client='client-key:consumer-old',
                      provider='fixture', model='fixture', account='client-key:consumer-old',
                      failed=False, status=None, request_id='shared-request',
                      in_uncached=10, cache_read=2, cache_write=0, out_total=5, total=17,
                      quality='complete', schema=2)
        path = Path(self.directory.name, 'ledger-2026-09.jsonl')
        with path.open('a') as stream:
            stream.write(json.dumps(legacy) + '\n')
        reimported = event(1, account='fixture-key', api_key='fixture-key')
        reimported['request_id'] = 'shared-request'
        self.tap.write([reimported], {'fixture-key': 'consumer-renamed'})
        summary = self.rollup()
        self.assertEqual(summary['requests'], 1)
        self.assertEqual(summary['tokens_total'], 17)

    def test_most_complete_record_wins_regardless_of_import_order(self):
        # Two writes of the same physical attempt (same correlation id and attempt
        # number): one carries full token evidence, the other is missing it. The
        # complete copy must win whichever one was imported first.
        complete = event(1, api_key='fixture-key')
        incomplete = event(1, api_key='fixture-key', failed=True, fail={'status_code': 502})
        del incomplete['token_breakdown']
        self.tap.write([incomplete], self.keymap)
        self.tap.write([complete], self.keymap)
        summary = self.rollup()
        self.assertEqual((summary['requests'], summary['tokens_total'], summary['token_usage_unknown']), (1, 17, 0))
        directory2 = tempfile.TemporaryDirectory()
        self.addCleanup(directory2.cleanup)
        for item in (self.tap, self.report, self.direct):
            item.LEDGER_DIR = directory2.name
        self.tap.write([complete], self.keymap)
        self.tap.write([incomplete], self.keymap)
        summary2 = self.rollup()
        self.assertEqual((summary2['requests'], summary2['tokens_total'], summary2['token_usage_unknown']), (1, 17, 0))

    def test_exact_upstream_join_merges_missing_cache_write_with_native_record(self):
        # A proxy row missing only cache_write (the bucket stays unknown, never assumed
        # zero) joined by upstream_request_id to a complete native row must merge to one
        # request with the complete totals, never double-count both observations.
        proxy = event(api_key='fixture-key', response_headers={'Request-Id': 'join-upstream'})
        del proxy['token_breakdown']['input']['cache_write_tokens']
        self.tap.write([proxy], self.keymap)
        native = dict(via='direct', client='native', native_kind='claude', native_message_id='message',
                      account='account-a', provider='fixture', upstream_request_id='join-upstream',
                      ts=proxy['timestamp'], model='fixture',
                      in_uncached=10, cache_read=2, cache_write=0, out_total=5)
        path = Path(self.directory.name, 'ledger-2026-09.jsonl')
        with path.open('a') as stream:
            stream.write(json.dumps(native) + '\n')
        summary = self.rollup()
        self.assertEqual(summary['requests'], 1)
        self.assertEqual(summary['tokens_total'], 17)

    def test_exact_upstream_join_gives_unaccounted_native_the_proxy_account(self):
        # The native row carries no signed-in account; the proxy row (less complete, so
        # the native wins the merge on tokens) still donates its account so the row is
        # joined, not left in unreconciled_native.
        proxy = event(api_key='fixture-key', account='proxy-account',
                      response_headers={'Request-Id': 'join-upstream-2'})
        del proxy['token_breakdown']['input']['cache_write_tokens']
        self.tap.write([proxy], {'fixture-key': 'proxy-account'})
        native = dict(via='direct', client='native', native_kind='claude', native_message_id='message',
                      account=None, provider='fixture', upstream_request_id='join-upstream-2',
                      ts=proxy['timestamp'], model='fixture',
                      in_uncached=10, cache_read=2, cache_write=0, out_total=5)
        path = Path(self.directory.name, 'ledger-2026-09.jsonl')
        with path.open('a') as stream:
            stream.write(json.dumps(native) + '\n')
        summary = self.rollup()
        self.assertEqual(summary['requests'], 1)
        self.assertEqual(summary['reconciliation']['status'], 'observations_only')
        accounts = {entry['name']: entry for entry in summary['by_account']}
        self.assertIn('proxy-account', accounts)
        self.assertEqual(accounts['proxy-account']['tokens'], 17)

    def test_reimport_after_keymap_change_does_not_double_count(self):
        # The dedup identity must never include a keymap-derived label: the same physical
        # queue event drained twice (once under each keymap) is one request, not two.
        raw = event(api_key='fixture-key')
        self.tap.write([raw], {'fixture-key': 'consumer-old'})
        self.tap.write([raw], {'fixture-key': 'consumer-renamed'})
        self.assertEqual(self.rollup()['requests'], 1)
        self.assertEqual(len(list(self.report.rows_for(None))), 1)

    def test_legacy_and_v2_duplicates_of_one_physical_attempt_collapse(self):
        # A row written before correlation tracking existed, and a later reimport of the same
        # physical attempt (now labelled under a different keymap) must collapse to one request.
        legacy = dict(via='proxy', ts='2026-09-30T10:00:00Z', client='client-key:consumer-old',
                      provider='fixture', model='fixture', account='client-key:consumer-old',
                      failed=False, status=None, request_id='shared-request',
                      in_uncached=10, cache_read=2, cache_write=0, out_total=5, total=17,
                      quality='complete', schema=2)
        path = Path(self.directory.name, 'ledger-2026-09.jsonl')
        with path.open('a') as stream:
            stream.write(json.dumps(legacy) + '\n')
        reimported = event(account='fixture-key', api_key='fixture-key')
        del reimported['correlation_id']
        del reimported['attempt_number']
        reimported['request_id'] = 'shared-request'
        self.tap.write([reimported], {'fixture-key': 'consumer-renamed'})
        self.assertEqual(self.rollup()['requests'], 1)

    def test_identity_ignores_mutable_client_account_and_session(self):
        # Only provider and the physical correlation/attempt pair (or request id) tell two
        # observations apart — never the keymap-derived client/account label or the session id.
        records = [event(api_key='one'), event(api_key='two'), event(api_key='one')]
        records[-1]['session_id'] = 'another-session'
        records += [dict(event(api_key='one'), provider='other'), event(account='other', api_key='one')]
        self.tap.write(records * 2, {'one': 'consumer-one', 'two': 'consumer-two'})
        # Four records share provider/correlation/attempt and collapse to one; the
        # fifth has a different provider and stays distinct.
        self.assertEqual(self.rollup()['requests'], 2)

    def test_incomplete_proxy_observation_never_shadows_a_complete_native_one(self):
        # An exact upstream_request_id join must prefer the observation with complete
        # token evidence: the only complete observation must never be dropped.
        incomplete = dict(event(api_key='fixture-key', failed=True, fail={'status_code': 502}),
                          response_headers={'Request-Id': 'shared-upstream'})
        del incomplete['token_breakdown']
        self.tap.write([incomplete], self.keymap)
        native = dict(via='direct', client='native', native_kind='claude', native_message_id='message',
                      account='account-a', provider='fixture', upstream_request_id='shared-upstream',
                      ts=incomplete['timestamp'], model='fixture',
                      in_uncached=10, cache_read=2, cache_write=0, out_total=5)
        path = Path(self.directory.name, 'ledger-2026-09.jsonl')
        with path.open('a') as stream:
            stream.write(json.dumps(native) + '\n')
        summary = self.rollup()
        self.assertEqual(sum(summary['counts'].values()), 17)

    def test_direct_collector_does_not_treat_an_incomplete_proxy_row_as_already_counted(self):
        # proxy_request_ids() feeds ai-usage-collect-direct's double-count guard; an
        # incomplete proxy observation must not make it skip the matching native row.
        incomplete = dict(event(api_key='fixture-key', failed=True, fail={'status_code': 502}),
                          response_headers={'Request-Id': 'shared-upstream'})
        del incomplete['token_breakdown']
        self.tap.write([incomplete], self.keymap)
        self.assertEqual(self.direct.proxy_request_ids(), set())
        self.tap.write([event(api_key='fixture-key', response_headers={'Request-Id': 'complete-upstream'})], self.keymap)
        self.assertEqual(self.direct.proxy_request_ids(), {'complete-upstream'})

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
