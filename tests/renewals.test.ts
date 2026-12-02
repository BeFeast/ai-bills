import { describe, expect, it } from 'vitest';
import { accountingOverview, AccountingInputError, effectiveRecords, opaqueId, validateRecord, type FinancialRecord } from '../src/lib/accounting';
const opaque = (sourceRecordId: string) => opaqueId(`charge\0fixture-receipts\0${sourceRecordId}`);
import { buildProductOverview } from '../src/lib/overview';
import { addPeriods, deriveRenewal } from '../src/lib/renewals';
import { validateSubscriptionPatch, SubscriptionInputError } from '../src/lib/subscription-overrides';
import type { AppConfig } from '../src/lib/config';

const config = { server: { timezone: 'Asia/Jerusalem' }, subscriptions: [] } as unknown as AppConfig;
const TODAY = '2026-12-02';
let n = 0;
/** A charge as the journal stores it; generic fixture names only. */
const charge = (subscriptionId: string, date: string, amount: number, extra: Record<string, unknown> = {}): FinancialRecord => validateRecord({
  sourceId: 'fixture-receipts', sourceRecordId: `r-${++n}`, accountId: 'fixture-account', provider: 'Fixture AI', kind: 'charge',
  subscriptionId, amount, currency: 'USD', date, evidence: 'receipt', ...extra,
}, '2026-12-01T10:00:00Z');
/** One fixture row per kind and per status. */
const inventory = [
  { id: 'fixed-active', provider: 'Fixture AI', plan: 'Pro', status: 'active', amount: 20, currency: 'USD', period: 'month', renews_at: '2026-11-10', category: 'ai', kind: 'subscription', payment_method: 'Visa 1234', billing_account: 'owner@example.com', cancel_url: 'https://fixture.example.com/cancel' },
  { id: 'fixed-past-due', provider: 'Fixture Code', plan: 'Plus', status: 'past_due', amount: 60, currency: 'USD', period: 'month', renews_at: '2026-11-18' },
  { id: 'fixed-cancelled', provider: 'Fixture Music', plan: 'Producer', status: 'cancelled', amount: 30, currency: 'USD', period: 'month' },
  { id: 'fixed-expired', provider: 'Fixture Old', plan: 'Legacy', status: 'expired', amount: 10, currency: 'USD', period: 'month' },
  { id: 'fixed-unknown', provider: 'Fixture Maybe', plan: 'Cloud', status: 'unknown', amount: 20, currency: 'USD', period: 'month' },
  { id: 'annual', provider: 'Fixture Year', plan: 'Team', status: 'active', amount: 120, currency: 'EUR', period: 'year', renews_at: '2027-03-01', category: 'infrastructure' },
  { id: 'metered', provider: 'Fixture Model API', plan: 'Usage', status: 'active', kind: 'payg', category: 'ai' },
  { id: 'gpu-credit', provider: 'Fixture GPU', plan: 'Credit', status: 'active', kind: 'prepaid', category: 'infrastructure', amount: 50, currency: 'USD', period: 'month' },
];
const overview = (charges: FinancialRecord[] = [], rows: unknown[] = inventory) => buildProductOverview(config, { subscriptions: rows }, '2026-12', {}, { routing: false }, { charges, today: TODAY });
const byId = (result: ReturnType<typeof overview>) => Object.fromEntries(result.subscriptions.map(value => [value.id, value]));

describe('subscription billing fields', () => {
  it('projects category, kind, payment method, billing account, last charge and cancel URL with safe defaults', () => {
    const rows = byId(overview([], [...inventory, { id: 'bare', provider: 'Fixture Bare', plan: 'Basic', status: 'active', last_charge_at: '2026-11-03', last_charge_amount: 21, last_charge_currency: 'USD', payment_method: 'Card 4111 1111 1111 1111', cancel_url: 'javascript:alert(1)', kind: 'lifetime', category: 'personal' }]));
    expect(rows['fixed-active']).toMatchObject({ category: 'ai', kind: 'subscription', paymentMethod: 'Visa 1234', billingAccount: 'owner@example.com', cancelUrl: 'https://fixture.example.com/cancel' });
    expect(rows.annual.category).toBe('infrastructure');
    expect(rows.metered.kind).toBe('payg');
    expect(rows['gpu-credit'].kind).toBe('prepaid');
    // Unknown kinds and categories fall back; a full card number and a non-http URL are never carried.
    expect(rows.bare).toMatchObject({ category: 'ai', kind: 'subscription', paymentMethod: null, cancelUrl: null, lastChargeAt: '2026-11-03', lastChargeAmount: 21, lastChargeCurrency: 'USD' });
    expect(rows.bare.lastCharge).toEqual({ at: '2026-11-03', amount: 21, currency: 'USD', source: 'declared', paymentMethod: null });
  });

  it('keeps PAYG and prepaid rows out of the fixed monthly total, the unknown-price count and the plan count', () => {
    const result = overview();
    // Fixed: active $20 + past_due $60 (still billed, retried) in USD, annual €120/12; prepaid $50 and PAYG excluded.
    expect(result.summary.knownMonthlyCosts).toEqual([{ currency: 'USD', amount: 80 }, { currency: 'EUR', amount: 10 }]);
    expect(result.summary.unknownPriceCount).toBe(0);
    expect(result.summary.activeSubscriptionCount).toBe(3);
    expect(result.summary.meteredCount).toBe(2);
  });

  it('still counts a fixed plan without a price as unknown, but never a metered one', () => {
    const result = overview([], [{ id: 'a', provider: 'Fixture', plan: 'Pro', status: 'active' }, { id: 'b', provider: 'Fixture API', plan: 'Usage', status: 'active', kind: 'payg' }]);
    expect(result.summary.unknownPriceCount).toBe(1);
  });

  it('shows month-to-date charges per currency for metered rows', () => {
    const rows = byId(overview([charge('metered', '2026-11-28', 9), charge('metered', '2026-12-01', 4.5), charge('metered', '2026-12-02', 3, { currency: 'EUR' })]));
    expect(rows.metered.monthToDate).toEqual([{ currency: 'USD', amount: 4.5 }, { currency: 'EUR', amount: 3 }]);
    expect(rows.metered.renewal?.state).toBe('none');
  });
});

describe('renewal roll-forward', () => {
  it('derives the next date from a matching charge within ±3 days', () => {
    const rows = byId(overview([charge('fixed-active', '2026-11-12', 20)]));
    expect(rows['fixed-active'].renewal).toMatchObject({ state: 'scheduled', nextRenewsAt: '2026-12-10', derived: true, unconfirmedSince: null });
    expect(rows['fixed-active'].renewsAt).toBe('2026-11-10');
  });

  it('marks a past date without a matching charge as not confirmed', () => {
    const rows = byId(overview([charge('fixed-active', '2026-11-14', 20), charge('other-plan', '2026-11-10', 20)]));
    expect(rows['fixed-active'].renewal).toMatchObject({ state: 'not_confirmed', nextRenewsAt: '2026-11-10', unconfirmedSince: '2026-11-10', derived: false });
    expect(overview().summary.renewalsNotConfirmed).toBe(2);
  });

  it('rolls several periods only while each one has its own charge', () => {
    const plan = { id: 'p', kind: 'subscription' as const, status: 'active', amount: 20, currency: 'USD', period: 'month' as const, renewsAt: '2026-08-31' };
    const three = [charge('p', '2026-08-31', 20), charge('p', '2026-09-30', 20), charge('p', '2026-10-31', 20), charge('p', '2026-11-29', 20)];
    expect(deriveRenewal(plan, three, TODAY)).toMatchObject({ state: 'scheduled', nextRenewsAt: '2026-12-31', derived: true });
    expect(deriveRenewal(plan, three.slice(0, 2), TODAY)).toMatchObject({ state: 'not_confirmed', unconfirmedSince: '2026-10-31' });
    // One charge confirms one renewal: two dates never share it.
    expect(deriveRenewal({ ...plan, renewsAt: '2026-10-01' }, [charge('p', '2026-10-30', 20)], TODAY)).toMatchObject({ state: 'not_confirmed', unconfirmedSince: '2026-10-01' });
  });

  it('rolls yearly plans by a year and keeps the anchor day at month ends', () => {
    expect(addPeriods('2026-01-31', 'month', 1)).toBe('2026-02-28');
    expect(addPeriods('2026-01-31', 'month', 2)).toBe('2026-03-31');
    expect(addPeriods('2024-02-29', 'year', 1)).toBe('2025-02-28');
    const plan = { id: 'y', kind: 'subscription' as const, status: 'active', amount: 120, currency: 'EUR', period: 'year' as const, renewsAt: '2026-03-01' };
    expect(deriveRenewal(plan, [charge('y', '2026-02-27', 120, { currency: 'EUR' })], TODAY)).toMatchObject({ state: 'scheduled', nextRenewsAt: '2027-03-01' });
  });

  it('does not derive without a period, for metered rows, refunds or cancelled plans', () => {
    const plan = { id: 'u', kind: 'subscription' as const, status: 'active', amount: 20, currency: 'USD', period: 'unknown' as const, renewsAt: '2026-11-10' };
    expect(deriveRenewal(plan, [charge('u', '2026-11-10', 20)], TODAY).state).toBe('period_unknown');
    expect(deriveRenewal({ ...plan, period: 'month' }, [charge('u', '2026-11-10', -20)], TODAY).state).toBe('not_confirmed');
    expect(deriveRenewal({ ...plan, period: 'month', status: 'cancelled' }, [], TODAY).state).toBe('none');
    expect(deriveRenewal({ ...plan, period: 'month', kind: 'payg' }, [], TODAY).state).toBe('none');
    expect(deriveRenewal({ ...plan, period: 'month', renewsAt: '2026-12-05' }, [], TODAY)).toMatchObject({ state: 'scheduled', nextRenewsAt: '2026-12-05', derived: false });
  });

  it('uses the newer of the declared and the journal last charge', () => {
    const rows = byId(overview([charge('fixed-active', '2026-11-12', 20, { paymentMethod: 'Visa 1234' })], [{ ...inventory[0], last_charge_at: '2026-10-10', last_charge_amount: 20, last_charge_currency: 'USD' }]));
    expect(rows['fixed-active'].lastCharge).toEqual({ at: '2026-11-12', amount: 20, currency: 'USD', source: 'journal', paymentMethod: 'Visa 1234' });
  });
});

describe('price change condition', () => {
  it('raises a condition when the latest charge differs by more than 2% in the same currency', () => {
    const rows = byId(overview([charge('fixed-active', '2026-11-12', 40)]));
    expect(rows['fixed-active'].conditions).toEqual([expect.objectContaining({ kind: 'price_change', chargeAmount: 40, expectedAmount: 20, currency: 'USD', changePercent: 100 })]);
    expect(overview([charge('fixed-active', '2026-11-12', 40)]).summary.priceChanges).toBe(1);
  });

  it('stays quiet within 2%, across currencies and once the latest charge matches again', () => {
    expect(byId(overview([charge('fixed-active', '2026-11-12', 20.4)]))['fixed-active'].conditions).toEqual([]);
    expect(byId(overview([charge('fixed-active', '2026-11-12', 70, { currency: 'ILS' })]))['fixed-active'].conditions).toEqual([]);
    expect(byId(overview([charge('fixed-active', '2026-10-12', 30), charge('fixed-active', '2026-11-12', 20)]))['fixed-active'].conditions).toEqual([]);
  });
});

describe('charge journal records', () => {
  const base = { sourceId: 'fixture-receipts', sourceRecordId: 'c-1', accountId: 'fixture-account', provider: 'Fixture AI', kind: 'charge', amount: 20, currency: 'USD', date: '2026-11-10', subscriptionId: 'fixed-active', evidence: 'statement' };

  it('requires a subscription and evidence and keeps the payment method to the last four digits', () => {
    expect(validateRecord(base)).toMatchObject({ kind: 'charge', subscriptionId: 'fixed-active', evidence: 'statement' });
    expect(validateRecord({ ...base, paymentMethod: 'PayPal ← Visa 5678' }).paymentMethod).toBe('PayPal ← Visa 5678');
    expect(() => validateRecord({ ...base, subscriptionId: undefined })).toThrow(AccountingInputError);
    expect(() => validateRecord({ ...base, evidence: 'reset_window' })).toThrow(AccountingInputError);
    expect(() => validateRecord({ ...base, paymentMethod: '4111 1111 1111 1111' })).toThrow(AccountingInputError);
    expect(() => validateRecord({ ...base, paymentMethod: 'Visa 12345' })).toThrow(AccountingInputError);
  });

  it('refuses charge-only fields on other record kinds', () => {
    expect(() => validateRecord({ ...base, kind: 'payment' })).toThrow(/charge records only/);
    const { subscriptionId: _s, evidence: _e, ...payment } = base;
    expect(validateRecord({ ...payment, kind: 'payment' }).subscriptionId).toBeUndefined();
  });

  it('applies a correction as a new record and keeps the original stored', async () => {
    const original = validateRecord(base);
    const correction = validateRecord({ ...base, sourceRecordId: 'c-1-fix', amount: 22, supersedes: original.id });
    expect(effectiveRecords([original, correction])).toEqual([correction]);
    expect(() => validateRecord({ ...base, supersedes: original.id })).toThrow(/supersede itself/);
    // Charges are their own figure, apart from payments; the superseded one is not counted twice.
    const view = await accountingOverview({}, '2026-11', { records: [original, correction], observedAt: '2026-12-01T00:00:00Z' });
    expect(view.chargesUsd).toBe(22);
    expect(view.paymentsUsd).toBeNull();
    expect(view.records.map(row => row.id)).toEqual([correction.id]);
  });
});

describe('subscription overrides for billing fields', () => {
  it('accepts the new fields and past_due', () => {
    const { changes } = validateSubscriptionPatch({ id: 'x', status: 'past_due', category: 'infrastructure', kind: 'payg', paymentMethod: ' Visa 1234 ', billingAccount: 'owner@example.com', cancelUrl: 'https://fixture.example.com/cancel', lastChargeAt: '2026-11-10', lastChargeAmount: 20, lastChargeCurrency: 'USD' });
    expect(changes).toMatchObject({ status: 'past_due', category: 'infrastructure', kind: 'payg', paymentMethod: 'Visa 1234', cancelUrl: 'https://fixture.example.com/cancel', lastChargeAt: '2026-11-10' });
    expect(validateSubscriptionPatch({ id: 'x', paymentMethod: '', cancelUrl: '' }).changes).toEqual({ paymentMethod: null, cancelUrl: null });
  });

  it('rejects card numbers, non-https cancel pages and unknown kinds', () => {
    for (const patch of [{ paymentMethod: '4111111111111111' }, { cancelUrl: 'http://fixture.example.com' }, { kind: 'lifetime' }, { category: 'personal' }, { status: 'paused' }, { lastChargeAt: '2026-13-01' }, { lastChargeCurrency: 'usd' }])
      expect(() => validateSubscriptionPatch({ id: 'x', ...patch })).toThrow(SubscriptionInputError);
  });
});

describe('renewals in the subscriptions view', () => {
  it('shows derived and unconfirmed renewals, payment method, price change and a separate PAYG section', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { ProductOverviewPanel } = await import('../src/components/ProductOverviewPanel');
    const data = overview([charge('fixed-active', '2026-11-11', 25), charge('metered', '2026-12-01', 4.5)]);
    const html = renderToStaticMarkup(createElement(ProductOverviewPanel, { data, accounts: [], view: 'subscriptions', onView: () => {} }));
    expect(html).toContain('Derived from 1 confirmed charge');
    expect(html).toContain('Renewal not confirmed: no matching charge');
    expect(html).toContain('Visa 1234');
    expect(html).toContain('price +25%');
    expect(html).toContain('payment past due');
    expect(html).toContain('Cancel page ↗');
    expect(html).toContain('Pay-as-you-go and prepaid');
    expect(html).toContain('Prepaid balance');
    // The metered section is its own table: the PAYG row is not listed among fixed plans.
    const plans = html.slice(0, html.indexOf('Pay-as-you-go and prepaid'));
    expect(plans).not.toContain('Fixture Model API');
  });
});

describe('review regressions', () => {
  const base = { sourceId: 'fixture-receipts', accountId: 'fixture-account', provider: 'Fixture AI', amount: 20, currency: 'USD', date: '2026-11-10' };
  const memoryStore = () => {
    const rows: { recordId: string; record: unknown; observedAt: Date }[] = [];
    return { rows, read: async () => ({ rows }), add: async (added: typeof rows) => { rows.push(...added); return added.length; } };
  };

  it('keeps charges apart from payments, so the same money imported both ways is never summed', async () => {
    const { appendFinancialRecordsTo, journalRecordsFromRows } = await import('../src/lib/accounting');
    const store = memoryStore();
    await appendFinancialRecordsTo(store, [{ ...base, sourceRecordId: 'p-1', kind: 'payment' }, { ...base, sourceRecordId: 'c-1', kind: 'charge', subscriptionId: 'fixed-active', evidence: 'statement' }]);
    const view = await accountingOverview({}, '2026-11', { records: journalRecordsFromRows(store.rows), observedAt: null });
    expect([view.paymentsUsd, view.chargesUsd]).toEqual([20, 20]);
    const payment = journalRecordsFromRows(store.rows)[0];
    await expect(appendFinancialRecordsTo(store, [{ ...base, sourceRecordId: 'c-2', kind: 'charge', subscriptionId: 'fixed-active', evidence: 'statement', supersedes: payment.id }])).rejects.toThrow(/in force/);
  });

  it('accepts a correction chain and refuses branches, cross-subscription and future charges', async () => {
    const { appendFinancialRecordsTo, journalRecordsFromRows } = await import('../src/lib/accounting');
    const store = memoryStore();
    const charge = { ...base, kind: 'charge', subscriptionId: 'fixed-active', evidence: 'receipt' };
    await appendFinancialRecordsTo(store, [{ ...charge, sourceRecordId: 'a' }]);
    const [a] = journalRecordsFromRows(store.rows);
    await appendFinancialRecordsTo(store, [{ ...charge, sourceRecordId: 'b', amount: 21, supersedes: a.id }]);
    const b = journalRecordsFromRows(store.rows)[1];
    await appendFinancialRecordsTo(store, [{ ...charge, sourceRecordId: 'c', amount: 22, supersedes: b.id }]);
    expect(effectiveRecords(journalRecordsFromRows(store.rows)).map(row => row.amount)).toEqual([22]);
    // A second correction of A or of the replaced B would be a branch.
    for (const target of [a.id, b.id]) await expect(appendFinancialRecordsTo(store, [{ ...charge, sourceRecordId: `x-${target}`, amount: 23, supersedes: target }])).rejects.toThrow(/in force/);
    await expect(appendFinancialRecordsTo(store, [{ ...charge, sourceRecordId: 'y', subscriptionId: 'other', supersedes: journalRecordsFromRows(store.rows)[2].id }])).rejects.toThrow(/in force/);
    await expect(appendFinancialRecordsTo(store, [{ ...charge, sourceRecordId: 'future', date: '2999-01-01' }])).rejects.toThrow(/future/);
  });

  it('counts each charge once whatever stored data holds: cycles, branches and unknown targets', () => {
    const charge = { ...base, kind: 'charge', subscriptionId: 'fixed-active', evidence: 'receipt' };
    const a = validateRecord({ ...charge, sourceRecordId: 'a' });
    const b = validateRecord({ ...charge, sourceRecordId: 'b', amount: 21, supersedes: a.id });
    const d = validateRecord({ ...charge, sourceRecordId: 'd', amount: 22, supersedes: a.id });
    const c = validateRecord({ ...charge, sourceRecordId: 'c', amount: 23, supersedes: b.id });
    // B replaces A; D names A, already replaced, so D is not counted; C replaces B.
    expect(effectiveRecords([a, b, d, c]).map(row => row.sourceRecordId)).toEqual(['c']);
    const x = validateRecord({ ...charge, sourceRecordId: 'x', supersedes: opaque('y') });
    const y = validateRecord({ ...charge, sourceRecordId: 'y', supersedes: x.id });
    // A cycle written in one batch: neither names a charge in force at its turn, both stay out; nothing else is removed.
    expect(effectiveRecords([a, x, y]).map(row => row.sourceRecordId)).toEqual(['a']);
  });

  it('refuses card numbers in any punctuation', () => {
    for (const value of ['4111.1111.1111.1111', '4111/1111/1111/1111', '4111_1111_1111_1111', 'Visa 1234 + 5678', '\uff14\uff11\uff11\uff11.\uff11\uff11\uff11\uff11.\uff11\uff11\uff11\uff11.\uff11\uff11\uff11\uff11'])
      expect(() => validateSubscriptionPatch({ id: 'x', paymentMethod: value })).toThrow(SubscriptionInputError);
  });

  it('rejects arrays posing as enum values', () => {
    for (const patch of [{ kind: ['subscription'] }, { category: ['ai'] }, { status: ['active'] }, { period: ['month'] }])
      expect(() => validateSubscriptionPatch({ id: 'x', ...patch })).toThrow(SubscriptionInputError);
  });

  it('never links charges to a position-derived id', () => {
    const rows = overview([charge('subscription-0', '2026-11-10', 20)], [{ provider: 'Fixture', plan: 'Pro', status: 'active', amount: 20, currency: 'USD', period: 'month', renews_at: '2026-11-10' }]);
    expect(rows.subscriptions[0].id).toBe('subscription-0');
    expect(rows.subscriptions[0].renewal?.state).toBe('not_confirmed');
  });

  it('keeps an unknown-period past date unconfirmed without a charge and ignores future-dated charges', () => {
    const plan = { id: 'u', kind: 'subscription' as const, status: 'active', amount: 20, currency: 'USD', period: 'unknown' as const, renewsAt: '2026-11-10' };
    expect(deriveRenewal(plan, [], TODAY)).toMatchObject({ state: 'not_confirmed', unconfirmedSince: '2026-11-10' });
    expect(deriveRenewal({ ...plan, period: 'month', renewsAt: '2026-12-01' }, [charge('u', '2026-12-03', 20)], TODAY).state).toBe('not_confirmed');
  });

  it('flags a change above 2% at three-decimal currency precision', () => {
    const rows = byId(overview([charge('kwd', '2026-11-10', 1.534, { currency: 'KWD' })], [{ id: 'kwd', provider: 'Fixture', plan: 'Lite', status: 'active', amount: 1.5, currency: 'KWD', period: 'month', renews_at: '2026-12-10' }]));
    expect(rows.kwd.conditions?.[0]).toMatchObject({ kind: 'price_change', changePercent: 2.3 });
  });

  it('does not apply billing edits saved under a position-derived id', () => {
    const result = buildProductOverview(config, { subscriptions: [{ provider: 'Fixture', plan: 'Pro', status: 'active' }] }, '2026-12', { 'subscription-0': { paymentMethod: 'Visa 1234', status: 'past_due', updatedAt: '2026-12-01T00:00:00Z' } }, { routing: false }, { today: TODAY });
    expect(result.subscriptions[0]).toMatchObject({ stableId: false, paymentMethod: null, status: 'active' });
  });

  it('keeps a confirmed renewal when a correction is dated after today', () => {
    const original = charge('fixed-active', '2026-11-10', 20);
    const later = charge('fixed-active', '2026-12-03', 20, { supersedes: original.id });
    const rows = byId(overview([original, later]));
    expect(rows['fixed-active'].renewal).toMatchObject({ state: 'scheduled', nextRenewsAt: '2026-12-10' });
    expect(rows['fixed-active'].lastCharge?.at).toBe('2026-11-10');
  });

  it('gives charges their own id space, so a charge from the same source row as a payment does not conflict', async () => {
    const payment = validateRecord({ ...base, sourceRecordId: 'row-1', kind: 'payment' });
    const linked = validateRecord({ ...base, sourceRecordId: 'row-1', kind: 'charge', subscriptionId: 'fixed-active', evidence: 'statement' });
    expect(linked.id).not.toBe(payment.id);
    const view = await accountingOverview({}, '2026-11', { records: [payment, linked], observedAt: null });
    expect([view.paymentsUsd, view.chargesUsd]).toEqual([20, 20]);
    expect(view.diagnostics.join(' ')).not.toMatch(/Conflicting/);
  });

  it('does not carry past_due over to another row through a position-derived id', () => {
    const result = buildProductOverview(config, { subscriptions: [{ provider: 'Fixture', plan: 'Pro', status: 'unknown', amount: 30, currency: 'USD', period: 'month' }] }, '2026-12', { 'subscription-0': { status: 'past_due', updatedAt: '2026-12-01T00:00:00Z' } }, { routing: false }, { today: TODAY });
    expect(result.subscriptions[0].status).toBe('unknown');
    expect(result.summary.knownMonthlyCosts).toEqual([]);
  });

  it('keeps three-decimal precision in month-to-date charges', () => {
    const rows = byId(overview([charge('metered', '2026-12-01', 1.534, { currency: 'KWD' })]));
    expect(rows.metered.monthToDate).toEqual([{ currency: 'KWD', amount: 1.534 }]);
  });

  it('does not report a conflict when a concurrent import stored the same payment and the correction was saved', async () => {
    const { appendFinancialRecordsTo, journalRecordsFromRows } = await import('../src/lib/accounting');
    const store = memoryStore();
    const chargeRow = { ...base, kind: 'charge', subscriptionId: 'fixed-active', evidence: 'receipt' };
    await appendFinancialRecordsTo(store, [{ ...chargeRow, sourceRecordId: 'a' }]);
    const target = journalRecordsFromRows(store.rows)[0].id;
    const payment = { ...base, sourceRecordId: 'p', kind: 'payment' };
    // Simulate the race: the payment lands from another request between this request's read and its insert.
    const racing = { ...store, add: async (rows: typeof store.rows) => { const other = validateRecord(payment); store.rows.push({ recordId: other.id, record: other, observedAt: new Date() }); const fresh = rows.filter(row => !store.rows.some(stored => stored.recordId === row.recordId)); store.rows.push(...fresh); return fresh.length; } };
    await expect(appendFinancialRecordsTo(racing, [payment, { ...chargeRow, sourceRecordId: 'b', amount: 21, supersedes: target }])).resolves.toMatchObject({ inserted: 1 });
  });

  it('treats exactly 2% as no price change', () => {
    const rows = byId(overview([charge('cheap', '2026-11-10', 1.02)], [{ id: 'cheap', provider: 'Fixture', plan: 'Lite', status: 'active', amount: 1, currency: 'USD', period: 'month', renews_at: '2026-12-10' }]));
    expect(rows.cheap.conditions).toEqual([]);
  });

  it('accepts only https cancel pages from the inventory', () => {
    const rows = byId(overview([], [{ id: 'h', provider: 'Fixture', plan: 'Pro', status: 'active', cancel_url: 'http://fixture.example.com/cancel' }]));
    expect(rows.h.cancelUrl).toBeNull();
  });
});

describe('round 4 regressions', () => {
  const chargeRow = { sourceId: 'fixture-receipts', accountId: 'fixture-account', provider: 'Fixture AI', kind: 'charge', subscriptionId: 'fixed-active', currency: 'USD', evidence: 'receipt' };
  it('applies a correction dated after today in accounting only from its date', async () => {
    const original = validateRecord({ ...chargeRow, sourceRecordId: 'o', amount: 20, date: '2026-11-10' });
    const later = validateRecord({ ...chargeRow, sourceRecordId: 'l', amount: 22, date: '2026-12-03', supersedes: original.id });
    const journal = { records: [original, later], observedAt: null };
    expect((await accountingOverview({}, '2026-11', journal, { today: '2026-12-02' })).chargesUsd).toBe(20);
    expect((await accountingOverview({}, '2026-12', journal, { today: '2026-12-02' })).chargesUsd).toBeNull();
    expect((await accountingOverview({}, '2026-12', journal, { today: '2026-12-03' })).chargesUsd).toBe(22);
  });

  it('reports a conflict when a concurrent correction with the same source row but another amount won', async () => {
    const { appendFinancialRecordsTo, AccountingConflictError } = await import('../src/lib/accounting');
    const rows: { recordId: string; record: unknown; observedAt: Date }[] = [];
    const first = validateRecord({ ...chargeRow, sourceRecordId: 'a', amount: 20, date: '2026-11-10' });
    rows.push({ recordId: first.id, record: first, observedAt: new Date() });
    const fix = (amount: number) => ({ ...chargeRow, sourceRecordId: 'fix', amount, date: '2026-11-10', supersedes: first.id });
    const winner = validateRecord(fix(21));
    // The other request stores its $21 correction between this request's read and insert.
    const store = { read: async () => ({ rows }), add: async () => { rows.push({ recordId: winner.id, record: winner, observedAt: new Date() }); return 0; } };
    await expect(appendFinancialRecordsTo(store, [fix(22)])).rejects.toBeInstanceOf(AccountingConflictError);
  });

  it('keeps a cancelled metered row listed so it can be edited back', async () => {
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { ProductOverviewPanel } = await import('../src/components/ProductOverviewPanel');
    const data = overview([], [{ id: 'old-api', provider: 'Fixture Old API', plan: 'Usage', status: 'cancelled', kind: 'payg' }]);
    const html = renderToStaticMarkup(createElement(ProductOverviewPanel, { data, accounts: [], view: 'subscriptions', onView: () => {} }));
    expect(html).toContain('Fixture Old API');
    expect(html).toContain('cancelled');
  });
});

describe('round 5 regressions', () => {
  const chargeRow = { sourceId: 'fixture-receipts', accountId: 'fixture-account', provider: 'Fixture AI', kind: 'charge', subscriptionId: 'fixed-active', currency: 'USD', evidence: 'receipt' };
  it('refuses a charge dated after the tenant-local today, so no stored correction waits for its date', async () => {
    const { appendFinancialRecordsTo } = await import('../src/lib/accounting');
    const rows: { recordId: string; record: unknown; observedAt: Date }[] = [];
    const store = { read: async () => ({ rows }), add: async (added: typeof rows) => { rows.push(...added); return added.length; } };
    await appendFinancialRecordsTo(store, [{ ...chargeRow, sourceRecordId: 'a', amount: 20, date: '2026-11-10' }], { today: '2026-12-02' });
    await expect(appendFinancialRecordsTo(store, [{ ...chargeRow, sourceRecordId: 'b', amount: 22, date: '2026-12-03', supersedes: (rows[0].record as { id: string }).id }], { today: '2026-12-02' })).rejects.toThrow(/future/);
    await expect(appendFinancialRecordsTo(store, [{ ...chargeRow, sourceRecordId: 'c', amount: 22, date: '2026-12-02' }], { today: '2026-12-02' })).resolves.toMatchObject({ inserted: 1 });
  });

  it('keeps payg and prepaid provider rows out of the billing fixed total', async () => {
    const { normalizeMaestroSnapshot } = await import('../src/lib/billing');
    const billing = normalizeMaestroSnapshot({ providers: [
      { provider: 'Fixture Fixed', billing: 'subscription', cost_usd_month: 20 },
      { provider: 'Fixture Metered', billing: 'subscription', kind: 'payg', cost_usd_month: 20 },
      { provider: 'Fixture Credit', billing: 'subscription', kind: 'prepaid', cost_usd_month: 50 },
    ] });
    expect(billing.summary.monthlyFixedUsd).toBe(20);
  });
});

describe('provider-level notes', () => {
  it('never turn a metered note into a row, so legacy position ids and saved edits stay put', () => {
    const legacy = [{ provider: 'Fixture A', billing: 'subscription', status: 'active', cost_usd_month: 20 }, { provider: 'Fixture B', billing: 'subscription', status: 'active', cost_usd_month: 30 }];
    const edit = { 'provider-0': { amount: 25, updatedAt: '2026-12-01T00:00:00Z' } };
    for (const status of ['active', 'unknown']) {
      const result = buildProductOverview(config, { providers: [{ provider: 'Fixture Metered', billing: 'payg', kind: 'payg', status }, ...legacy] }, '2026-12', edit, { routing: false }, { today: TODAY });
      expect(result.summary.knownMonthlyCosts).toEqual([{ currency: 'USD', amount: 55 }]);
      expect(result.subscriptions.map(value => value.provider)).toEqual(['Fixture A', 'Fixture B']);
    }
  });
});
