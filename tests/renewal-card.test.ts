import { describe, expect, it } from 'vitest';
import { buildProductOverview } from '../src/lib/overview';
import { cardLines } from '../src/lib/decisions';
import { periodStart, quotaKeys, quotaUse, weeklyPercent, type QuotaObservation } from '../src/lib/renewal-quota';
import type { AppConfig } from '../src/lib/config';

const ACCOUNTS = [{ key: 'claude-a', provider: 'claude' as const, label: 'Claude A', email: 'claude-a@example.com' }, { key: 'codex-a', provider: 'codex' as const, label: 'Codex A', email: 'codex-a@example.com' }];
const config = { server: { timezone: 'UTC' }, subscriptions: [], accounts: ACCOUNTS } as unknown as AppConfig;
const TODAY = '2026-12-02';
const bare = { id: 'bare', provider: 'Fixture Bare', plan: 'Pro', status: 'active', amount: 20, currency: 'USD', period: 'month', renews_at: '2026-12-05' };
const full = { id: 'full', provider: 'Fixture Full', plan: 'Max', status: 'active', amount: 200, currency: 'USD', period: 'month', renews_at: '2026-12-07',
  payment_method: 'Visa 0000', last_charge_at: '2026-11-07', last_charge_amount: 200, last_charge_currency: 'USD', account_keys: ['claude-a'] };
const ledger = { usage_ledger: { generated: '2026-12-02T08:00:00Z', month: { date: '2026-12', period_start: '2026-12-01', tokens_total: 1_500_000,
  by_account: [{ name: 'claude-a@example.com', tokens: 1_500_000, requests: 40, api_equivalent_usd: 312.5 }] } } };
const overview = (body: Record<string, unknown>) => buildProductOverview(config, body, '2026-12', {}, { routing: false }, { today: TODAY });

describe('renewal card text', () => {
  it('says unknown for every figure it does not have, never leaving a line out', () => {
    const data = overview({ subscriptions: [bare] });
    const lines = cardLines(data.subscriptions[0], data, '2026-12-05');
    expect(lines).toEqual([
      'Account: Fixture Bare',
      'Pro · $20.00 per month',
      'Payment card: unknown',
      'Charge on 2026-12-05',
      'Last charge: unknown',
      'Quota use since the period start: unknown',
      'API equivalent, 2026-12 so far: unknown (an estimate, not a payment; not added to the price)',
    ]);
  });
  it('shows the price, the card, the last charge, the quota use and the API equivalent on separate lines', () => {
    const data = overview({ subscriptions: [full], ...ledger });
    const quota = { since: '2026-11-07', observations: 12, peakPercent: 81.6, latestPercent: 40, latestAt: '2026-12-01T21:00:00.000Z' };
    const lines = cardLines(data.subscriptions[0], data, '2026-12-07', quota);
    expect(lines).toEqual([
      'Account: claude-a@example.com',
      'Max · $200.00 per month',
      'Payment card: Visa 0000',
      'Charge on 2026-12-07',
      'Last charge: 2026-11-07 · $200.00',
      'Quota use since 2026-11-07: weekly limit peak 82%, latest 40% (2026-12-01)',
      'API equivalent, 2026-12 so far: $312.50 from 1,500,000 tokens (an estimate, not a payment; not added to the price)',
    ]);
    // The estimate is never added to the price or the payment.
    expect(lines.join('\n')).not.toContain('$512.50');
  });
  it('a last charge without an amount says so; a quota read with no weekly figure is unknown', () => {
    const data = overview({ subscriptions: [{ ...full, last_charge_amount: undefined, last_charge_currency: undefined }] });
    const lines = cardLines(data.subscriptions[0], data, '2026-12-07', { since: '2026-11-07', observations: 0, peakPercent: null, latestPercent: null, latestAt: null });
    expect(lines).toContain('Last charge: 2026-11-07 · amount unknown');
    expect(lines).toContain('Quota use since 2026-11-07: unknown');
  });
  it('never prints more than the last four card digits', () => {
    const data = overview({ subscriptions: [{ ...full, payment_method: 'Visa 0000 0000 0000 0000' }] });
    expect(cardLines(data.subscriptions[0], data, '2026-12-07')).toContain('Payment card: unknown');
  });
});

describe('quota use over the billing period', () => {
  const claude = (at: string, utilization: number | null, extra: Record<string, unknown> = {}): QuotaObservation => ({ provider: 'claude', accountKey: 'claude-a@example.com', observedAt: at, windows: { seven_day: utilization === null ? null : { utilization }, ...extra } });
  const keys = quotaKeys({ accountKeys: ['claude-a'] }, ACCOUNTS);

  it('reads the weekly window of each provider', () => {
    expect(weeklyPercent('claude', { seven_day: { utilization: 55 } })).toBe(55);
    expect(weeklyPercent('claude', { seven_day: null, limits: [{ kind: 'weekly_all', percent: 30, is_active: true }] })).toBe(30);
    const window = (seconds: number, used: number) => ({ used_percent: used, limit_window_seconds: seconds, reset_after_seconds: 0, reset_at: 0 });
    expect(weeklyPercent('codex', { rate_limit: { primary_window: window(18_000, 90), secondary_window: window(604_800, 25) } })).toBe(25);
    expect(weeklyPercent('codex', { rate_limit: { primary_window: window(18_000, 90), secondary_window: null } })).toBeNull();
    expect(weeklyPercent('xai', { seven_day: { utilization: 10 } })).toBeNull();
    expect(weeklyPercent('claude', null)).toBeNull();
  });
  it('binds the stored keys to the account and its provider', () => {
    expect(keys).toEqual([{ provider: 'claude', key: 'claude-a' }, { provider: 'claude', key: 'claude-a@example.com' }]);
    expect(quotaKeys({ accountKeys: ['own-key'] }, ACCOUNTS)).toEqual([{ provider: null, key: 'own-key' }]);
  });
  it('takes the peak and the latest value inside the period only, from this account and provider only', () => {
    const rows = [
      claude('2026-11-06T23:00:00.000Z', 99),  // before the period
      claude('2026-11-10T10:00:00.000Z', 70),
      claude('2026-11-20T10:00:00.000Z', 85),
      claude('2026-12-01T10:00:00.000Z', null), // no weekly figure
      claude('2026-11-30T10:00:00.000Z', 12),
      { ...claude('2026-11-25T10:00:00.000Z', 100), accountKey: 'claude-b@example.com' },
      { ...claude('2026-11-26T10:00:00.000Z', 100), provider: 'codex' },
      claude('2026-12-07T01:00:00.000Z', 95),  // the charge day itself
    ];
    expect(quotaUse(rows, keys, '2026-11-07', '2026-12-07')).toEqual({ since: '2026-11-07', observations: 3, peakPercent: 85, latestPercent: 12, latestAt: '2026-11-30T10:00:00.000Z' });
    expect(quotaUse([], keys, '2026-11-07', '2026-12-07')).toEqual({ since: '2026-11-07', observations: 0, peakPercent: null, latestPercent: null, latestAt: null });
  });
  it('starts the period one billing period before the charge, or at the last charge when the period is unknown', () => {
    expect(periodStart({ period: 'month', lastCharge: null }, '2026-03-31')).toBe('2026-02-28');
    expect(periodStart({ period: 'year', lastCharge: null }, '2026-12-07')).toBe('2025-12-07');
    const last = { at: '2026-11-15', amount: null, currency: null, source: 'declared' as const, paymentMethod: null };
    expect(periodStart({ period: 'unknown', lastCharge: last }, '2026-12-07')).toBe('2026-11-15');
    expect(periodStart({ period: 'unknown', lastCharge: null }, '2026-12-07')).toBeNull();
  });
});
