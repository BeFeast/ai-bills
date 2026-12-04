"""Renewals PR 2: card statements give payments, emails give payment failures. Generic fixtures reproduce the 29.11
findings: an unpaid invoice (dunning -> past due), a charge after cancellation, a plan change billed in two parts on
the statement (compared with the price as a whole, no second subscription) and a price doubling. No real account data."""
import importlib.machinery, importlib.util, json, tempfile, unittest
from datetime import date
from pathlib import Path


def load(name):
    loader = importlib.machinery.SourceFileLoader(name.replace('-', '_'), str(Path(__file__).parents[1] / 'collector' / name))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    module = importlib.util.module_from_spec(spec); loader.exec_module(module); return module


evidence = load('ai-billing-evidence')
alerts = load('ai-bills-alerts')
TODAY = date(2026, 11, 29)
MERCHANTS = [
    {'subscription_id': 'code-tool', 'from': r'@billing\.codetool\.example'},
    {'subscription_id': 'code-tool', 'descriptor': r'CODETOOL'},
    {'subscription_id': 'music-app', 'descriptor': r'MUSICAPP'},
    {'subscription_id': 'chat-plus', 'descriptor': r'CHAT SUBSCR', 'payment_method': 'Visa 1234'},
    {'subscription_id': 'grok-plan', 'descriptor': r'SOCIAL PREMIUM'},
]
SPEC = {'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'ILS', 'date_format': 'dmy', 'payment_method': 'Visa 1234'}


def mail(id, day, sender, subject, text, at=None):
    return json.dumps({'id': id, 'date': day, 'from': sender, 'subject': subject, 'text': text, **({'at': at} if at else {})})


RECEIPTS = '\n'.join([
    # Unpaid invoice: two failures after the last payment (which is on the statement).
    mail('t1:0', '2026-11-16', 'Code Tool <invoices@billing.codetool.example>', 'Your payment failed', 'We could not process your payment of $60.00.'),
    mail('t2:0', '2026-11-18', 'Code Tool <invoices@billing.codetool.example>', 'Action required: payment unsuccessful', 'Your card was declined. Amount due $60.00'),
    # A receipt: emails never make payments, so this changes nothing.
    mail('t0:0', '2026-11-19', 'Code Tool <invoices@billing.codetool.example>', 'Your receipt from Code Tool', 'Amount paid $60.00'),
    # Not a billing email at all.
    mail('t6:0', '2026-11-21', 'Friend <a@example.com>', 'Lunch?', 'See you at 12'),
])
STATEMENT = '\n'.join([
    'bill,date,merchant,amount,type,details,charge',
    '2026-10,18/10/2026,CODETOOL PRO,60.00,regular,,60.00',
    '2026-10,04/10/2026,SOCIAL PREMIUM,71.00,regular,,71.00',
    '2026-11,04/11/2026,SOCIAL PREMIUM,142.00,regular,,142.00',
    '2026-10,28/09/2026,PAYPAL *MUSICAPP,110.19,regular,,110.19',
    # Plan change: two lines on one day.
    '2026-11,07/11/2026,CHAT SUBSCR,25.00,regular,,25.00',
    '2026-11,07/11/2026,CHAT SUBSCR,45.04,regular,,45.04',
    '2026-11,05/10/2026,COFFEE SHOP,4.00,regular,,4.00',
    '2026-11,05/11/2026,STREAMING CO,30.00,regular,,30.00',
    '2026-11,05/10/2026,STREAMING CO,30.00,regular,,30.00',
])


def run(receipts=RECEIPTS, state=None, directory=None):
    with tempfile.TemporaryDirectory() as temporary:
        path = Path(directory or temporary) / 'statement-2026-11.csv'
        path.write_text(STATEMENT)
        return evidence.collect({'merchants': MERCHANTS, 'statements': [{**SPEC, 'path': str(path)}]}, receipts, TODAY, state)


class BillingEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.result = run()
        self.rows = self.result['evidence']

    def of(self, subscription, status=None):
        return [r for r in self.rows if r['subscription_id'] == subscription and (status is None or r['status'] == status)]

    def test_payments_come_from_the_statement_and_failures_from_emails(self):
        self.assertEqual([(r['date'], r['amount'], r['evidence']) for r in self.of('code-tool', 'paid')], [('2026-10-18', 60.0, 'statement')])
        self.assertEqual([(r['date'], r['evidence'], r['amount']) for r in self.of('code-tool', 'failed')], [('2026-11-16', 'receipt', None), ('2026-11-18', 'receipt', None)])

    def test_plan_change_lines_stay_lines_of_one_subscription(self):
        self.assertEqual(sorted((r['date'], r['amount'], r['payment_method']) for r in self.of('chat-plus')), [('2026-11-07', 25.0, 'Visa 1234'), ('2026-11-07', 45.04, 'Visa 1234')])

    def test_price_doubling_and_charge_after_cancellation_come_from_the_statement(self):
        self.assertEqual([(r['date'], r['amount']) for r in self.of('grok-plan')], [('2026-10-04', 71.0), ('2026-11-04', 142.0)])
        self.assertEqual([(r['date'], r['amount']) for r in self.of('music-app')], [('2026-09-28', 110.19)])

    def test_unmatched_statement_lines_are_listed_only_when_recurring(self):
        self.assertEqual(sorted((r['merchant'], r['date']) for r in self.result['unknown']), [('STREAMING CO', '2026-10-05'), ('STREAMING CO', '2026-11-05')])

    def test_ids_are_stable_and_carry_no_addresses(self):
        self.assertEqual([r['id'] for r in run()['evidence']], [r['id'] for r in self.rows])
        dumped = json.dumps(self.result)
        for private in ('invoices@', 'a@example', 't1:0'):
            self.assertNotIn(private, dumped)

    def test_future_rows_are_ignored(self):
        later = evidence.collect({'merchants': MERCHANTS}, mail('x:0', '2026-12-05', 'Code <a@billing.codetool.example>', 'Payment failed', 'Payment failed.'), TODAY)
        self.assertEqual(later['evidence'], [])

    def test_alerts_raise_dunning_and_charge_after_cancellation(self):
        snapshot = {'billing_evidence': self.result, 'subscriptions': [
            {'id': 'code-tool', 'label': 'Code Tool', 'status': 'active'},
            {'id': 'music-app', 'label': 'Music App', 'status': 'cancelled', 'ends_at': '2026-07-09'},
            {'id': 'grok-plan', 'label': 'Social', 'status': 'active'},
        ]}
        conditions = {c['key']: c for c in alerts.billing_conditions(snapshot, TODAY)}
        self.assertEqual(conditions['dunning:code-tool']['state'], 'bad')
        self.assertIn('2026-11-16', conditions['dunning:code-tool']['title'])
        self.assertEqual(conditions['dunning:grok-plan']['state'], 'ok')
        self.assertEqual(conditions['charged-cancelled:music-app']['state'], 'bad')


class FailureWordingTests(unittest.TestCase):
    def test_failures_are_stated_and_name_the_payment(self):
        self.assertTrue(evidence.is_failure('Billing', 'Your payment failed; if you wish to keep your plan, update your card.'))
        self.assertTrue(evidence.is_failure('Payment unsuccessful', 'Update your card to keep your plan.'))
        self.assertTrue(evidence.is_failure('Billing', 'Your card could not be charged.'))
        self.assertTrue(evidence.is_failure('Billing', 'Your payment could not be completed.'))
        self.assertTrue(evidence.is_failure('Billing', 'Your bank rejected the payment.'))
        self.assertFalse(evidence.is_failure('Your receipt', 'Amount paid $60.00. If your payment failed, update your card.'))
        self.assertFalse(evidence.is_failure('Your receipt', 'Payment successful. Your download could not be completed.'))
        # The thread subject is read only for the thread's first message.
        self.assertFalse(evidence.is_failure('Payment failed', 'Your billing details were updated.', first=False))

    def test_a_failure_names_no_card_or_amount(self):
        rows = evidence.collect({'merchants': MERCHANTS}, mail('f:0', '2026-11-20', 'C <x@billing.codetool.example>', 'Payment failed', 'Payment failed.', '2026-11-20T15:00:00Z'), TODAY)['evidence']
        self.assertEqual([(r['status'], r['amount'], r['payment_method'], r['at']) for r in rows], [('failed', None, None, '2026-11-20T15:00:00Z')])


class StatementTests(unittest.TestCase):
    def config(self, *paths, merchants=None, spec=None):
        return {'merchants': merchants or [{'subscription_id': 'music-app', 'descriptor': 'MUSICAPP'}],
                'statements': [{'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD', **(spec or {}), 'path': str(p)} for p in paths]}

    def test_credits_duplicate_globs_and_recurring_across_files(self):
        with tempfile.TemporaryDirectory() as directory:
            one, two = Path(directory) / 'a-2026-10.csv', Path(directory) / 'b-2026-11.csv'
            one.write_text('date,merchant,amount\n2026-10-05,STREAMING CO,30.00\n2026-10-06,MUSICAPP,(60.00)\n2026-10-06,MUSICAPP,USD -60.00\n2026-10-07,MUSICAPP,60.00\n')
            two.write_text('date,merchant,amount\n2026-11-05,STREAMING CO,30.00\n')
            result = evidence.collect(self.config(Path(directory) / '*.csv', one), '', TODAY)
            self.assertEqual([(r['date'], r['amount']) for r in result['evidence']], [('2026-10-07', 60.0)])
            self.assertEqual(sorted(r['date'] for r in result['unknown']), ['2026-10-05', '2026-11-05'])

    def test_same_day_charges_stay_separate_lines(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 's-2026-11.csv'
            path.write_text('date,merchant,amount\n2026-11-10,MUSICAPP,60.00\n2026-11-10,MUSICAPP,60.00\n')
            self.assertEqual([r['amount'] for r in evidence.collect(self.config(path), '', TODAY)['evidence']], [60.0, 60.0])

    def test_a_later_export_keeps_ids_and_ids_do_not_depend_on_the_card_name(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 's-2026-11.csv'; state = str(Path(directory) / 'state.json')
            path.write_text('date,merchant,amount\n2026-10-08,MUSICAPP,60.00\n')
            evidence.collect(self.config(path, spec={'payment_method': 'Visa 1234'}), '', TODAY, state)
            path.write_text('date,merchant,amount\n2026-11-01,COFFEE,3.00\n2026-10-08,MUSICAPP,60.00\n')
            later = evidence.collect(self.config(path, spec={'payment_method': 'Business Visa 1234'}), '', TODAY, state)
            self.assertEqual([r['amount'] for r in later['evidence']], [60.0])

    def test_statement_amounts(self):
        cases = {('60.00', None): (60.0, None), ('1’234.56', None): (1234.56, None), ('1.234,56', None): (1234.56, None), ('14,99', None): (14.99, None),
                 ('1.234.567', None): (1234567.0, None), ('EUR 60.00', None): (60.0, 'EUR'), ('$60.00', None): (60.0, 'USD'), ('€60.00', None): (60.0, 'EUR'), ('USD €60.00', None): (None, None), ('60,00', '.'): (None, None), ('1,234.50', '.'): (1234.5, None), ('1.234.56', None): (None, None),
                 ('1,234', None): (None, None), ('1.234', None): (None, None), ('1.234', ','): (1234.0, None), ('1,234', '.'): (1234.0, None),
                 ('60.00 CR', None): (None, None), ('60.00 Cr', None): (None, None), ('USD -60.00', None): (None, None), ('(60.00)', None): (None, None),
                 ('60.00 XYZ', None): (None, None), ('0.00', None): (None, None)}
        for (raw, decimal), expected in cases.items():
            self.assertEqual(evidence.parse_amount(raw, decimal), expected, raw)

    def test_currency_is_required_and_must_agree(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 's-2026-11.csv'
            path.write_text('date,merchant,amount\n2026-11-10,MUSICAPP,EUR 60.00\n2026-11-11,MUSICAPP,60.00\n')
            no_currency = {'merchants': [{'subscription_id': 'music-app', 'descriptor': 'MUSICAPP'}], 'statements': [{'path': str(path), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount'}]}
            self.assertEqual([(r['amount'], r['currency']) for r in evidence.collect(no_currency, '', TODAY)['evidence']], [(60.0, 'EUR')])
            usd = {**no_currency, 'statements': [{**no_currency['statements'][0], 'currency': 'USD'}]}
            self.assertEqual([(r['amount'], r['currency']) for r in evidence.collect(usd, '', TODAY)['evidence']], [(60.0, 'USD')])

    def test_a_corrected_line_with_a_reference_counts_once_and_statements_are_never_kept_in_state(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 's-2026-11.csv'; state = str(Path(directory) / 'state.json')
            spec = {'path': str(path), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD', 'reference_column': 'ref'}
            merchants = [{'subscription_id': 'music-app', 'descriptor': 'MUSICAPP'}]
            path.write_text('date,merchant,amount,ref\n2026-11-10,MUSICAPP,60.00,T-1\n')
            evidence.collect({'merchants': merchants, 'statements': [spec]}, '', TODAY, state)
            path.write_text('date,merchant,amount,ref\n2026-11-10,MUSICAPP,65.00,T-1\n')
            self.assertEqual([r['amount'] for r in evidence.collect({'merchants': merchants, 'statements': [spec]}, '', TODAY, state)['evidence']], [65.0])
            # A rule removed: its lines stop counting at once.
            self.assertEqual(evidence.collect({'merchants': [], 'statements': [spec]}, '', TODAY, state)['evidence'], [])

    def test_paid_rows_kept_from_an_earlier_version_reading_emails_stop_counting(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / 'state.json'
            state.write_text(json.dumps({'evidence': [{'id': 'old', 'subscription_id': 'music-app', 'status': 'paid', 'date': '2026-11-07', 'amount': 60.0, 'currency': 'USD', 'evidence': 'receipt'}]}))
            self.assertEqual(evidence.collect({'merchants': []}, '', TODAY, str(state))['evidence'], [])

    def test_state_keeps_a_failure_after_it_leaves_the_mailbox_window(self):
        with tempfile.TemporaryDirectory() as directory:
            state = str(Path(directory) / 'state.json')
            run(state=state, directory=directory)
            later = evidence.collect({'merchants': MERCHANTS}, '', TODAY, state)
            self.assertEqual([r['date'] for r in later['evidence'] if r['status'] == 'failed'], ['2026-11-16', '2026-11-18'])


class PrivacyTests(unittest.TestCase):
    def test_merchant_labels_and_payment_methods(self):
        for label in ('PAY 4111.1111.1111.1111 STREAM', 'PAY 4111‑1111‑1111‑1111 STREAM', 'PAY 4111    1111    1111    1111 STREAM', 'PAY owner@example.com STREAM'):
            self.assertEqual(evidence.scrub(label), 'PAY STREAM')
        self.assertEqual(evidence.scrub('STORE 1234'), 'STORE 1234')
        self.assertIsNone(evidence.safe_method('PayPal owner@example.invalid'))
        self.assertIsNone(evidence.safe_method('Card 4111 1111 1111 1111'))
        self.assertEqual(evidence.safe_method('Visa 1234'), 'Visa 1234')

    def test_unreadable_config_prints_a_fixed_diagnostic(self):
        import subprocess, sys as system
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / 'c.yaml'
            config.write_text('gmail:\n  - query: "to:owner@example.invalid\n  [broken\n')
            for script, extra in (('ai-billing-evidence', []), ('ai-gmail-receipts-refresh', ['--output', str(Path(directory) / 'r.jsonl')])):
                result = subprocess.run([system.executable, str(Path(__file__).parents[1] / 'collector' / script), '--config', str(config), *extra], capture_output=True, text=True, timeout=60)
                self.assertEqual(result.returncode, 1)
                self.assertNotIn('owner@', result.stderr + result.stdout)


class AlertOrderTests(unittest.TestCase):
    def test_same_day_payment_and_failure(self):
        rows = [{'subscription_id': 'a', 'status': 'paid', 'evidence': 'statement', 'date': '2026-11-20', 'amount': 60, 'currency': 'USD'},
                {'subscription_id': 'a', 'status': 'failed', 'evidence': 'receipt', 'date': '2026-11-20', 'at': '2026-11-20T18:00:00Z'},
                {'subscription_id': 'b', 'status': 'paid', 'evidence': 'statement', 'date': '2026-11-19', 'amount': 60, 'currency': 'USD'},
                {'subscription_id': 'b', 'status': 'failed', 'evidence': 'receipt', 'date': '2026-11-20'}]
        snapshot = {'billing_evidence': {'complete': True, 'evidence': rows}, 'subscriptions': [{'id': 'a', 'status': 'active'}, {'id': 'b', 'status': 'active'}]}
        # A statement line has no time: on the same day the failure counts as the later event (dunning stays open).
        self.assertEqual({c['key']: c['state'] for c in alerts.billing_conditions(snapshot, TODAY)}, {'billing-evidence:incomplete': 'ok', 'dunning:a': 'bad', 'dunning:b': 'bad'})

    def test_a_paid_row_from_an_email_never_closes_a_failure(self):
        rows = [{'subscription_id': 'a', 'status': 'failed', 'evidence': 'receipt', 'date': '2026-11-20'},
                {'subscription_id': 'a', 'status': 'paid', 'evidence': 'receipt', 'date': '2026-11-21', 'amount': 60, 'currency': 'USD'}]
        snapshot = {'billing_evidence': {'complete': True, 'evidence': rows}, 'subscriptions': [{'id': 'a', 'status': 'active'}]}
        self.assertEqual({c['key']: c['state'] for c in alerts.billing_conditions(snapshot, TODAY)}, {'billing-evidence:incomplete': 'ok', 'dunning:a': 'bad'})


class GmailRefreshTests(unittest.TestCase):
    def test_replaces_the_file_only_when_every_account_was_read(self):
        refresh = load('ai-gmail-receipts-refresh')
        config = {'gmail': [{'endpoint': 'http://cdp.example:1', 'account_index': 0, 'query': 'to:owner@example.invalid', 'profile_id': 'one'}, {'endpoint': 'http://cdp.example:2', 'account_index': 0, 'query': 'to:owner@example.invalid'}]}
        ok = lambda code, out='': type('R', (), {'returncode': code, 'stdout': out})()
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / 'receipts.jsonl'
            output.write_text('old\n')
            calls = []
            def first_ok(args, **kw):
                calls.append((args, json.loads(kw['input'])))
                return ok(0, '{"id":"a"}\n') if len(calls) == 1 else ok(1)
            self.assertEqual(refresh.refresh(config, str(output), run=first_ok), 1)
            self.assertEqual(output.read_text(), 'old\n')
            # Settings travel on stdin; the command line names only the reader.
            self.assertEqual(calls[0][0][-1], '--stdin')
            self.assertEqual(calls[0][1]['profile_id'], 'one')
            self.assertNotIn('owner@', ' '.join(calls[0][0]))
            self.assertNotIn('cdp.example', ' '.join(calls[0][0]))
            self.assertEqual(refresh.refresh(config, str(output), run=lambda args, **kw: ok(0, '{"id":"%s"}\n' % json.loads(kw['input'])['endpoint'][-1])), 0)
            self.assertEqual(output.read_text(), '{"id":"1"}\n{"id":"2"}\n')

    def test_refresh_never_prints_the_command_line_on_a_timeout(self):
        import io, contextlib, subprocess as sp
        refresh = load('ai-gmail-receipts-refresh')
        def boom(args, **kwargs):
            raise sp.TimeoutExpired(args, 300)
        err = io.StringIO()
        with tempfile.TemporaryDirectory() as directory, contextlib.redirect_stderr(err):
            code = refresh.refresh({'gmail': [{'endpoint': 'http://cdp.example:1', 'account_index': 0, 'query': 'to:owner@example.invalid'}]}, str(Path(directory) / 'r.jsonl'), run=boom)
        self.assertEqual(code, 1)
        self.assertNotIn('owner@', err.getvalue())

    def test_reader_refuses_to_bypass_a_configured_lifecycle(self):
        import os, subprocess, threading
        from http.server import BaseHTTPRequestHandler, HTTPServer
        hits = []
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.path); self.send_response(500); self.end_headers()
            do_POST = do_GET
            def log_message(self, *args):
                pass
        server = HTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            reader = Path(__file__).parents[1] / 'collector' / 'ai-gmail-receipts.mjs'
            endpoint = f'http://127.0.0.1:{server.server_port}/'
            env = {**os.environ, 'AI_BILLS_BROWSER_LIFECYCLE_URL': endpoint, 'AI_BILLS_BROWSER_LIFECYCLE_TOKEN': 'x'}
            result = subprocess.run(['node', str(reader), '--stdin'], input=json.dumps({'endpoint': endpoint, 'account_index': 0, 'query': 'receipt'}), env=env, capture_output=True, text=True, timeout=30)
            # Refused before any request: neither the lifecycle owner nor the CDP endpoint was contacted.
            self.assertEqual((result.returncode, result.stdout, hits), (1, '', []))
        finally:
            server.shutdown(); server.server_close()


class RoundThirteenTests(unittest.TestCase):
    def spec(self, path, **extra):
        return {'path': str(path), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD', **extra}

    def test_a_symbol_must_agree_with_the_statement_currency(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 's-2026-11.csv'
            path.write_text('date,merchant,amount\n2026-11-10,MUSICAPP,€60.00\n2026-11-11,MUSICAPP,$60.00\n')
            rows = evidence.collect({'merchants': [{'subscription_id': 'm', 'descriptor': 'MUSICAPP'}], 'statements': [self.spec(path)]}, '', TODAY)['evidence']
            self.assertEqual([(r['date'], r['currency']) for r in rows], [('2026-11-11', 'USD')])

    def test_refund_types_and_a_later_export_with_the_same_reference(self):
        with tempfile.TemporaryDirectory() as directory:
            old = new = Path(directory) / '2026-11-a.csv'  # a later export replaces the month file
            old.write_text('date,merchant,amount,ref,type\n2026-11-10,MUSICAPP,60.00,T-1,PURCHASE\n2026-11-12,MUSICAPP,60.00,T-2,REFUND\n')
            new.write_text('date,merchant,amount,ref,type\n2026-11-10,MUSICAPP,65.00,T-1,PURCHASE\n')
            spec = self.spec(Path(directory) / '*.csv', reference_column='ref', type_column='type', charge_types=['PURCHASE'])
            rows = evidence.collect({'merchants': [{'subscription_id': 'm', 'descriptor': 'MUSICAPP'}], 'statements': [spec]}, '', TODAY)['evidence']
            self.assertEqual([(r['date'], r['amount']) for r in rows], [('2026-11-10', 65.0)])

    def test_an_unreadable_statement_drops_its_card_only(self):
        with tempfile.TemporaryDirectory() as directory:
            good, old, bad = Path(directory) / 'a-2026-11.csv', Path(directory) / 'b-2026-10.csv', Path(directory) / 'b-2026-11.csv'
            good.write_text('date,merchant,amount\n2026-11-10,MUSICAPP,60.00\n')
            old.write_text('date,merchant,amount\n2026-10-10,MUSICAPP,60.00\n')
            bad.write_bytes(b'date,merchant,amount\n2026-11-11,MUSICAPP,\xff\xfe60\n')
            specs = [{**self.spec(Path(directory) / 'a-*.csv'), 'id': 'card-a'}, {**self.spec(Path(directory) / 'b-*.csv'), 'id': 'card-b'}]
            result = evidence.collect({'merchants': [{'subscription_id': 'm', 'descriptor': 'MUSICAPP'}], 'statements': specs}, '', TODAY)
            # card-b's unreadable November gives nothing; its October still counts, and the read is incomplete.
            self.assertEqual(sorted((r['date'], r['amount']) for r in result['evidence']), [('2026-10-10', 60.0), ('2026-11-10', 60.0)])
            self.assertIs(result['complete'], False)
            self.assertEqual(result['unreadable_statements'], 1)

    def test_the_state_keeps_only_failures(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / 'state.json'
            state.write_text(json.dumps({'evidence': [{'id': 'old', 'subscription_id': 'm', 'status': 'paid', 'date': '2026-11-07', 'amount': 60.0, 'currency': 'USD', 'evidence': 'receipt'}]}))
            evidence.collect({'merchants': []}, '', TODAY, str(state))
            self.assertEqual(json.loads(state.read_text())['evidence'], [])


class RoundFourteenTests(unittest.TestCase):
    def test_a_voided_transaction_in_a_later_export_removes_the_charge(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, '2026-11-a.csv').write_text('date,merchant,amount,ref,type\n2026-11-10,MUSICAPP,60.00,T-1,PURCHASE\n')
            Path(directory, '2026-11-b.csv').write_text('date,merchant,amount,ref,type\n2026-11-10,MUSICAPP,60.00,T-1,VOID\n')
            spec = {'path': str(Path(directory) / '*.csv'), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount',
                    'currency': 'USD', 'reference_column': 'ref', 'type_column': 'type', 'charge_types': ['PURCHASE']}
            self.assertEqual(evidence.collect({'merchants': [{'subscription_id': 'm', 'descriptor': 'MUSICAPP'}], 'statements': [spec]}, '', TODAY)['evidence'], [])

    def test_a_currency_column_value_is_never_replaced_by_a_symbol(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, 's-2026-11.csv')
            path.write_text('date,merchant,amount,currency\n2026-11-10,MUSICAPP,¥60.00,CNY\n2026-11-11,MUSICAPP,¥60.00,JPY\n')
            spec = {'path': str(path), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency_column': 'currency'}
            rows = evidence.collect({'merchants': [{'subscription_id': 'm', 'descriptor': 'MUSICAPP'}], 'statements': [spec]}, '', TODAY)['evidence']
            self.assertEqual([(r['date'], r['currency']) for r in rows], [('2026-11-11', 'JPY')])

    def test_a_payment_of_unknown_time_never_closes_a_failure_at_midnight(self):
        rows = [{'subscription_id': 'a', 'status': 'paid', 'evidence': 'statement', 'date': '2026-11-20', 'amount': 60, 'currency': 'USD'},
                {'subscription_id': 'a', 'status': 'failed', 'evidence': 'receipt', 'date': '2026-11-20', 'at': '2026-11-20T00:00:00Z'}]
        snapshot = {'billing_evidence': {'complete': True, 'evidence': rows}, 'subscriptions': [{'id': 'a', 'status': 'active'}]}
        self.assertEqual({c['key']: c['state'] for c in alerts.billing_conditions(snapshot, TODAY)}, {'billing-evidence:incomplete': 'ok', 'dunning:a': 'bad'})


class RoundFifteenTests(unittest.TestCase):
    def spec(self, path, **extra):
        return {'path': str(path), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', **extra}

    def rows(self, text, **extra):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, 's-2026-11.csv'); path.write_text(text)
            return evidence.collect({'merchants': [{'subscription_id': 'm', 'descriptor': 'MUSICAPP'}], 'statements': [self.spec(path, **extra)]}, '', TODAY)['evidence']

    def test_the_last_line_of_a_reference_is_in_force(self):
        refs = {'reference_column': 'ref', 'type_column': 'type', 'charge_types': ['PURCHASE'], 'currency': 'USD'}
        self.assertEqual(self.rows('date,merchant,amount,ref,type\n2026-11-10,MUSICAPP,60.00,T-1,PURCHASE\n2026-11-10,MUSICAPP,60.00,T-1,VOID\n', **refs), [])
        self.assertEqual([r['amount'] for r in self.rows('date,merchant,amount,ref,type\n2026-11-10,MUSICAPP,60.00,T-1,PURCHASE\n2026-11-10,MUSICAPP,60.00,T-1,PURCHASE\n', **refs)], [60.0])

    def test_an_unknown_configured_currency_refuses_the_line(self):
        self.assertEqual(self.rows('date,merchant,amount\n2026-11-10,MUSICAPP,¥60.00\n', currency='CNY'), [])

    def test_a_line_with_extra_or_missing_fields_is_malformed(self):
        self.assertEqual(self.rows('date,merchant,amount\n2026-11-11,MUSICAPP,1,234.56\n2026-11-12,MUSICAPP\n', currency='USD'), [])


class RoundSixteenTests(unittest.TestCase):
    def spec(self, path, **extra):
        return {'path': str(path), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD', **extra}

    def test_a_later_export_of_a_month_replaces_it_whole(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'a-2026-10.csv').write_text('date,merchant,amount\n2026-10-10,MUSICAPP,60.00\n'); Path(directory, 'a-2026-11.csv').write_text('date,merchant,amount\n2026-11-10,MUSICAPP,60.00\n')
            Path(directory, 'a-2026-11.csv').write_text('date,merchant,amount\n2026-11-01,COFFEE,3.00\n2026-11-10,MUSICAPP,65.00\n')
            rows = evidence.collect({'merchants': [{'subscription_id': 'm', 'descriptor': 'MUSICAPP'}], 'statements': [self.spec(Path(directory) / '*.csv')]}, '', TODAY)['evidence']
            self.assertEqual([(r['date'], r['amount']) for r in rows], [('2026-10-10', 60.0), ('2026-11-10', 65.0)])
            Path(directory, 'a-2026-11.csv').write_text('date,merchant,amount\n2026-11-01,COFFEE,3.00\n2026-11-12,COFFEE,3.00\n')
            rows = evidence.collect({'merchants': [{'subscription_id': 'm', 'descriptor': 'MUSICAPP'}], 'statements': [self.spec(Path(directory) / '*.csv')]}, '', TODAY)['evidence']
            self.assertEqual([(r['date'], r['amount']) for r in rows], [('2026-10-10', 60.0)])

    def test_a_quoting_error_fails_the_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, 's-2026-11.csv'); path.write_text('date,merchant,amount\n2026-11-10,MUSICAPP,"12.34"56\n')
            result = evidence.collect({'merchants': [{'subscription_id': 'm', 'descriptor': 'MUSICAPP'}], 'statements': [self.spec(path, decimal='.')]}, '', TODAY)
            self.assertEqual((result['evidence'], result.get('unreadable_statements')), ([], 1))

    def test_statement_coverage_is_reported(self):
        result = evidence.collect({'merchants': [{'subscription_id': 'm', 'descriptor': 'MUSICAPP'}, {'subscription_id': 'n', 'from': 'x'}]}, '', TODAY)
        self.assertEqual(result['statement_subscriptions'], ['m'])



class RoundSeventeenTests(unittest.TestCase):
    MERCHANTS = [{'subscription_id': 'm', 'descriptor': 'MUSICAPP'}]

    def spec(self, path, **extra):
        return {'path': str(path), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD', **extra}

    def collect(self, directory, **extra):
        return evidence.collect({'merchants': self.MERCHANTS, 'statements': [self.spec(Path(directory) / '*.csv', **extra)]}, '', TODAY)

    def test_a_moved_line_of_a_reexported_month_counts_once(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, '2026-11-a.csv').write_text('date,merchant,amount\n2026-11-10,MUSICAPP,60.00\n')
            Path(directory, '2026-11-a.csv').write_text('date,merchant,amount\n2026-11-11,MUSICAPP,65.00\n')  # re-exported in place
            self.assertEqual([(r['date'], r['amount']) for r in self.collect(directory)['evidence']], [('2026-11-11', 65.0)])

    def test_a_referenced_line_missing_from_a_reexported_month_is_dropped(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, '2026-11-a.csv').write_text('date,merchant,amount,ref\n2026-11-10,MUSICAPP,60.00,T1\n')
            Path(directory, '2026-11-b.csv').write_text('date,merchant,amount,ref\n2026-11-01,COFFEE,3.00,T0\n2026-11-15,COFFEE,3.00,T2\n')
            self.assertEqual(self.collect(directory, reference_column='ref')['evidence'], [])

    def test_an_other_month_is_kept(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'a-2026-10.csv').write_text('date,merchant,amount\n2026-10-10,MUSICAPP,60.00\n')
            Path(directory, 'b-2026-11.csv').write_text('date,merchant,amount\n2026-11-11,MUSICAPP,65.00\n')
            self.assertEqual(len(self.collect(directory)['evidence']), 2)

    def test_a_line_moved_to_another_month_counts_once(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'card-2026-11.csv').write_text('date,merchant,amount\n2026-11-01,MUSICAPP,65.00\n')
            Path(directory, 'card-2026-11 (1).csv').write_text('date,merchant,amount\n2026-10-31,MUSICAPP,65.00\n')
            # Two exports of one month are ambiguous: neither is read and the read is incomplete.
            result = self.collect(directory)
            self.assertEqual((result['evidence'], result['complete']), ([], False))
            Path(directory, 'card-2026-11.csv').unlink()
            self.assertEqual([(r['date'], r['amount']) for r in self.collect(directory)['evidence']], [('2026-10-31', 65.0)])

    def test_a_file_without_a_month_in_its_name_is_not_read(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'export.csv').write_text('date,merchant,amount\n2026-11-10,MUSICAPP,60.00\n')
            result = self.collect(directory)
            self.assertEqual((result['evidence'], result['unreadable_statements']), ([], 1))

    def test_a_line_break_inside_an_amount_is_refused(self):
        self.assertEqual(evidence.parse_amount('60\n123.45', '.'), (None, None))
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'card-2026-12.csv').write_text('date,merchant,amount\n2026-12-01,MUSICAPP,"60\n123.45"\n')
            self.assertEqual(self.collect(directory, decimal='.')['evidence'], [])

    def test_the_latest_export_wins_across_paths_of_one_card(self):
        with tempfile.TemporaryDirectory() as directory:
            for name, text in (('card-2026-12 (1).csv', '2026-12-02,COFFEE,3.00'), ('card-2026-12.csv', '2026-12-01,MUSICAPP,60.00'), ('card-2026-11.csv', '2026-11-30,MUSICAPP,60.00')):
                Path(directory, name).write_text(f'date,merchant,amount\n{text}\n')
            # Two files of December across two paths of one card are one ambiguous month: it gives nothing, November counts.
            specs = [self.spec(Path(directory) / name) for name in ('card-2026-11.csv', 'card-2026-12 (1).csv', 'card-2026-12.csv')]
            result = evidence.collect({'merchants': self.MERCHANTS, 'statements': specs}, '', date(2026, 12, 4))
            self.assertEqual(([r['date'] for r in result['evidence']], result['complete'], result['duplicate_statement_months']), (['2026-11-30'], False, 1))

    def test_unicode_line_separators_are_refused_in_amounts(self):
        for raw in ('60\u2028123.45', '60\u2029123.45', '60\u0085123.45', '60\t123.45'):
            self.assertEqual(evidence.parse_amount(raw, '.'), (None, None), repr(raw))

    def test_a_malformed_void_line_drops_the_card(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'card-2026-12.csv').write_text('date,merchant,amount,ref,type\n2026-12-01,MUSICAPP,60.00,T-1,PURCHASE\n')
            Path(directory, 'card-2027-01.csv').write_text('date,merchant,amount,ref,type\n2027-01-02,MUSICAPP,60.00,T-1,VOID,\n')
            result = evidence.collect({'merchants': self.MERCHANTS, 'statements': [self.spec(Path(directory) / '*.csv', reference_column='ref', type_column='type', charge_types=['PURCHASE'])]}, '', date(2027, 1, 5))
            # The broken month gives nothing; the card's other months still count, and the read is incomplete.
            self.assertEqual(([r['date'] for r in result['evidence']], result['unreadable_statements'], result['complete']), (['2026-12-01'], 1, False))

    def test_a_symlinked_name_does_not_hide_the_latest_export(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'card-2026-11.csv').write_text('date,merchant,amount\n2026-11-10,MUSICAPP,60.00\n')
            Path(directory, 'card-2026-11 (1).csv').write_text('date,merchant,amount\n2026-11-12,COFFEE,3.00\n')
            Path(directory, 'archived-card-2026-11.csv').symlink_to(Path(directory, 'card-2026-11 (1).csv'))
            specs = [self.spec(Path(directory) / name) for name in ('archived-card-2026-11.csv', 'card-2026-11 (1).csv', 'card-2026-11.csv')]
            self.assertEqual(evidence.collect({'merchants': self.MERCHANTS, 'statements': specs}, '', TODAY)['evidence'], [])

    def broken_void(self, header, line):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'card-2026-11.csv').write_text('date,merchant,amount,ref,type\n2026-11-10,MUSICAPP,60.00,T-1,PURCHASE\n')
            Path(directory, 'card-2026-12.csv').write_text(f'{header}\n{line}\n')
            spec = self.spec(Path(directory) / '*.csv', reference_column='ref', type_column='type', charge_types=['PURCHASE'])
            return evidence.collect({'merchants': self.MERCHANTS, 'statements': [spec]}, '', date(2026, 12, 4))

    def test_a_repeated_or_missing_column_fails_the_file(self):
        for header, line in (('date,merchant,amount,ref,type,ref', '2026-12-02,MUSICAPP,60.00,T-1,VOID,'), ('date,merchant,amount,type', '2026-12-02,MUSICAPP,60.00,VOID')):
            result = self.broken_void(header, line)
            self.assertEqual(([r['date'] for r in result['evidence']], result['unreadable_statements'], result['complete']), (['2026-11-10'], 1, False), header)

    def test_a_quote_inside_a_value_fails_the_file(self):
        result = self.broken_void('date,merchant,amount,ref,type', '2026-12-02,MUSICAPP,60.00,T-1",VOID')
        self.assertEqual(([r['date'] for r in result['evidence']], result['unreadable_statements'], result['complete']), (['2026-11-10'], 1, False))

    def test_a_separator_at_the_edge_of_an_amount_is_refused(self):
        for raw in ('60.00\u2029', '\u202860.00', '60.00\u0085', '60.00\n'):
            self.assertEqual(evidence.parse_amount(raw, '.'), (None, None), repr(raw))
        self.assertEqual(evidence.parse_amount(' 60.00\u00a0', '.')[0], 60.0)

    def test_amount_structure(self):
        for raw in ('12.34 USD 56', '12.34 56', 'USD 12 USD', '1 23', '12 345.6 7'):
            self.assertEqual(evidence.parse_amount(raw, '.'), (None, None), raw)
        for raw, value in (('USD 12.34', 12.34), ('12.34 USD', 12.34), ('$1 234.50', 1234.5), ("1'234.50", 1234.5), ('1 234', 1234.0)):
            self.assertEqual(evidence.parse_amount(raw, '.')[0], value, raw)
        self.assertEqual(evidence.parse_amount('1 234,56 €', ',')[0], 1234.56)


class RoundTwentyOneTests(unittest.TestCase):
    def spec(self, directory, id, **extra):
        return {'path': str(Path(directory) / f'{id}-*.csv'), 'id': id, 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD', **extra}

    def test_a_tenth_download_replaces_the_ninth(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'card-a-2026-11 (9).csv').write_text('date,merchant,amount,ref,type\n2026-11-16,MUSICAPP,60.00,T1,PURCHASE\n')
            Path(directory, 'card-a-2026-11 (10).csv').write_text('date,merchant,amount,ref,type\n2026-11-16,MUSICAPP,60.00,T1,VOID\n')
            spec = self.spec(directory, 'card-a', reference_column='ref', type_column='type', charge_types=['PURCHASE'])
            self.assertEqual(evidence.collect({'merchants': [{'subscription_id': 'a', 'descriptor': 'MUSICAPP'}], 'statements': [spec]}, '', TODAY)['evidence'], [])

    def card_b_payment(self, merchants):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'card-b-2026-11.csv').write_text('date,merchant,amount\n2026-11-16,MUSICAPP,60.00\n')
            result = evidence.collect({'merchants': merchants, 'statements': [self.spec(directory, 'card-a'), self.spec(directory, 'card-b')]}, '', TODAY)
            return [r['subscription_id'] for r in result['evidence']]

    def test_a_card_bound_rule_takes_its_cards_lines(self):
        merchants = [{'subscription_id': 'plan-a', 'descriptor': 'MUSICAPP', 'statement': 'card-a'}, {'subscription_id': 'plan-b', 'descriptor': 'MUSICAPP', 'statement': 'card-b'}]
        self.assertEqual(self.card_b_payment(merchants), ['plan-b'])

    def test_a_line_two_plans_claim_closes_neither(self):
        merchants = [{'subscription_id': 'plan-a', 'descriptor': 'MUSICAPP'}, {'subscription_id': 'plan-b', 'descriptor': 'MUSICAPP'}]
        self.assertEqual(self.card_b_payment(merchants), [])

    def test_a_rule_for_another_card_does_not_match(self):
        self.assertEqual(self.card_b_payment([{'subscription_id': 'plan-a', 'descriptor': 'MUSICAPP', 'statement': 'card-a'}]), [])


class RoundTwentyTwoTests(unittest.TestCase):
    def test_a_unicode_digit_in_a_file_name_is_text(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'card-a-2026-11-v2\u00b2.csv').write_text('date,merchant,amount\n2026-11-10,MUSICAPP,60.00\n')
            spec = {'path': str(Path(directory) / '*.csv'), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD'}
            rows = evidence.collect({'merchants': [{'subscription_id': 'm', 'descriptor': 'MUSICAPP'}], 'statements': [spec]}, '', TODAY)['evidence']
            self.assertEqual([r['amount'] for r in rows], [60.0])

    def test_a_voided_late_charge_clears_so_the_next_one_alerts(self):
        subscription = {'id': 'plan-a', 'status': 'cancelled', 'ends_at': '2026-11-10'}
        snapshot = {'subscriptions': [subscription], 'billing_evidence': {'complete': True, 'evidence': [], 'complete': True}}
        self.assertEqual({c['key']: c['state'] for c in alerts.billing_conditions(snapshot, TODAY)}, {'billing-evidence:incomplete': 'ok', 'charged-cancelled:plan-a': 'ok'})

    def test_an_unavailable_evidence_read_clears_nothing(self):
        snapshot = {'subscriptions': [{'id': 'plan-a', 'status': 'cancelled', 'ends_at': '2026-11-10'}], 'billing_evidence': {'error': 'unavailable', 'evidence': []}}
        conditions = alerts.billing_conditions(snapshot, TODAY)
        self.assertEqual({c['key']: c['state'] for c in conditions}, {'billing-evidence:incomplete': 'warn', 'charged-cancelled:plan-a': 'ok'})
        self.assertTrue(all(c.get('hold') for c in conditions if c['key'] != 'billing-evidence:incomplete'))


class RoundTwentyThreeTests(unittest.TestCase):
    CANCELLED = {'id': 'plan-a', 'status': 'cancelled', 'ends_at': '2026-11-10'}

    def states(self, snapshot):
        return {c['key']: c['state'] for c in alerts.billing_conditions(snapshot, TODAY)}

    def held(self, snapshot, open_key):
        """Conditions after apply_edges when `open_key` is stored as an open alert: no event for it, and it stays listed."""
        from datetime import datetime, timezone
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, open_key.replace(':', '_') + '.state').write_text(json.dumps({'state': 'bad', 'severity': 'P4', 'since': '2026-11-20T00:00:00+00:00'}))
            conditions = alerts.billing_conditions(snapshot, TODAY)
            events = alerts.apply_edges(conditions, directory, datetime(2026, 11, 29, tzinfo=timezone.utc))
        self.assertEqual([e['key'] for e in events], ['billing-evidence:incomplete'])
        return {c['key']: c['state'] for c in conditions}

    def test_a_snapshot_without_completeness_holds_but_raises_nothing(self):
        from datetime import datetime, timezone
        late = {'subscriptions': [self.CANCELLED], 'billing_evidence': {'evidence': []}}
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'charged-cancelled_plan-a.state').write_text(json.dumps({'state': 'bad', 'severity': 'P4', 'since': None}))
            conditions = alerts.billing_conditions(late, TODAY)
            self.assertEqual(alerts.apply_edges(conditions, directory, datetime(2026, 11, 29, tzinfo=timezone.utc)), [])
        self.assertEqual({c['key']: c['state'] for c in conditions}, {'billing-evidence:incomplete': 'ok', 'charged-cancelled:plan-a': 'bad'})

    def test_an_unreadable_card_clears_nothing(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'card-a-2026-11.csv').write_text('date,merchant,amount\n2026-11-10,COFFEE,3.00\n')
            Path(directory, 'card-b-2026-11.csv').write_text('wrong,header\n')
            specs = [{'path': str(Path(directory) / f'{card}-*.csv'), 'id': card, 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD'} for card in ('card-a', 'card-b')]
            billing = evidence.collect({'merchants': [{'subscription_id': 'plan-a', 'descriptor': 'MUSICAPP', 'statement': 'card-b'}], 'statements': specs}, '', TODAY)
        self.assertIs(billing['complete'], False)
        self.assertEqual(self.held({'subscriptions': [self.CANCELLED], 'billing_evidence': billing}, 'charged-cancelled:plan-a'), {'billing-evidence:incomplete': 'warn', 'charged-cancelled:plan-a': 'bad'})

    def test_a_missing_receipts_file_is_an_incomplete_read(self):
        self.assertIs(evidence.collect({}, '', TODAY, None, receipts_read=False)['complete'], False)
        self.assertIs(evidence.collect({}, '', TODAY)['complete'], True)
        active = {'id': 'plan-b', 'status': 'active'}
        self.assertEqual(self.held({'subscriptions': [active], 'billing_evidence': {'evidence': [], 'complete': False}}, 'dunning:plan-b'), {'billing-evidence:incomplete': 'warn', 'dunning:plan-b': 'bad'})

    def test_an_incomplete_read_still_raises(self):
        late = {'id': 'x', 'subscription_id': 'plan-a', 'status': 'paid', 'date': '2026-11-12', 'amount': 5.0, 'evidence': 'statement'}
        self.assertEqual(self.states({'subscriptions': [self.CANCELLED], 'billing_evidence': {'evidence': [late], 'complete': False}}), {'billing-evidence:incomplete': 'warn', 'charged-cancelled:plan-a': 'bad'})

    def test_a_vanished_card_file_is_an_incomplete_read(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'card-a-2026-11.csv').write_text('date,merchant,amount\n2026-11-10,COFFEE,3.00\n')
            specs = [{'path': str(Path(directory) / f'{card}-*.csv'), 'id': card, 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD'} for card in ('card-a', 'card-b')]
            billing = evidence.collect({'merchants': [{'subscription_id': 'plan-a', 'descriptor': 'MUSICAPP', 'statement': 'card-b'}], 'statements': specs}, '', TODAY)
        self.assertEqual((billing['complete'], billing['unreadable_statements']), (False, 1))


class RoundTwentySixTests(unittest.TestCase):
    SPEC = {'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD'}
    MERCHANTS = [{'subscription_id': 'plan', 'descriptor': 'MUSICAPP'}, {'subscription_id': 'plan', 'from': r'@billing\.example'}]
    FAILED = mail('f:0', '2026-11-20', 'Billing <a@billing.example>', 'Your payment failed', 'We could not process your payment.')

    def run_twice(self, second):
        with tempfile.TemporaryDirectory() as directory:
            state = str(Path(directory, 'state.json'))
            statement = Path(directory, 'card-a-2026-11.csv')
            statement.write_text('date,merchant,amount\n2026-11-21,MUSICAPP,20.00\n')
            config = {'merchants': self.MERCHANTS, 'statements': [{**self.SPEC, 'path': str(Path(directory) / 'card-a-*.csv')}]}
            first = evidence.collect(config, self.FAILED, TODAY, state)
            second(statement)
            return first, evidence.collect(config, self.FAILED, TODAY, state)

    def paid(self, result):
        return [(r['date'], r['amount']) for r in result['evidence'] if r['status'] == 'paid']

    def test_a_missing_card_file_keeps_its_last_complete_read(self):
        first, second = self.run_twice(lambda statement: statement.unlink())
        self.assertEqual(self.paid(first), [('2026-11-21', 20.0)])
        # An archived file with a kept read is not a gap: nothing it held is missing.
        self.assertEqual((self.paid(second), second['complete']), ([('2026-11-21', 20.0)], True))
        snapshot = {'subscriptions': [{'id': 'plan', 'status': 'active'}], 'billing_evidence': second}
        self.assertEqual({c['key']: c['state'] for c in alerts.billing_conditions(snapshot, TODAY)}, {'billing-evidence:incomplete': 'ok', 'dunning:plan': 'ok'})

    def test_a_readable_file_again_replaces_the_saved_read(self):
        first, second = self.run_twice(lambda statement: statement.write_text('date,merchant,amount\n2026-11-22,MUSICAPP,25.00\n'))
        self.assertEqual((self.paid(second), second['complete']), ([('2026-11-22', 25.0)], True))

    def test_a_failed_run_keeps_open_payment_alerts_listed(self):
        from datetime import datetime, timezone
        snapshot = {'subscriptions': [{'id': 'plan', 'status': 'active'}], 'billing_evidence': {'error': 'unavailable', 'evidence': [], 'unknown': []}}
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'dunning_plan.state').write_text(json.dumps({'state': 'bad', 'severity': 'P4', 'since': None}))
            conditions = alerts.billing_conditions(snapshot, TODAY)
            events = alerts.apply_edges(conditions, directory, datetime(2026, 11, 29, tzinfo=timezone.utc))
        self.assertEqual([e['key'] for e in events], ['billing-evidence:incomplete'])
        self.assertEqual({c['key']: c['state'] for c in conditions}, {'billing-evidence:incomplete': 'warn', 'dunning:plan': 'bad'})


class RoundTwentySevenTests(unittest.TestCase):
    SPEC = {'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD', 'reference_column': 'ref', 'type_column': 'type', 'charge_types': ['PURCHASE']}
    MERCHANTS = [{'subscription_id': 'plan', 'descriptor': 'MUSICAPP'}]

    def two_runs(self, files, change):
        with tempfile.TemporaryDirectory() as directory:
            state = str(Path(directory, 'state.json'))
            for name, text in files.items():
                Path(directory, name).write_text('date,merchant,amount,ref,type\n' + text + '\n')
            config = {'merchants': self.MERCHANTS, 'statements': [{**self.SPEC, 'path': str(Path(directory) / 'card-a-*.csv')}]}
            first = evidence.collect(config, '', TODAY, state)
            change(Path(directory))
            return first, evidence.collect(config, '', TODAY, state)

    @staticmethod
    def paid(result):
        return sorted((r['date'], r['amount']) for r in result['evidence'] if r['status'] == 'paid')

    def test_a_removed_month_file_keeps_its_payments(self):
        files = {'card-a-2026-10.csv': '2026-10-21,MUSICAPP,20.00,T0,PURCHASE', 'card-a-2026-11.csv': '2026-11-21,MUSICAPP,20.00,T1,PURCHASE'}
        first, second = self.two_runs(files, lambda d: (d / 'card-a-2026-11.csv').unlink())
        self.assertEqual(self.paid(second), self.paid(first))

    def test_a_readable_void_wins_over_a_kept_month(self):
        files = {'card-a-2026-10.csv': '2026-10-21,MUSICAPP,20.00,T1,PURCHASE', 'card-a-2026-11.csv': '2026-11-02,COFFEE,3.00,T2,PURCHASE'}
        def change(d):
            (d / 'card-a-2026-10.csv').write_text('wrong,header\n')
            (d / 'card-a-2026-11.csv').write_text('date,merchant,amount,ref,type\n2026-11-02,MUSICAPP,20.00,T1,VOID\n')
        first, second = self.two_runs(files, change)
        self.assertEqual((self.paid(first), self.paid(second), second['complete']), ([('2026-10-21', 20.0)], [], False))

    def test_a_state_that_cannot_be_written_never_stops_the_read(self):
        from unittest import mock
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory, 'state.json')
            with mock.patch.object(evidence.os, 'replace', side_effect=OSError(5, 'EIO')):
                result = evidence.collect({'merchants': self.MERCHANTS}, mail('f:0', '2026-11-20', 'a@billing.example', 'Your payment failed', 'x'), TODAY, str(state))
            leftovers = list(Path(directory).iterdir())
        self.assertEqual((result['complete'], leftovers), (False, []))


    def test_a_receipts_file_the_refresh_stopped_updating_is_incomplete(self):
        import contextlib, io, os, sys, time
        from unittest import mock
        with tempfile.TemporaryDirectory() as directory:
            config, receipts = Path(directory, 'c.yaml'), Path(directory, 'r.jsonl')
            config.write_text('merchants: []\n'); receipts.write_text('')
            results = []
            for age_hours in (1, 30):
                os.utime(receipts, (time.time() - age_hours * 3600,) * 2)
                out = io.StringIO()
                with mock.patch.object(sys, 'argv', ['x', '--config', str(config), '--receipts', str(receipts), '--today', '2026-11-29']), contextlib.redirect_stdout(out):
                    evidence.main()
                results.append(json.loads(out.getvalue())['complete'])
        self.assertEqual(results, [True, False])

class RoundTwentyEightTests(unittest.TestCase):
    SPEC = RoundTwentySevenTests.SPEC
    MERCHANTS = [{'subscription_id': 'plan', 'descriptor': 'MUSICAPP'}, {'subscription_id': 'plan', 'from': r'@billing\.example'}]
    HEADER = 'date,merchant,amount,ref,type\n'

    def test_archiving_the_correction_never_brings_a_void_back(self):
        with tempfile.TemporaryDirectory() as directory:
            d = Path(directory); state = str(d / 'state.json')
            (d / 'card-a-2026-11.csv').write_text(self.HEADER + '2026-11-20,MUSICAPP,20.00,T1,PURCHASE\n')
            (d / 'card-a-2026-11 (1).csv').write_text(self.HEADER + '2026-11-20,MUSICAPP,20.00,T1,VOID\n')
            config = {'merchants': self.MERCHANTS, 'statements': [{**self.SPEC, 'path': str(d / 'card-a-*.csv')}]}
            (d / 'card-a-2026-11 (1).csv').replace(d / 'card-a-2026-11.csv')  # the correction replaces the month file
            first = evidence.collect(config, '', TODAY, state)
            (d / 'card-a-2026-11 (2).csv').write_text(self.HEADER + '2026-11-20,MUSICAPP,20.00,T1,PURCHASE\n')  # old export copied back
            second = evidence.collect(config, '', TODAY, state)
        self.assertEqual((RoundTwentySevenTests.paid(first), RoundTwentySevenTests.paid(second), second['complete']), ([], [], False))

    def test_an_unreadable_state_fails_the_run_and_is_left_as_it_is(self):
        from unittest import mock
        failed = mail('f:0', '2026-11-20', 'a@billing.example', 'Your payment failed', 'x')
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory, 'state.json')
            evidence.collect({'merchants': self.MERCHANTS}, failed, TODAY, str(state))
            before = state.read_text()
            real = Path.read_text
            def broken(self, *args, **kwargs):
                if self == state:
                    raise OSError(5, 'EIO')
                return real(self, *args, **kwargs)
            with mock.patch.object(Path, 'read_text', broken), self.assertRaises(OSError):
                evidence.collect({'merchants': self.MERCHANTS}, '', TODAY, str(state))
            self.assertEqual(state.read_text(), before)

    def test_a_re_download_under_the_original_name_replaces_a_kept_correction(self):
        import os, time
        with tempfile.TemporaryDirectory() as directory:
            d = Path(directory); state = str(d / 'state.json'); now = time.time()
            original, correction = d / 'card-a-2026-11.csv', d / 'card-a-2026-11 (1).csv'
            original.write_text(self.HEADER + '2026-11-20,MUSICAPP,20.00,T1,PURCHASE\n'); os.utime(original, (now - 300,) * 2)
            correction.write_text(self.HEADER + '2026-11-20,MUSICAPP,20.00,T1,VOID\n'); os.utime(correction, (now - 200,) * 2)
            config = {'merchants': self.MERCHANTS, 'statements': [{**self.SPEC, 'path': str(d / 'card-a-*.csv')}]}
            evidence.collect(config, '', TODAY, state)
            correction.unlink()
            original.write_text(self.HEADER + '2026-11-20,MUSICAPP,25.00,T1,PURCHASE\n'); os.utime(original, (now - 100,) * 2)
            redownloaded = evidence.collect(config, '', TODAY, state)
            renamed = d / 'card-a-2026-11-old.csv'
            original.rename(renamed); os.utime(renamed, (now - 400,) * 2)
            old_renamed = evidence.collect(config, '', TODAY, state)
        self.assertEqual((RoundTwentySevenTests.paid(redownloaded), RoundTwentySevenTests.paid(old_renamed)), ([('2026-11-20', 25.0)], [('2026-11-20', 25.0)]))


class RoundTwentyNineTests(unittest.TestCase):
    def test_an_incomplete_read_can_raise(self):
        from datetime import datetime, timezone
        failed = {'id': 'f', 'subscription_id': 'plan', 'status': 'failed', 'date': '2026-11-19', 'evidence': 'receipt'}
        snapshot = {'subscriptions': [{'id': 'plan', 'status': 'active'}], 'billing_evidence': {'evidence': [failed], 'complete': False}}
        with tempfile.TemporaryDirectory() as directory:
            conditions = alerts.billing_conditions(snapshot, TODAY)
            events = alerts.apply_edges(conditions, directory, datetime(2026, 11, 29, tzinfo=timezone.utc))
        self.assertEqual([e['key'] for e in events], ['billing-evidence:incomplete', 'dunning:plan'])
        self.assertEqual({c['key']: c['state'] for c in conditions}, {'billing-evidence:incomplete': 'warn', 'dunning:plan': 'bad'})


class RoundThirtyOneTests(unittest.TestCase):
    MERCHANTS = [{'subscription_id': 'plan', 'descriptor': 'MUSICAPP'}, {'subscription_id': 'plan', 'from': r'@billing\.example'}]

    def test_a_duplicate_new_month_keeps_the_paid_month(self):
        with tempfile.TemporaryDirectory() as directory:
            d = Path(directory); state = str(d / 'state.json')
            (d / 'card-a-2026-11.csv').write_text('date,merchant,amount\n2026-11-28,MUSICAPP,20.00\n')
            config = {'merchants': self.MERCHANTS, 'statements': [{'id': 'card-a', 'path': str(d / 'card-a-*.csv'), 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD'}]}
            failed = mail('f:0', '2026-11-27', 'a@billing.example', 'Your payment failed', 'x')
            evidence.collect(config, failed, date(2026, 12, 3), state)
            for name in ('card-a-2026-12.csv', 'card-a-2026-12 (1).csv'):
                (d / name).write_text('date,merchant,amount\n2026-12-01,COFFEE,3.00\n')
            result = evidence.collect(config, failed, date(2026, 12, 3), state)
        snapshot = {'subscriptions': [{'id': 'plan', 'status': 'active'}], 'billing_evidence': result}
        self.assertEqual({c['key']: c['state'] for c in alerts.billing_conditions(snapshot, date(2026, 12, 3))}, {'billing-evidence:incomplete': 'warn', 'dunning:plan': 'ok'})
        self.assertIn('keep one file per card and month', alerts.incomplete_reason(result))

    def test_a_quoted_earlier_failure_is_not_a_new_one(self):
        for text in ('Your payment was successful.\nOn Nov 27 we wrote:\n> Your payment failed.',
                     'Thanks, your card was charged.\n> We could not process your payment.',
                     'Receipt attached.\n---------- Forwarded message ----------\nYour payment failed.'):
            self.assertFalse(evidence.is_failure('Receipt', text, first=False), text)
        self.assertTrue(evidence.is_failure('Receipt', 'Your payment failed.\nOn Nov 27 we wrote:\n> Thanks', first=False))


class RoundThirtyTwoTests(unittest.TestCase):
    def test_a_flattened_html_quote_is_not_a_new_failure(self):
        self.assertFalse(evidence.is_failure('Receipt', 'Your payment went through.On Fri, Nov 27, Billing wrote:Your payment failed.', first=False))

    def test_a_from_line_never_hides_a_real_failure(self):
        self.assertTrue(evidence.is_failure('Billing update', 'From: Example Store\nYour payment failed.', first=False))

    def test_a_refund_that_could_not_be_processed_is_not_a_failed_payment(self):
        for text in ('We were unable to process your refund.', 'Your refund payment failed.', 'We were unable to process the account credit.'):
            self.assertFalse(evidence.is_failure('Billing', text, first=False), text)
        for text in ('We were unable to process your payment.', 'We were unable to charge your card.', 'Your credit card was declined.', 'We were unable to charge your credit card.'):
            self.assertTrue(evidence.is_failure('Billing', text, first=False), text)

    def test_an_unsaved_state_is_named(self):
        self.assertIn('state could not be saved', alerts.incomplete_reason({'complete': False, 'state_unsaved': True}))


class RoundThirtyThreeTests(unittest.TestCase):
    def test_new_text_starting_with_on_is_kept(self):
        self.assertTrue(evidence.is_failure('Billing update', "On December 4, your credit card was declined. We'll retry tomorrow.On Fri, Nov 27, Billing wrote:Your receipt.", first=False))
        self.assertFalse(evidence.is_failure('Billing update', 'Your payment went through. On Fri, 27.11.2026 at 10.30, Billing wrote: Your payment failed.', first=False))

    def test_a_reason_naming_credit_keeps_the_failure(self):
        self.assertTrue(evidence.is_failure('Billing update', "Your card was declined because you exceeded your credit limit. We'll retry tomorrow.", first=False))
        self.assertFalse(evidence.is_failure('Billing update', 'We were unable to process the store credit.', first=False))


class RoundThirtyFourTests(unittest.TestCase):
    def test_an_attribution_with_an_address_is_a_quote(self):
        text = 'Thanks, your payment went through. On Fri, Nov 27, 2026 at 10:30 AM Stripe Support <support@stripe.com> wrote: Your payment failed.'
        self.assertFalse(evidence.is_failure('Re: Billing', text, first=False))
        corp = 'Thanks, your payment went through. On Fri, Nov 27, 2026 at 10:30 AM X Corp. <billing@example.com> wrote: Your payment failed.'
        self.assertFalse(evidence.is_failure('Re: Billing', corp, first=False))
        self.assertFalse(evidence.is_failure('Re: Billing', 'Paid, thanks.\nOn 27 Nov 2026, at 10:30, Billing Inc. wrote:\nYour payment failed.', first=False))


class RoundThirtySixTests(unittest.TestCase):
    def test_an_attribution_run_into_the_new_text_is_a_quote(self):
        self.assertFalse(evidence.is_failure('Re: Billing', 'ThanksOn Fri, Nov 27, 2026 at 10:30 AM Billing <billing@example.com> wrote: Your payment failed.', first=False))
        self.assertTrue(evidence.is_failure('Billing update', 'Your payment failed. We will retry on Monday.', first=False))


class RoundThirtySevenTests(unittest.TestCase):
    def test_a_cursor_style_failure_is_read(self):
        self.assertTrue(evidence.is_failure('$37.13 payment to Cursor was unsuccessful', 'Hello.', first=True))
        self.assertTrue(evidence.is_failure('Billing', 'We were unable to charge your Visa ending in 1234 for your Cursor subscription.', first=False))
        self.assertFalse(evidence.is_failure('Your payment to Cursor was successful', 'Thanks.', first=True))


class AmountRangeTests(unittest.TestCase):
    def test_one_descriptor_two_plans_split_by_amount(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 's-2026-11.csv'
            path.write_text('date,merchant,charge\n05.11.26,CHAT SUBSCR,70.00\n03.11.26,CHAT SUBSCR,700.00\n')
            config = {'merchants': [{'subscription_id': 'chat-plus', 'descriptor': 'CHAT SUBSCR', 'amount_max': 200},
                                    {'subscription_id': 'chat-pro', 'descriptor': 'CHAT SUBSCR', 'amount_min': 200}],
                      'statements': [{'path': str(path), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'charge', 'currency': 'ILS', 'date_format': 'dmy'}]}
            rows = sorted((r['subscription_id'], r['date'], r['amount']) for r in evidence.collect(config, '', TODAY)['evidence'])
            self.assertEqual(rows, [('chat-plus', '2026-11-05', 70.0), ('chat-pro', '2026-11-03', 700.0)])


if __name__ == '__main__':
    unittest.main()
