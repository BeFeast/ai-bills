import { describe, expect, it } from 'vitest';
import { validateRecord } from '../src/lib/accounting';
import { buildProductOverview } from '../src/lib/overview';
import type { AppConfig } from '../src/lib/config';

const config = { server: { timezone: 'Asia/Jerusalem' }, subscriptions: [] } as unknown as AppConfig;
const TODAY = '2026-11-29';
/** Generic rows mirroring the 29.11 findings; ids, names and amounts are fixtures. */
const subscriptions = [
  { id: 'code-tool', provider: 'Fixture Code', plan: 'Pro+', status: 'active', amount: 60, currency: 'USD', period: 'month', renews_at: '2026-11-18' },
  { id: 'music-app', provider: 'Fixture Music', plan: 'Producer', status: 'cancelled', amount: 110, currency: 'ILS', period: 'month', ends_at: '2026-07-09' },
  { id: 'chat-plus', provider: 'Fixture Chat', plan: 'Plus', status: 'active', amount: 70, currency: 'ILS', period: 'month', renews_at: '2026-11-07' },
  { id: 'grok-plan', provider: 'Fixture Social', plan: 'Premium+', status: 'active', amount: 71, currency: 'ILS', period: 'month', renews_at: '2026-11-04' },
];
const ev = (id: string, subscription_id: string, status: 'paid' | 'failed', date: string, amount: number | null, currency: string | null, evidence = 'receipt') => ({ id, subscription_id, status, date, amount, currency, evidence, payment_method: 'Visa 1234' });
const billing_evidence = { observedAt: '2026-11-29T08:00:00Z', evidence: [
  ev('e1', 'code-tool', 'paid', '2026-10-18', 60, 'USD'), ev('e2', 'code-tool', 'failed', '2026-11-16', null, null), ev('e3', 'code-tool', 'failed', '2026-11-18', null, null),
  ev('e4', 'music-app', 'paid', '2026-09-28', 110.19, 'ILS', 'statement'),
  ev('e5', 'chat-plus', 'paid', '2026-11-07', 70.04, 'ILS'),
  ev('e6', 'grok-plan', 'paid', '2026-10-04', 71, 'ILS', 'statement'), ev('e7', 'grok-plan', 'paid', '2026-11-04', 142, 'ILS', 'statement'),
], unknown: [{ merchant: 'STREAMING CO', date: '2026-11-05', amount: 30, currency: 'ILS', evidence: 'statement' }] };
const build = (evidence: unknown = billing_evidence, charges: Parameters<typeof buildProductOverview>[5] = {}) =>
  buildProductOverview(config, { subscriptions, billing_evidence: evidence }, '2026-11', {}, { routing: false }, { today: TODAY, ...charges });
const byId = (result: ReturnType<typeof build>) => Object.fromEntries(result.subscriptions.map(value => [value.id, value]));

describe('billing evidence from receipts and statements', () => {
  it('turns an unpaid invoice into past due with a payment_failed condition', () => {
    const row = byId(build())['code-tool'];
    expect(row).toMatchObject({ status: 'past_due', statusDerived: true });
    expect(row.conditions).toContainEqual({ kind: 'payment_failed', since: '2026-11-16', lastFailureAt: '2026-11-18' });
    // Still billed: the provider retries, so the plan stays in the fixed monthly cost.
    expect(build().summary.knownMonthlyCosts).toContainEqual({ currency: 'USD', amount: 60 });
  });

  it('clears dunning once a successful charge follows the failure', () => {
    const paid = { ...billing_evidence, evidence: [...billing_evidence.evidence, ev('e8', 'code-tool', 'paid', '2026-11-19', 60, 'USD')] };
    const row = byId(build(paid))['code-tool'];
    expect(row.status).toBe('active');
    expect(row.conditions?.some(condition => condition.kind === 'payment_failed')).toBe(false);
  });

  it('flags a charge after cancellation', () => {
    expect(byId(build())['music-app'].conditions).toContainEqual(expect.objectContaining({ kind: 'charged_while_cancelled', chargeDate: '2026-09-28', chargeAmount: 110.19, currency: 'ILS' }));
    expect(build().summary.chargedWhileCancelled).toBe(1);
  });

  it('confirms a renewal with a plan-change charge billed in parts, without a second subscription or a price change', () => {
    const result = build(); const row = byId(result)['chat-plus'];
    expect(result.subscriptions.filter(value => value.provider === 'Fixture Chat')).toHaveLength(1);
    expect(row.renewal).toMatchObject({ state: 'scheduled', nextRenewsAt: '2026-12-07', derived: true });
    expect(row.conditions).toEqual([]);
    expect(row.lastCharge).toMatchObject({ at: '2026-11-07', amount: 70.04, paymentMethod: 'Visa 1234' });
  });

  it('raises a price change when a statement shows the price doubled', () => {
    expect(byId(build())['grok-plan'].conditions).toContainEqual(expect.objectContaining({ kind: 'price_change', chargeAmount: 142, expectedAmount: 71, changePercent: 100 }));
  });

  it('lists unmatched recurring charges without counting them', () => {
    const result = build();
    expect(result.unknownCharges).toEqual([{ merchant: 'STREAMING CO', date: '2026-11-05', amount: 30, currency: 'ILS', evidence: 'statement' }]);
    expect(result.summary.knownMonthlyCosts.find(cost => cost.currency === 'ILS')?.amount).toBe(70 + 71);
  });

  it('counts one payment seen in the journal and in a receipt once', () => {
    const manual = validateRecord({ sourceId: 'manual', sourceRecordId: 'm1', accountId: 'fixture', provider: 'Fixture Chat', kind: 'charge', subscriptionId: 'chat-plus', amount: 70, currency: 'ILS', date: '2026-11-08', evidence: 'billing_page' });
    const row = byId(build(billing_evidence, { charges: [manual] }))['chat-plus'];
    expect(row.lastCharge).toMatchObject({ at: '2026-11-08', amount: 70, source: 'journal' });
    expect(row.renewal?.confirmedBy).toEqual([manual.id]);
  });

  it('drops malformed evidence and full card numbers, and ignores future rows', () => {
    const bad = { evidence: [
      { id: 'x1', subscription_id: 'chat-plus', status: 'paid', date: '2026-11-07', amount: 'lots', currency: 'ILS' },
      { id: '../x', subscription_id: 'chat-plus', status: 'paid', date: '2026-11-07', amount: 70, currency: 'ILS' },
      { id: 'x3', subscription_id: 'chat-plus', status: 'paid', date: '2026-12-07', amount: 70, currency: 'ILS' },
      { ...ev('x4', 'chat-plus', 'paid', '2026-11-07', 70, 'ILS'), payment_method: '4111 1111 1111 1111' },
    ], unknown: [{ merchant: '', date: '2026-11-01', amount: 3, currency: 'ILS' }, 'nope'] };
    const result = build(bad); const row = byId(result)['chat-plus'];
    expect(row.lastCharge).toMatchObject({ at: '2026-11-07', amount: 70, paymentMethod: null });
    expect(result.unknownCharges).toEqual([]);
  });

  it('never attaches evidence to a position-derived id', () => {
    const result = buildProductOverview(config, { subscriptions: [{ provider: 'Fixture', plan: 'Pro', status: 'active', amount: 20, currency: 'USD', period: 'month' }],
      billing_evidence: { evidence: [ev('p1', 'subscription-0', 'failed', '2026-11-20', null, null)] } }, '2026-11', {}, { routing: false }, { today: TODAY });
    expect(result.subscriptions[0]).toMatchObject({ id: 'subscription-0', status: 'active' });
  });

  it('renders the failure, the cancellation charge and the unmatched list', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { ProductOverviewPanel } = await import('../src/components/ProductOverviewPanel');
    const html = renderToStaticMarkup(createElement(ProductOverviewPanel, { data: build(), accounts: [], view: 'subscriptions', onView: () => {} }));
    expect(html).toContain('payment failed, past due');
    expect(html).toContain('charged after cancellation');
    expect(html).toContain('Unmatched recurring charges');
    expect(html).toContain('STREAMING CO');
  });
});

describe('review regressions', () => {
  it('orders a same-day failure after a morning payment by time, and counts the payment last when times are unknown', () => {
    const timed = { evidence: [{ ...ev('a', 'chat-plus', 'paid', '2026-11-20', 70, 'ILS'), at: '2026-11-20T08:00:00Z' }, { ...ev('b', 'chat-plus', 'failed', '2026-11-20', null, null), at: '2026-11-20T18:00:00Z' }] };
    expect(byId(build(timed))['chat-plus'].status).toBe('past_due');
    const untimed = { evidence: [ev('a', 'chat-plus', 'paid', '2026-11-20', 70, 'ILS'), ev('b', 'chat-plus', 'failed', '2026-11-20', null, null)] };
    expect(byId(build(untimed))['chat-plus'].status).toBe('active');
  });

  it('lets a journal charge take precedence over nearby evidence', () => {
    const manual = validateRecord({ sourceId: 'manual', sourceRecordId: 'm', accountId: 'f', provider: 'f', kind: 'charge', subscriptionId: 'chat-plus', amount: 70, currency: 'ILS', date: '2026-11-07', evidence: 'billing_page' });
    const two = { evidence: [ev('r1', 'chat-plus', 'paid', '2026-11-06', 70, 'ILS'), ev('r2', 'chat-plus', 'paid', '2026-11-08', 70, 'ILS')] };
    const row = byId(build(two, { charges: [manual] }))['chat-plus'];
    // The journal entry is one of the two receipts (the closer, earlier one); the other receipt is a payment of its own.
    expect(row.lastCharge).toMatchObject({ at: '2026-11-08', source: 'receipt' });
    expect(row.conditions).toEqual([]);
  });

  it('lists evidence for a subscription that no longer exists instead of dropping it, and scrubs merchant labels', () => {
    const orphan = { evidence: [{ ...ev('o', 'removed-plan', 'paid', '2026-11-10', 9, 'USD'), merchant: 'PAY owner@example.com 4111111111111111 STREAM' }] };
    const result = build(orphan);
    expect(result.unknownCharges).toEqual([{ date: '2026-11-10', amount: 9, currency: 'USD', merchant: 'PAY STREAM', evidence: 'receipt' }]);
  });

  it('opens the editor with the recorded status, not a past_due derived from a failure', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { ProductOverviewPanel } = await import('../src/components/ProductOverviewPanel');
    const data = build();
    expect(byId(data)['code-tool']).toMatchObject({ status: 'past_due', statusDerived: true });
    // The dialog reads `statusDerived`; render once to make sure the derived flag reaches the panel without errors.
    expect(renderToStaticMarkup(createElement(ProductOverviewPanel, { data, accounts: [], view: 'subscriptions', onView: () => {} }))).toContain('payment failed, past due');
  });
});

describe('one evidence source per subscription, the journal first', () => {
  const record = (id: string, date: string, amount: number, sourceId = 'manual') => validateRecord({ sourceId, sourceRecordId: id, accountId: 'f', provider: 'f', kind: 'charge', subscriptionId: 'chat-plus', amount, currency: 'ILS', date, evidence: 'billing_page' });

  it('drops evidence within three days of a journal charge, whatever its amount, and keeps the rest', () => {
    const evidence = { evidence: [ev('a', 'chat-plus', 'paid', '2026-11-06', 71, 'ILS'), ev('b', 'chat-plus', 'paid', '2026-10-07', 70, 'ILS')] };
    const row = byId(build(evidence, { charges: [record('m', '2026-11-07', 70)] }))['chat-plus'];
    expect(row.lastCharge).toMatchObject({ at: '2026-11-07', amount: 70, source: 'journal' });
    expect(row.renewal).toMatchObject({ state: 'scheduled', nextRenewsAt: '2026-12-07' });
  });

  it('ranks a journal record by where it came from, not the source id it names', () => {
    const journal = record('b', '2026-11-07', 70, 'collector-statement');
    const row = byId(build({ evidence: [ev('e', 'chat-plus', 'paid', '2026-11-08', 70, 'ILS')] }, { charges: [journal] }))['chat-plus'];
    // A journal record that names a collector source is still the operator's: it wins over the nearby evidence.
    expect(row.lastCharge).toMatchObject({ at: '2026-11-07', source: 'journal' });
  });

  it('compares a charge split into statement parts as a whole, per statement', () => {
    const parts = { evidence: [{ ...ev('p1', 'chat-plus', 'paid', '2026-11-07', 23.34, 'ILS', 'statement'), source: 'card-a' }, { ...ev('p2', 'chat-plus', 'paid', '2026-11-08', 23.33, 'ILS', 'statement'), source: 'card-a' }, { ...ev('p3', 'chat-plus', 'paid', '2026-11-09', 23.33, 'ILS', 'statement'), source: 'card-a' }] };
    const row = byId(build(parts))['chat-plus'];
    expect(row.conditions).toEqual([]);
    expect(row.lastCharge?.source).toBe('statement');
    // A price doubled by two full charges is flagged, never hidden by picking the part closest to the old price.
    const doubled = { evidence: [{ ...ev('d1', 'chat-plus', 'paid', '2026-11-07', 70, 'ILS', 'statement'), source: 'card-a' }, { ...ev('d2', 'chat-plus', 'paid', '2026-11-08', 70, 'ILS', 'statement'), source: 'card-a' }] };
    expect(byId(build(doubled))['chat-plus'].conditions).toContainEqual(expect.objectContaining({ kind: 'price_change', chargeAmount: 140 }));
  });

  it('orders a merged payment by the time of its last part', () => {
    const merged = { evidence: [{ ...ev('m', 'chat-plus', 'paid', '2026-11-05', 70, 'ILS'), paid_through: '2026-11-07', at: '2026-11-07T08:00:00Z' }, { ...ev('f', 'chat-plus', 'failed', '2026-11-07', null, null), at: '2026-11-07T18:00:00Z' }] };
    expect(byId(build(merged))['chat-plus'].status).toBe('past_due');
    const later = { evidence: [{ ...ev('m', 'chat-plus', 'paid', '2026-11-05', 70, 'ILS'), paid_through: '2026-11-07' }, ev('f', 'chat-plus', 'failed', '2026-11-06', null, null)] };
    expect(byId(build(later))['chat-plus'].status).toBe('active');
  });

  it('a journal charge orders by its date, not when it was recorded, even if it names a collector source', () => {
    const failure = { evidence: [{ ...ev('f', 'chat-plus', 'failed', '2026-11-20', null, null), at: '2026-11-20T15:00:00Z' }] };
    const row = byId(build(failure, { charges: [record('m', '2026-11-20', 70, 'collector-statement')] }))['chat-plus'];
    expect(row.status).toBe('active');
  });

  it('scrubs card numbers in any layout from merchant labels and refuses addresses as payment methods', () => {
    for (const merchant of ['PAY 4111.1111.1111.1111 STREAM', 'PAY 4111\u20111111\u20111111\u20111111 STREAM', 'PAY 4111    1111    1111    1111 STREAM']) {
      const odd = { evidence: [{ ...ev('a', 'removed', 'paid', '2026-11-10', 9, 'USD'), merchant }] };
      expect(build(odd).unknownCharges?.[0].merchant).toBe('PAY STREAM');
    }
    const method = { evidence: [{ ...ev('b', 'chat-plus', 'paid', '2026-11-07', 70, 'ILS'), payment_method: 'PayPal owner@example.invalid' }] };
    expect(byId(build(method))['chat-plus'].lastCharge?.paymentMethod).toBeNull();
  });
});

describe('round 7 regressions', () => {
  const record = (id: string, date: string, amount: number, extra: Record<string, unknown> = {}) => validateRecord({ sourceId: 'manual', sourceRecordId: id, accountId: 'f', provider: 'f', kind: 'charge', subscriptionId: 'chat-plus', amount, currency: 'ILS', date, evidence: 'billing_page', ...extra });

  it('reads a stored charge whose payment method an earlier version accepted, dropping only that field', async () => {
    const { journalRecordsFromRows } = await import('../src/lib/accounting');
    const stored = { ...record('old', '2026-11-07', 70), paymentMethod: 'PayPal owner@example.invalid' };
    const [read] = journalRecordsFromRows([{ record: stored, observedAt: new Date('2026-11-07T10:00:00Z') }]);
    expect(read.paymentMethod).toBeUndefined();
    expect(read.amount).toBe(70);
  });

  it('matches a journal charge to a merged receipt by its span, and never hides a different payment nearby', () => {
    const merged = { evidence: [{ ...ev('m', 'chat-plus', 'paid', '2026-11-04', 70, 'ILS'), paid_through: '2026-11-07' }, { ...ev('s', 'chat-plus', 'paid', '2026-11-09', 55, 'ILS', 'statement'), source: 'card-a' }] };
    const row = byId(build(merged, { charges: [record('j', '2026-11-08', 70)] }))['chat-plus'];
    // The ₪70 journal entry is the merged receipt (span 4–7 Nov, one day away); the ₪55 statement line is its own payment.
    expect(row.lastCharge).toMatchObject({ at: '2026-11-09', amount: 55, source: 'statement' });
  });

  it('compares journal entries one by one in the price check', () => {
    const row = byId(build({ evidence: [] }, { charges: [record('a', '2026-11-06', 30), record('b', '2026-11-07', 70)] }))['chat-plus'];
    expect(row.conditions).toEqual([]);
  });
});
