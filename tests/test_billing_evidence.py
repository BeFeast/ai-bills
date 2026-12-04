"""Renewals PR 2: receipts and statements become billing evidence. Generic fixtures reproduce the 29.11 findings:
an unpaid invoice (dunning -> past due), a charge after cancellation, a plan change billed in two parts
(one charge, no second subscription) and a price doubling (price change). No real account data."""
import importlib.machinery, importlib.util, json, tempfile, unittest
from datetime import date, datetime, timezone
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
    {'subscription_id': 'music-app', 'descriptor': r'MUSICAPP'},
    {'subscription_id': 'chat-plus', 'from': r'@chat\.example', 'payment_method': 'Visa 1234'},
    {'subscription_id': 'grok-plan', 'descriptor': r'SOCIAL PREMIUM'},
]


def mail(id, day, sender, subject, text):
    return json.dumps({'id': id, 'date': day, 'from': sender, 'subject': subject, 'text': text})


RECEIPTS = '\n'.join([
    # Unpaid invoice: two failures, no success afterwards.
    mail('t1:0', '2026-11-16', 'Code Tool <invoices@billing.codetool.example>', 'Your payment failed', 'We could not process your payment of $60.00.'),
    mail('t2:0', '2026-11-18', 'Code Tool <invoices@billing.codetool.example>', 'Action required: payment unsuccessful', 'Your card was declined. Amount due $60.00'),
    mail('t0:0', '2026-10-18', 'Code Tool <invoices@billing.codetool.example>', 'Your receipt from Code Tool', 'Pro+ plan\nAmount paid $60.00'),
    # Plan change on one day: the cheap plan, then the upgrade with its proration credit.
    mail('t3:0', '2026-11-07', 'Chat <noreply@chat.example>', 'Your receipt', 'Go plan\nAmount paid ₪25.00'),
    mail('t4:0', '2026-11-07', 'Chat <noreply@chat.example>', 'Your receipt', 'Plus plan ₪70.00\nUnused time on Go -₪24.96\nAmount paid ₪45.04'),
    # A receipt nobody mapped.
    mail('t5:0', '2026-11-20', 'Someone <billing@unmapped.example>', 'Receipt for your subscription', 'Amount paid $9.00'),
    # Not a billing email at all.
    mail('t6:0', '2026-11-21', 'Friend <a@example.com>', 'Lunch?', 'See you at 12'),
])
STATEMENT = '\n'.join([
    'bill,date,merchant,amount,type,details,charge',
    '2026-10,04/10/2026,SOCIAL PREMIUM,71.00,regular,,71.00',
    '2026-11,04/11/2026,SOCIAL PREMIUM,142.00,regular,,142.00',
    '2026-10,28/09/2026,PAYPAL *MUSICAPP,110.19,regular,,110.19',
    '2026-11,05/10/2026,COFFEE SHOP,4.00,regular,,4.00',
    '2026-11,05/11/2026,STREAMING CO,30.00,regular,,30.00',
    '2026-11,05/10/2026,STREAMING CO,30.00,regular,,30.00',
])


def run():
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'statement.csv'
        path.write_text(STATEMENT)
        config = {'merchants': MERCHANTS, 'statements': [{'path': str(path), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount',
                                                          'currency': 'ILS', 'date_format': 'dmy', 'payment_method': 'Visa 1234'}]}
        return evidence.collect(config, RECEIPTS, TODAY)


class BillingEvidenceTests(unittest.TestCase):
    def setUp(self):
        self.result = run()
        self.rows = self.result['evidence']

    def of(self, subscription, status=None):
        return [r for r in self.rows if r['subscription_id'] == subscription and (status is None or r['status'] == status)]

    def test_unpaid_invoice_is_two_failures_after_the_last_payment(self):
        self.assertEqual([r['date'] for r in self.of('code-tool', 'failed')], ['2026-11-16', '2026-11-18'])
        self.assertEqual([(r['date'], r['amount']) for r in self.of('code-tool', 'paid')], [('2026-10-18', 60.0)])

    def test_plan_change_on_one_day_is_one_charge(self):
        paid = self.of('chat-plus', 'paid')
        self.assertEqual(len(paid), 1)
        self.assertEqual((paid[0]['amount'], paid[0]['currency'], paid[0]['payment_method']), (70.04, 'ILS', 'Visa 1234'))

    def test_price_doubling_and_charge_after_cancellation_come_from_the_statement(self):
        self.assertEqual([(r['date'], r['amount']) for r in self.of('grok-plan')], [('2026-10-04', 71.0), ('2026-11-04', 142.0)])
        self.assertEqual([(r['date'], r['amount'], r['evidence']) for r in self.of('music-app')], [('2026-09-28', 110.19, 'statement')])

    def test_unmatched_rows_are_listed_only_when_recurring_or_a_receipt(self):
        unknown = sorted((r['merchant'], r['date']) for r in self.result['unknown'])
        self.assertEqual(unknown, [('STREAMING CO', '2026-10-05'), ('STREAMING CO', '2026-11-05'), ('unmapped.example', '2026-11-20')])

    def test_ids_are_stable_and_carry_no_addresses(self):
        self.assertEqual([r['id'] for r in run()['evidence']], [r['id'] for r in self.rows])
        dumped = json.dumps(self.result)
        for private in ('invoices@', 'noreply@', 'billing@', 't1:0'):
            self.assertNotIn(private, dumped)

    def test_future_rows_are_ignored(self):
        later = evidence.collect({'merchants': MERCHANTS}, mail('x', '2026-12-05', 'Code <a@billing.codetool.example>', 'Receipt', 'Amount paid $60.00'), TODAY)
        self.assertEqual(later['evidence'], [])

    def test_alerts_raise_dunning_and_charge_after_cancellation(self):
        snapshot = {'billing_evidence': self.result, 'subscriptions': [
            {'id': 'code-tool', 'label': 'Code Tool', 'status': 'active'},
            {'id': 'music-app', 'label': 'Music App', 'status': 'cancelled', 'ends_at': '2026-07-09'},
            {'id': 'chat-plus', 'label': 'Chat', 'status': 'active'},
        ]}
        conditions = {c['key']: c for c in alerts.billing_conditions(snapshot, TODAY)}
        self.assertEqual(conditions['dunning:code-tool']['state'], 'bad')
        self.assertIn('2026-11-16', conditions['dunning:code-tool']['title'])
        self.assertEqual(conditions['dunning:chat-plus']['state'], 'ok')
        self.assertEqual(conditions['charged-cancelled:music-app']['state'], 'bad')


class ReviewRegressionTests(unittest.TestCase):
    def test_amounts_and_currencies(self):
        cases = {'Amount paid $1234.56': (1234.56, 'USD'), 'Total paid 142.00 ₪': (142.0, 'ILS'), 'Amount paid €14,99': (14.99, 'EUR'),
                 'Amount paid CAD $45.00': (45.0, 'CAD'), 'Total charged USD 1,234.50': (1234.5, 'USD'), 'Amount paid 1.234,56 €': (1234.56, 'EUR'),
                 'Amount paid KWD 1.534': (1.534, 'KWD'), 'Amount paid $60.00 for 5 seats': (60.0, 'USD')}
        for text, expected in cases.items():
            self.assertEqual(evidence.receipt_amount(text), expected, text)

    def test_classification_needs_explicit_success_and_reads_failures_per_sentence(self):
        self.assertIsNone(evidence.classify('Invoice due', 'Total due $60.00. Pay now.'))
        self.assertEqual(evidence.classify('Payment unsuccessful', 'Update your card to keep your plan.'), 'failed')
        self.assertEqual(evidence.classify('Your receipt', 'Amount paid $60.00. If your payment failed, update your card.'), 'paid')
        # A retry that succeeded inside a thread whose first subject was the failure.
        self.assertEqual(evidence.classify('Your payment failed', 'Payment successful. Amount paid $60.00'), 'paid')

    def test_statement_credits_and_duplicate_globs_and_recurring_across_files(self):
        with tempfile.TemporaryDirectory() as directory:
            one, two = Path(directory) / 'a.csv', Path(directory) / 'b.csv'
            one.write_text('date,merchant,amount\n2026-10-05,STREAMING CO,30.00\n2026-10-06,MUSICAPP,(60.00)\n2026-10-07,MUSICAPP,60.00\n')
            two.write_text('date,merchant,amount\n2026-11-05,STREAMING CO,30.00\n')
            spec = {'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD'}
            config = {'merchants': [{'subscription_id': 'music-app', 'descriptor': 'MUSICAPP'}],
                      'statements': [{**spec, 'path': str(Path(directory) / '*.csv')}, {**spec, 'path': str(one)}]}
            result = evidence.collect(config, '', TODAY)
            self.assertEqual([(r['date'], r['amount']) for r in result['evidence']], [('2026-10-07', 60.0)])
            self.assertEqual(sorted(r['date'] for r in result['unknown']), ['2026-10-05', '2026-11-05'])

    def test_merging_is_anchored_to_the_first_part(self):
        rows = [{'id': d, 'subscription_id': 's', 'status': 'paid', 'date': d, 'at': None, 'amount': 10.0, 'currency': 'USD', 'evidence': 'receipt'}
                for d in ('2026-11-24', '2026-11-26', '2026-11-29')]
        self.assertEqual(sorted(r['amount'] for r in evidence.merge_parts(rows)), [10.0, 20.0])

    def test_private_fields_never_reach_the_output(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 's.csv'
            path.write_text('date,merchant,amount\n2026-10-05,PAY owner@example.com REF 4111111111111111,30.00\n2026-11-05,PAY owner@example.com REF 4111111111111111,30.00\n')
            config = {'merchants': [{'subscription_id': 'x', 'from': 'billing', 'payment_method': 'Card 4111 1111 1111 1111'}],
                      'statements': [{'path': str(path), 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD'}]}
            result = evidence.collect(config, mail('m', '2026-11-20', 'X <a@billing.example>', 'Your receipt', 'Amount paid $5.00'), TODAY)
            dumped = json.dumps(result)
            for private in ('owner@', '4111', 'a@billing'):
                self.assertNotIn(private, dumped)
            self.assertIsNone(result['evidence'][0]['payment_method'])

    def test_state_keeps_a_failure_after_it_leaves_the_mailbox_window_and_merges_parts_across_runs(self):
        with tempfile.TemporaryDirectory() as directory:
            state = str(Path(directory) / 'state.json')
            config = {'merchants': MERCHANTS}
            evidence.collect(config, RECEIPTS, TODAY, state)
            later = evidence.collect(config, '', TODAY, state)
            self.assertEqual([r['date'] for r in later['evidence'] if r['subscription_id'] == 'code-tool' and r['status'] == 'failed'], ['2026-11-16', '2026-11-18'])
            self.assertEqual([r['amount'] for r in later['evidence'] if r['subscription_id'] == 'chat-plus'], [70.04])

    def test_alerts_ignore_paid_rows_without_amount_and_order_same_day_rows_by_time(self):
        rows = [{'subscription_id': 'a', 'status': 'paid', 'date': '2026-11-20', 'amount': None, 'currency': None},
                {'subscription_id': 'a', 'status': 'failed', 'date': '2026-11-20', 'at': '2026-11-20T18:00:00Z'},
                {'subscription_id': 'b', 'status': 'paid', 'date': '2026-11-20', 'at': '2026-11-20T08:00:00Z', 'amount': 5, 'currency': 'USD'},
                {'subscription_id': 'b', 'status': 'failed', 'date': '2026-11-20', 'at': '2026-11-20T18:00:00Z'}]
        snapshot = {'billing_evidence': {'evidence': rows}, 'subscriptions': [{'id': 'a', 'status': 'active'}, {'id': 'b', 'status': 'active'}]}
        conditions = {c['key']: c['state'] for c in alerts.billing_conditions(snapshot, TODAY)}
        self.assertEqual(conditions, {'dunning:a': 'bad', 'dunning:b': 'bad'})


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


class RoundTwoTests(unittest.TestCase):
    def test_zero_paid_invoice_and_due_total_are_not_payments(self):
        text = 'Amount paid $0.00\nTotal $60.00\nAmount due $60.00'
        self.assertEqual(evidence.receipt_amount(text), (None, None))
        found, _ = evidence.from_receipts([mail('i:0', '2026-11-20', 'X <a@billing.codetool.example>', 'Your receipt', text)], MERCHANTS, TODAY)
        self.assertEqual(found, [])

    def test_stated_failure_before_a_conditional_clause_is_a_failure(self):
        self.assertEqual(evidence.classify('Billing', 'Your payment failed; if you wish to keep your plan, update your card.'), 'failed')
        self.assertIsNone(evidence.classify('Payment failed', 'Your billing details were updated.', first=False))

    def test_minus_inside_a_statement_amount_is_a_credit(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 's.csv'
            path.write_text('date,merchant,amount\n2026-10-07,MUSICAPP,USD -60.00\n2026-10-08,MUSICAPP,60.00\n')
            config = {'merchants': [{'subscription_id': 'music-app', 'descriptor': 'MUSICAPP'}],
                      'statements': [{'path': str(path), 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD'}]}
            self.assertEqual([r['amount'] for r in evidence.collect(config, '', TODAY)['evidence']], [60.0])

    def test_dotted_card_numbers_and_addresses_are_scrubbed(self):
        self.assertEqual(evidence.scrub('PAY 4111.1111.1111.1111 STREAM'), 'PAY STREAM')
        self.assertIsNone(evidence.safe_method('PayPal owner@example.invalid'))

    def test_a_later_export_with_new_lines_on_top_keeps_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 's.csv'; state = str(Path(directory) / 'state.json')
            config = {'merchants': [{'subscription_id': 'music-app', 'descriptor': 'MUSICAPP'}],
                      'statements': [{'path': str(path), 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD'}]}
            path.write_text('date,merchant,amount\n2026-10-08,MUSICAPP,60.00\n')
            evidence.collect(config, '', TODAY, state)
            path.write_text('date,merchant,amount\n2026-11-01,COFFEE,3.00\n2026-10-08,MUSICAPP,60.00\n')
            self.assertEqual([r['amount'] for r in evidence.collect(config, '', TODAY, state)['evidence']], [60.0])

    def test_alerts_order_by_time_and_use_the_last_part_day(self):
        rows = [{'subscription_id': 'a', 'status': 'paid', 'evidence': 'receipt', 'date': '2026-11-20', 'at': '2026-11-20T08:00:00Z', 'amount': 60, 'currency': 'USD'},
                {'subscription_id': 'a', 'status': 'failed', 'evidence': 'receipt', 'date': '2026-11-20', 'at': '2026-11-20T18:00:00Z'},
                {'subscription_id': 'b', 'status': 'paid', 'evidence': 'receipt', 'date': '2026-11-05', 'paid_through': '2026-11-07', 'amount': 60, 'currency': 'USD'},
                {'subscription_id': 'b', 'status': 'failed', 'evidence': 'receipt', 'date': '2026-11-06'}]
        snapshot = {'billing_evidence': {'evidence': rows}, 'subscriptions': [{'id': 'a', 'status': 'active'}, {'id': 'b', 'status': 'active'}]}
        self.assertEqual({c['key']: c['state'] for c in alerts.billing_conditions(snapshot, TODAY)}, {'dunning:a': 'bad', 'dunning:b': 'ok'})

    def test_merged_parts_carry_the_last_day(self):
        rows = [{'id': d, 'subscription_id': 's', 'status': 'paid', 'date': d, 'at': None, 'amount': 10.0, 'currency': 'USD', 'evidence': 'receipt'} for d in ('2026-11-05', '2026-11-07')]
        merged = evidence.merge_parts(rows)
        self.assertEqual([(r['date'], r['paid_through'], r['amount']) for r in merged], [('2026-11-05', '2026-11-07', 20.0)])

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
            result = subprocess.run(['node', str(reader), endpoint, '0', 'receipt'], env=env, capture_output=True, text=True, timeout=30)
            # Refused before any request: neither the lifecycle owner nor the CDP endpoint was contacted.
            self.assertEqual((result.returncode, result.stdout, hits), (1, '', []))
        finally:
            server.shutdown(); server.server_close()

    def test_fields_on_one_line_are_read_separately(self):
        self.assertEqual(evidence.receipt_amount('Total $60.00\nAmount paid $60.00 | Amount due $0.00'), (60.0, 'USD'))
        self.assertEqual(evidence.receipt_amount('Amount paid $0.00 | Total $60.00\nBalance due $60.00'), (None, None))

    def test_unicode_separators_in_card_numbers_are_scrubbed(self):
        self.assertEqual(evidence.scrub('PAY 4111\u20111111\u20111111\u20111111 STREAM'), 'PAY STREAM')

    def test_statement_ids_do_not_depend_on_the_card_display_name(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 's.csv'; state = str(Path(directory) / 'state.json')
            path.write_text('date,merchant,amount\n2026-10-08,MUSICAPP,60.00\n')
            spec = {'path': str(path), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD'}
            merchants = [{'subscription_id': 'music-app', 'descriptor': 'MUSICAPP'}]
            evidence.collect({'merchants': merchants, 'statements': [{**spec, 'payment_method': 'Visa 1234'}]}, '', TODAY, state)
            later = evidence.collect({'merchants': merchants, 'statements': [{**spec, 'payment_method': 'Business Visa 1234'}]}, '', TODAY, state)
            self.assertEqual([r['amount'] for r in later['evidence']], [60.0])

class RoundFourTests(unittest.TestCase):
    def test_any_label_with_more_than_four_digits_loses_all_digits(self):
        self.assertEqual(evidence.scrub('PAY 4111    1111    1111    1111 STREAM'), 'PAY STREAM')
        self.assertEqual(evidence.scrub('STORE 1234'), 'STORE 1234')

    def test_bars_without_spaces_split_fields(self):
        self.assertEqual(evidence.receipt_amount('Amount paid $0.00|Total $60.00'), (None, None))
        self.assertEqual(evidence.receipt_amount('Amount paid $60.00|Amount due $0.00'), (60.0, 'USD'))

    def test_same_day_charges_from_two_statements_stay_two_payments(self):
        rows = [{'id': i, 'source': src, 'subscription_id': 's', 'status': 'paid', 'date': '2026-11-10', 'at': None, 'amount': 60.0, 'currency': 'USD', 'evidence': 'statement'}
                for i, src in (('a', 'card-a'), ('b', 'card-b'))]
        self.assertEqual(sorted(r['amount'] for r in evidence.merge_parts(rows)), [60.0, 60.0])

class RoundFiveTests(unittest.TestCase):
    def test_statement_lines_are_never_merged(self):
        rows = [{'id': i, 'source': 'card-a', 'subscription_id': 's', 'status': 'paid', 'date': d, 'at': None, 'amount': a, 'currency': 'USD', 'evidence': 'statement'}
                for i, d, a in (('a', '2026-11-10', 60.0), ('b', '2026-11-11', 65.0))]
        self.assertEqual(sorted(r['amount'] for r in evidence.merge_parts(rows)), [60.0, 65.0])

    def test_label_and_amount_in_separate_fields_and_trailing_codes(self):
        self.assertEqual(evidence.receipt_amount('Amount paid|$0.00\nTotal $60.00'), (None, None))
        self.assertEqual(evidence.receipt_amount('Total paid $60.00 CAD'), (60.0, 'CAD'))
        self.assertEqual(evidence.classify('Billing', 'Your payment could not be completed.'), 'failed')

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


class OneSourceTests(unittest.TestCase):
    def test_receipt_rules_win_and_their_statement_lines_are_dropped(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 's.csv'
            path.write_text('date,merchant,amount\n2026-11-07,CHAT SUBSCR,70.00\n2026-10-07,CHAT SUBSCR,70.00\n')
            config = {'merchants': [{'subscription_id': 'chat-plus', 'from': r'@chat\.example'}, {'subscription_id': 'chat-plus', 'descriptor': 'CHAT SUBSCR'},
                                    {'subscription_id': 'both', 'from': 'x', 'descriptor': 'y'}],
                      'statements': [{'path': str(path), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'ILS'}]}
            result = evidence.collect(config, mail('c:0', '2026-11-07', 'Chat <noreply@chat.example>', 'Your receipt', 'Amount paid ₪70.00'), TODAY)
            self.assertEqual([(r['evidence'], r['date']) for r in result['evidence']], [('receipt', '2026-11-07')])
            self.assertEqual(result['unknown'], [])
            self.assertIsNone(evidence.rule_source({'subscription_id': 'both', 'from': 'x', 'descriptor': 'y'}))

    def test_amount_fields_and_phrases(self):
        self.assertEqual(evidence.receipt_amount('Amount paid | FEE $60.00 | Total $0.00'), (None, None))
        self.assertEqual(evidence.receipt_amount('Total paid $60.00  CAD'), (60.0, 'CAD'))
        self.assertEqual(evidence.classify('Your receipt', 'Payment successful. Total $60.00. Your download could not be completed.'), 'paid')

    def test_unreadable_config_prints_a_fixed_diagnostic(self):
        import subprocess, sys as system
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / 'c.yaml'
            config.write_text('gmail:\n  - query: "to:owner@example.invalid\n  [broken\n')
            for script, extra in (('ai-billing-evidence', []), ('ai-gmail-receipts-refresh', ['--output', str(Path(directory) / 'r.jsonl')])):
                result = subprocess.run([system.executable, str(Path(__file__).parents[1] / 'collector' / script), '--config', str(config), *extra], capture_output=True, text=True, timeout=60)
                self.assertEqual(result.returncode, 1)
                self.assertNotIn('owner@', result.stderr + result.stdout)


class RoundSevenTests(unittest.TestCase):
    def test_a_kept_statement_line_stops_counting_once_a_receipt_rule_exists(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 's.csv'; state = str(Path(directory) / 'state.json')
            path.write_text('date,merchant,amount\n2026-11-07,CHAT SUBSCR,70.00\n')
            statement_rule = {'subscription_id': 'chat-plus', 'descriptor': 'CHAT SUBSCR'}
            spec = {'path': str(path), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'ILS'}
            evidence.collect({'merchants': [statement_rule], 'statements': [spec]}, '', TODAY, state)
            later = evidence.collect({'merchants': [{'subscription_id': 'chat-plus', 'from': r'@chat\.example'}, statement_rule], 'statements': [spec]},
                                     mail('c:0', '2026-11-07', 'Chat <noreply@chat.example>', 'Your receipt', 'Amount paid ₪70.00'), TODAY, state)
            self.assertEqual([(r['evidence'], r['amount']) for r in later['evidence']], [('receipt', 70.0)])

    def test_an_unreadable_paid_amount_never_falls_back_to_the_total(self):
        self.assertEqual(evidence.receipt_amount('Amount paid | 0.00 | Total $60.00'), (None, None))
        # No paid line with an amount: no charge (a total alone may be an unpaid invoice).
        self.assertEqual(evidence.receipt_amount('You paid with PayPal.\nTotal $60.00'), (None, None))
        self.assertEqual(evidence.receipt_amount('Amount paid | 0.00 | Total $60.00\nA payment of $60.00 is required.'), (None, None))
        self.assertEqual(evidence.classify('Billing', 'Your card could not be charged.'), 'failed')


class RoundEightTests(unittest.TestCase):
    def test_switching_receipts_to_a_statement_never_counts_both(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 's.csv'; state = str(Path(directory) / 'state.json')
            path.write_text('date,merchant,amount\n2026-11-07,CHAT SUBSCR,60.00\n')
            spec = {'path': str(path), 'id': 'card-a', 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount', 'currency': 'USD'}
            receipt_rule = {'subscription_id': 'chat-plus', 'from': r'@chat\.example'}
            evidence.collect({'merchants': [receipt_rule], 'statements': [spec]}, mail('c:0', '2026-11-07', 'Chat <noreply@chat.example>', 'Your receipt', 'Amount paid $60.00'), TODAY, state)
            later = evidence.collect({'merchants': [{'subscription_id': 'chat-plus', 'descriptor': 'CHAT SUBSCR'}], 'statements': [spec]}, '', TODAY, state)
            self.assertEqual([(r['evidence'], r['amount']) for r in later['evidence'] if r['status'] == 'paid'], [('statement', 60.0)])


class RoundNineTests(unittest.TestCase):
    def test_a_zero_paid_value_on_the_next_line_is_never_replaced_by_the_total(self):
        self.assertEqual(evidence.receipt_amount('Amount paid\n$0.00 (USD)\nTotal $60.00'), (None, None))
        self.assertEqual(evidence.receipt_amount('Amount paid\n$60.00 (USD)'), (60.0, 'USD'))

    def test_parts_keep_their_dates_and_one_payment_in_two_emails_counts_once(self):
        parts = [{'id': d, 'subscription_id': 's', 'status': 'paid', 'date': d, 'at': None, 'amount': a, 'currency': 'USD', 'evidence': 'receipt', 'ref': None} for d, a in (('2026-11-30', 30.0), ('2026-12-01', 30.5))]
        merged = evidence.merge_parts(parts)
        self.assertEqual([(r['amount'], r['parts']) for r in merged], [(60.5, [{'date': '2026-11-30', 'amount': 30.0}, {'date': '2026-12-01', 'amount': 30.5}])])
        twice = [{'id': i, 'subscription_id': 's', 'status': 'paid', 'date': '2026-11-10', 'at': None, 'amount': 60.0, 'currency': 'USD', 'evidence': 'receipt', 'ref': 'inv-1'} for i in ('a', 'b')]
        self.assertEqual([r['amount'] for r in evidence.merge_parts(twice)], [60.0])
        separate = [{**twice[0], 'ref': 'inv-1'}, {**twice[1], 'ref': 'inv-2'}]
        self.assertEqual([r['amount'] for r in evidence.merge_parts(separate)], [120.0])

    def test_prefixed_dollars_and_apostrophe_thousands(self):
        self.assertEqual(evidence.receipt_amount('Amount paid CA$60.00'), (60.0, 'CAD'))
        self.assertEqual(evidence.receipt_amount('Amount paid CHF 1’234.56'), (1234.56, 'CHF'))
        self.assertEqual(evidence.receipt_amount('Amount paid XX$60.00'), (None, None))


class RoundTenTests(unittest.TestCase):
    def test_unambiguous_paid_amounts_only(self):
        self.assertEqual(evidence.receipt_amount('Amount paid\nCA$0.00\nTotal CA$60.00'), (None, None))
        self.assertEqual(evidence.receipt_amount('Amount paid COP$60,000'), (None, None))
        self.assertEqual(evidence.receipt_amount('Amount paid CHF 1\u202f234.56'), (1234.56, 'CHF'))
        self.assertEqual(evidence.receipt_amount('Amount paid $60.00\nYou paid $50.00'), (None, None))
        self.assertEqual(evidence.receipt_amount('Total $60.00'), (None, None))


if __name__ == '__main__':
    unittest.main()
