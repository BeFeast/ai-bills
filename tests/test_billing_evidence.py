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
    mail('t3:0', '2026-11-07', 'Chat <noreply@chat.example>', 'Your receipt', 'Go plan\nTotal ₪25.00'),
    mail('t4:0', '2026-11-07', 'Chat <noreply@chat.example>', 'Your receipt', 'Plus plan ₪70.00\nUnused time on Go -₪24.96\nAmount paid ₪45.04'),
    # A receipt nobody mapped.
    mail('t5:0', '2026-11-20', 'Someone <billing@unmapped.example>', 'Receipt for your subscription', 'Total $9.00'),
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
        config = {'merchants': MERCHANTS, 'statements': [{'path': str(path), 'date_column': 'date', 'merchant_column': 'merchant', 'amount_column': 'amount',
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


if __name__ == '__main__':
    unittest.main()
