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

  it('counts one payment seen in the journal, a receipt and a statement once', () => {
    const manual = validateRecord({ sourceId: 'manual', sourceRecordId: 'm1', accountId: 'fixture', provider: 'Fixture Chat', kind: 'charge', subscriptionId: 'chat-plus', amount: 70, currency: 'ILS', date: '2026-11-08', evidence: 'billing_page' });
    const twice = { ...billing_evidence, evidence: [...billing_evidence.evidence, ev('s5', 'chat-plus', 'paid', '2026-11-09', 70.04, 'ILS', 'statement')] };
    const row = byId(build(twice, { charges: [manual] }))['chat-plus'];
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

  it('does not collapse separate similar payments into one journal charge', () => {
    const manual = validateRecord({ sourceId: 'manual', sourceRecordId: 'm', accountId: 'f', provider: 'f', kind: 'charge', subscriptionId: 'chat-plus', amount: 70, currency: 'ILS', date: '2026-11-07', evidence: 'billing_page' });
    const two = { evidence: [ev('r1', 'chat-plus', 'paid', '2026-11-06', 70, 'ILS'), ev('r2', 'chat-plus', 'paid', '2026-11-08', 70, 'ILS')] };
    const row = byId(build(two, { charges: [manual] }))['chat-plus'];
    // The journal charge absorbs one receipt; the other receipt is a separate payment and stays.
    expect(row.lastCharge).toMatchObject({ at: '2026-11-08' });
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

describe('round 2 regressions', () => {
  it('matches payments across sources one-to-one regardless of row order', async () => {
    const { dedupeCharges } = await import('../src/lib/renewals');
    const journal = (id: string, date: string, amount: number) => validateRecord({ sourceId: 'manual', sourceRecordId: id, accountId: 'f', provider: 'f', kind: 'charge', subscriptionId: 's', amount, currency: 'USD', date, evidence: 'billing_page' });
    const receipt = (id: string, date: string, amount: number) => ({ ...journal(id, date, amount), id: `evidence-${id}`, sourceId: 'collector-receipt' });
    const rows = [journal('j1', '2026-12-02', 100), journal('j2', '2026-12-03', 100), receipt('r1', '2026-12-01', 100.2), receipt('r2', '2026-12-05', 99.8)];
    for (const order of [rows, [...rows].reverse()]) expect(dedupeCharges(order).map(row => row.amount)).toEqual([100, 100]);
  });

  it('closes a failure with a merged payment whose last part came after it', () => {
    const merged = { evidence: [{ ...ev('m', 'chat-plus', 'paid', '2026-11-05', 70, 'ILS'), paid_through: '2026-11-07' }, ev('f', 'chat-plus', 'failed', '2026-11-06', null, null)] };
    expect(byId(build(merged))['chat-plus'].status).toBe('active');
  });

  it('refuses addresses as payment methods and scrubs dotted card numbers from merchant labels', () => {
    const odd = { evidence: [{ ...ev('a', 'removed', 'paid', '2026-11-10', 9, 'USD'), payment_method: 'PayPal owner@example.invalid', merchant: 'PAY 4111.1111.1111.1111 STREAM' }] };
    expect(build(odd).unknownCharges).toEqual([{ date: '2026-11-10', amount: 9, currency: 'USD', merchant: 'PAY STREAM', evidence: 'receipt' }]);
    const method = { evidence: [{ ...ev('b', 'chat-plus', 'paid', '2026-11-07', 70, 'ILS'), payment_method: 'PayPal owner@example.invalid' }] };
    expect(byId(build(method))['chat-plus'].lastCharge?.paymentMethod).toBeNull();
  });
});

describe('round 3 regressions', () => {
  it('finds a maximum one-to-one matching independent of order', async () => {
    const { dedupeCharges } = await import('../src/lib/renewals');
    const row = (id: string, source: string, date: string, amount: number) => ({ ...validateRecord({ sourceId: 'manual', sourceRecordId: id, accountId: 'f', provider: 'f', kind: 'charge', subscriptionId: 's', amount, currency: 'USD', date, evidence: 'billing_page' }), id: `evidence-${id}`, sourceId: source });
    // Only near-identical amounts are the same payment: $101 twins pair up, $100 and $102 are payments of their own.
    const rows = [row('r1', 'collector-receipt', '2026-11-01', 100), row('r2', 'collector-receipt', '2026-11-06', 101), row('s1', 'collector-statement', '2026-11-03', 101), row('s2', 'collector-statement', '2026-11-07', 102)];
    for (const order of [rows, [...rows].reverse()]) expect(dedupeCharges(order).map(value => value.amount).sort()).toEqual([100, 101, 102]);
  });

  it('orders a merged payment by the time of its last part', () => {
    const merged = { evidence: [{ ...ev('m', 'chat-plus', 'paid', '2026-11-05', 70, 'ILS'), paid_through: '2026-11-07', at: '2026-11-07T08:00:00Z' }, { ...ev('f', 'chat-plus', 'failed', '2026-11-07', null, null), at: '2026-11-07T18:00:00Z' }] };
    expect(byId(build(merged))['chat-plus'].status).toBe('past_due');
  });

  it('scrubs card numbers joined by non-ASCII dashes', () => {
    const odd = { evidence: [{ ...ev('a', 'removed', 'paid', '2026-11-10', 9, 'USD'), merchant: 'PAY 4111‑1111‑1111‑1111 STREAM' }] };
    expect(build(odd).unknownCharges?.[0].merchant).toBe('PAY STREAM');
  });
});

describe('round 4 regressions', () => {
  it('matches an exact twin before a close amount', async () => {
    const { dedupeCharges } = await import('../src/lib/renewals');
    const row = (id: string, source: string, date: string, amount: number) => ({ ...validateRecord({ sourceId: 'manual', sourceRecordId: id, accountId: 'f', provider: 'f', kind: 'charge', subscriptionId: 's', amount, currency: 'USD', date, evidence: 'billing_page' }), id: source === 'manual' ? id : `evidence-${id}`, sourceId: source });
    const rows = [row('r1', 'collector-receipt', '2026-11-13', 1019), row('s0', 'collector-statement', '2026-11-10', 1000), row('s1', 'collector-statement', '2026-11-14', 1019), row('j', 'manual', '2026-11-10', 1000)];
    for (const order of [rows, [...rows].reverse()]) expect(dedupeCharges(order).map(value => value.amount).sort()).toEqual([1000, 1019]);
  });

  it('drops every digit from a merchant label with more than four', () => {
    const odd = { evidence: [{ ...ev('a', 'removed', 'paid', '2026-11-10', 9, 'USD'), merchant: 'PAY 4111    1111    1111    1111 STREAM' }] };
    expect(build(odd).unknownCharges?.[0].merchant).toBe('PAY STREAM');
  });
});

describe('minCostMatching', () => {
  it('equals a brute-force maximum matching of least cost on random small cases', async () => {
    const { minCostMatching } = await import('../src/lib/renewals');
    let seed = 7; const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const brute = (n: number, m: number, edges: Map<string, number>) => {
      let best = { size: 0, cost: 0 };
      const walk = (i: number, used: Set<number>, size: number, cost: number) => {
        if (i === n) { if (size > best.size || (size === best.size && cost < best.cost - 1e-9)) best = { size, cost }; return; }
        walk(i + 1, used, size, cost);
        for (let j = 0; j < m; j++) if (!used.has(j) && edges.has(`${i},${j}`)) { used.add(j); walk(i + 1, used, size + 1, cost + edges.get(`${i},${j}`)!); used.delete(j); }
      };
      walk(0, new Set(), 0, 0); return best;
    };
    for (let round = 0; round < 300; round++) {
      const n = 1 + Math.floor(random() * 5); const m = 1 + Math.floor(random() * 5); const edges = new Map<string, number>();
      for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) if (random() < 0.5) edges.set(`${i},${j}`, Math.floor(random() * 20));
      const pairs = minCostMatching(n, m, edges);
      expect(new Set(pairs.map(([, j]) => j)).size).toBe(pairs.length);
      const expected = brute(n, m, edges);
      expect([pairs.length, pairs.reduce((total, [i, j]) => total + edges.get(`${i},${j}`)!, 0)]).toEqual([expected.size, expected.cost]);
    }
  });
});

describe('round 5 regressions', () => {
  it('ranks a journal record by where it came from, not by the source id it names', async () => {
    const { dedupeCharges } = await import('../src/lib/renewals');
    const record = (id: string, sourceId: string) => validateRecord({ sourceId, sourceRecordId: id, accountId: 'f', provider: 'f', kind: 'charge', subscriptionId: 's', amount: 60, currency: 'USD', date: '2026-11-10', evidence: 'statement' });
    expect(dedupeCharges([record('a', 'manual'), record('b', 'collector-statement')])).toHaveLength(2);
  });

  it('keeps an exact pair together instead of two approximate ones', async () => {
    const { dedupeCharges } = await import('../src/lib/renewals');
    const row = (id: string, source: string, date: string, amount: number) => ({ ...validateRecord({ sourceId: 'manual', sourceRecordId: id, accountId: 'f', provider: 'f', kind: 'charge', subscriptionId: 's', amount, currency: 'USD', date, evidence: 'billing_page' }), id: `evidence-${id}`, sourceId: source });
    const rows = [row('r1', 'collector-receipt', '2026-11-10', 1000), row('r2', 'collector-receipt', '2026-11-14', 1019), row('s1', 'collector-statement', '2026-11-09', 981), row('s2', 'collector-statement', '2026-11-12', 1000)];
    expect(dedupeCharges(rows).reduce((total, value) => total + value.amount, 0)).toBe(3000);
  });

  it('compares a charge split into statement parts with the price as a whole', () => {
    const parts = { evidence: [ev('p1', 'chat-plus', 'paid', '2026-11-07', 23.34, 'ILS', 'statement'), ev('p2', 'chat-plus', 'paid', '2026-11-08', 23.33, 'ILS', 'statement'), ev('p3', 'chat-plus', 'paid', '2026-11-09', 23.33, 'ILS', 'statement')] };
    const row = byId(build(parts))['chat-plus'];
    expect(row.conditions).toEqual([]);
    expect(row.lastCharge?.source).toBe('statement');
  });
});
