import { and, asc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { quotaObservations } from '@/db/schema';
import type { AccountConfig } from './config';
import { withTenant, type Db } from './db';
import type { ProductSubscription } from './overview';
import { addPeriods } from './renewals';
import { claudeLimitByKind, limitPercent, windowUtilization, type ClaudeUsagePayload, type CodexRateWindow } from './usage';

/**
 * Quota use over a billing period for a renewal card, read from the stored quota history (`quota_observations`).
 * The figure is the weekly window's utilisation (Claude `seven_day`, Codex's 7-day rate window): its peak over the period
 * and its latest value. Providers without a weekly window, or accounts without observations, give no figure; the card
 * then says the quota use is unknown.
 */
export type QuotaUse = { since: string; observations: number; peakPercent: number | null; latestPercent: number | null; latestAt: string | null };
/** One stored observation, reduced to the windows the weekly figure is read from. */
export type QuotaObservation = { provider: string; accountKey: string; observedAt: string; windows: unknown };
/** A stored observation belongs to the subscription when its provider and key name one of the subscription's accounts. */
export type QuotaKey = { provider: string | null; key: string };

const WEEK_SECONDS = 7 * 86_400;
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** The first day of the billing period that ends at `period` (the charge date), or null when the plan's period is unknown. */
export function periodStart(subscription: Pick<ProductSubscription, 'period' | 'lastCharge'>, period: string): string | null {
  if (subscription.period === 'month' || subscription.period === 'year') return addPeriods(period, subscription.period, -1);
  const last = subscription.lastCharge?.at;
  return last && last < period ? last : null;
}

/**
 * The stored keys of the subscription's accounts: the configured account key and its email (the collector stores an
 * observation under the email when it has one), each bound to the account's provider so one login at two providers is
 * never mixed. A key with no configured account (another tenant's own snapshot rows) matches any provider.
 */
export function quotaKeys(subscription: Pick<ProductSubscription, 'accountKeys'>, accounts: Pick<AccountConfig, 'key' | 'provider' | 'email'>[]): QuotaKey[] {
  return subscription.accountKeys.flatMap((accountKey): QuotaKey[] => {
    const account = accounts.find(value => value.key === accountKey);
    if (!account) return [{ provider: null, key: accountKey }];
    const email = account.email?.trim();
    return [{ provider: account.provider, key: account.key }, ...(email ? [{ provider: account.provider, key: email }] : [])];
  });
}

/** The weekly window's utilisation in one observation, in percent, or null when it has none. */
export function weeklyPercent(provider: string, windows: unknown): number | null {
  const data = record(windows);
  if (!data) return null;
  if (provider === 'claude') {
    const payload = data as ClaudeUsagePayload;
    return windowUtilization(payload.seven_day) ?? limitPercent(claudeLimitByKind(payload, 'weekly_all'));
  }
  if (provider === 'codex') {
    const limit = record(data.rate_limit);
    const weekly = [limit?.primary_window, limit?.secondary_window].map(record).find(window => window?.limit_window_seconds === WEEK_SECONDS) as CodexRateWindow | undefined;
    return typeof weekly?.used_percent === 'number' && Number.isFinite(weekly.used_percent) ? weekly.used_percent : null;
  }
  return null;
}

/** Peak and latest weekly utilisation over the observations of `keys` from day `since` (inclusive) to day `until` (exclusive, UTC days). */
export function quotaUse(observations: QuotaObservation[], keys: QuotaKey[], since: string, until: string): QuotaUse {
  const mine = observations.filter(row => row.observedAt >= since && row.observedAt < until && keys.some(key => key.key === row.accountKey && (key.provider === null || key.provider === row.provider)))
    .map(row => ({ at: row.observedAt, value: weeklyPercent(row.provider, row.windows) })).filter((row): row is { at: string; value: number } => row.value !== null)
    .sort((a, b) => a.at.localeCompare(b.at));
  const latest = mine.at(-1) ?? null;
  return { since, observations: mine.length, peakPercent: mine.length ? Math.max(...mine.map(row => row.value)) : null, latestPercent: latest?.value ?? null, latestAt: latest?.at ?? null };
}

/**
 * Reads the stored quota history of `keys` over the billing period that ends at `period` and summarises it. Null when
 * the period's start is unknown or the subscription names no account, so the card says the quota use is unknown.
 */
export async function readQuotaUse(db: Db, tenantId: string, subscription: Pick<ProductSubscription, 'period' | 'lastCharge' | 'accountKeys'>, period: string, accounts: Pick<AccountConfig, 'key' | 'provider' | 'email'>[]): Promise<QuotaUse | null> {
  const since = periodStart(subscription, period);
  const keys = quotaKeys(subscription, accounts);
  if (!since || !keys.length) return null;
  const from = new Date(`${since}T00:00:00Z`); const until = new Date(`${period}T00:00:00Z`);
  // Only the windows the weekly figure is read from, never the whole provider payload.
  const windows = sql<unknown>`jsonb_build_object('seven_day', ${quotaObservations.windows}->'seven_day', 'limits', ${quotaObservations.windows}->'limits', 'rate_limit', ${quotaObservations.windows}->'rate_limit')`;
  const rows = await withTenant(db, tenantId, tx => tx.select({ provider: quotaObservations.provider, accountKey: quotaObservations.accountKey, observedAt: quotaObservations.observedAt, windows })
    .from(quotaObservations)
    .where(and(eq(quotaObservations.tenantId, tenantId), eq(quotaObservations.ok, true), inArray(quotaObservations.accountKey, [...new Set(keys.map(key => key.key))]), gte(quotaObservations.observedAt, from), lt(quotaObservations.observedAt, until)))
    .orderBy(asc(quotaObservations.observedAt)));
  const parsed = rows.map(row => ({ provider: row.provider, accountKey: row.accountKey, observedAt: new Date(row.observedAt).toISOString(), windows: typeof row.windows === 'string' ? safeJson(row.windows) : row.windows }));
  return quotaUse(parsed, keys, since, period);
}
const safeJson = (value: string): unknown => { try { return JSON.parse(value); } catch { return null; } };
