import { createHash } from 'node:crypto';
import type { UsageDimensions } from '@/db/schema';
import type { UsageWindowGroup } from './usage-projection';

export type ShadowWindow = 'today' | 'month' | 'last_24h';

type LegacySlice = {
  name?: string;
  provider?: string;
  requests?: number | null;
  failed?: number;
  rate_limited?: number;
  token_usage_unknown?: number;
  tokens?: number;
  priced_api_equivalent_usd?: number | null;
  estimated_api_equivalent_usd?: number | null;
  api_equivalent_usd?: number | null;
};

export type LegacyPeriod = {
  counts?: { in_uncached?: number; cache_read?: number; cache_write?: number; out_total?: number };
  rate_limited?: number;
  token_usage_unknown?: number;
  priced_api_equivalent_usd?: number | null;
  estimated_api_equivalent_usd?: number | null;
  api_equivalent_usd?: number | null;
  reconciliation?: {
    confirmed_requests?: number;
    unreconciled_native_observations?: number;
    unreconciled_native_token_observations?: number;
  };
  by_client?: LegacySlice[];
  by_model?: LegacySlice[];
  by_account?: LegacySlice[];
};

export type LegacyRollup = {
  generated: string;
  today: LegacyPeriod;
  month: LegacyPeriod;
  last_24h: LegacyPeriod;
};

export type ParityMismatch = {
  window: ShadowWindow;
  scope: 'summary' | 'client' | 'model' | 'account';
  key: string;
  field: string;
  legacy: string | null;
  postgres: string | null;
};

export type ParityReport = {
  ok: boolean;
  generatedAt: string;
  windows: Record<ShadowWindow, { ok: boolean; mismatches: ParityMismatch[] }>;
};

export function digestLabel(label: string): string {
  return createHash('sha256').update(label).digest('hex');
}

function legacyAccountMatches(legacyName: string, accountId: string | null): boolean {
  if (!accountId) return legacyName === '';
  if (legacyName.startsWith('key:sha256:')) {
    return accountId.startsWith(legacyName.slice('key:sha256:'.length));
  }
  return digestLabel(legacyName) === accountId;
}

const sum = (values: (string | null | undefined)[]) =>
  values.reduce((total, value) => total + Number(value ?? 0), 0);

function microsFromUsd(usd: number | null | undefined): string | null {
  if (usd === null || usd === undefined) return null;
  return String(Math.round(usd * 1e6));
}

function summaryFromLegacy(period: LegacyPeriod) {
  const counts = period.counts ?? {};
  return {
    confirmed_requests: period.reconciliation?.confirmed_requests ?? 0,
    unreconciled_native: period.reconciliation?.unreconciled_native_observations ?? 0,
    unreconciled_native_tokens: period.reconciliation?.unreconciled_native_token_observations ?? 0,
    rate_limited: period.rate_limited ?? 0,
    token_usage_unknown: period.token_usage_unknown ?? 0,
    in_uncached: counts.in_uncached ?? 0,
    cache_read: counts.cache_read ?? 0,
    cache_write: counts.cache_write ?? 0,
    out_total: counts.out_total ?? 0,
    priced_api_micros: microsFromUsd(period.priced_api_equivalent_usd),
    estimated_api_micros: microsFromUsd(period.estimated_api_equivalent_usd),
    api_equivalent_micros: microsFromUsd(period.api_equivalent_usd),
  };
}

function summaryFromPostgres(groups: UsageWindowGroup[]) {
  const confirmed = groups.filter(row => row.dimensions.status === null);
  const unresolved = groups.filter(row => row.dimensions.status != null);
  const tokens = (rows: UsageWindowGroup[]) =>
    sum(rows.flatMap(row => [row.input_uncached, row.cache_read, row.cache_write, row.output_total]));
  return {
    confirmed_requests: sum(confirmed.map(row => row.requests)),
    unreconciled_native: sum(unresolved.map(row => row.requests)),
    unreconciled_native_tokens: tokens(unresolved),
    rate_limited: sum(confirmed.map(row => row.rate_limited)),
    token_usage_unknown: sum(confirmed.map(row => row.token_usage_unknown)),
    in_uncached: sum(confirmed.map(row => row.input_uncached)),
    cache_read: sum(confirmed.map(row => row.cache_read)),
    cache_write: sum(confirmed.map(row => row.cache_write)),
    out_total: sum(confirmed.map(row => row.output_total)),
    priced_api_micros: String(sum(confirmed.map(row => row.priced_api_micros))),
    estimated_api_micros: String(sum(confirmed.map(row => row.estimated_api_micros))),
    api_equivalent_micros: confirmed.some(row => row.api_equivalent_micros === null)
      ? null : String(sum(confirmed.map(row => row.api_equivalent_micros))),
  };
}

function postgresByClient(groups: UsageWindowGroup[]) {
  const out = new Map<string, ReturnType<typeof summaryFromPostgres>>();
  for (const row of groups.filter(item => item.dimensions.status === null)) {
    const key = row.dimensions.clientKeyId ?? '';
    const existing = out.get(key) ?? summaryFromPostgres([]);
    const next = {
      confirmed_requests: existing.confirmed_requests + Number(row.requests),
      unreconciled_native: existing.unreconciled_native,
      unreconciled_native_tokens: existing.unreconciled_native_tokens,
      rate_limited: existing.rate_limited + Number(row.rate_limited),
      token_usage_unknown: existing.token_usage_unknown + Number(row.token_usage_unknown),
      in_uncached: existing.in_uncached + Number(row.input_uncached),
      cache_read: existing.cache_read + Number(row.cache_read),
      cache_write: existing.cache_write + Number(row.cache_write),
      out_total: existing.out_total + Number(row.output_total),
      priced_api_micros: String(Number(existing.priced_api_micros) + Number(row.priced_api_micros ?? 0)),
      estimated_api_micros: String(Number(existing.estimated_api_micros) + Number(row.estimated_api_micros ?? 0)),
      api_equivalent_micros: row.api_equivalent_micros === null ? null
        : String(Number(existing.api_equivalent_micros ?? 0) + Number(row.api_equivalent_micros)),
    };
    out.set(key, next);
  }
  return out;
}

function compareField(
  mismatches: ParityMismatch[],
  window: ShadowWindow,
  scope: ParityMismatch['scope'],
  key: string,
  field: string,
  legacy: string | number | null | undefined,
  postgres: string | number | null | undefined,
) {
  const left = legacy === null || legacy === undefined ? null : String(legacy);
  const right = postgres === null || postgres === undefined ? null : String(postgres);
  if (left !== right) mismatches.push({ window, scope, key, field, legacy: left, postgres: right });
}

function compareSummaries(
  mismatches: ParityMismatch[],
  window: ShadowWindow,
  legacy: LegacyPeriod,
  groups: UsageWindowGroup[],
) {
  const left = summaryFromLegacy(legacy);
  const right = summaryFromPostgres(groups);
  for (const field of Object.keys(left) as (keyof typeof left)[]) {
    compareField(mismatches, window, 'summary', '*', field, left[field], right[field]);
  }
}

function compareDimension(
  mismatches: ParityMismatch[],
  window: ShadowWindow,
  scope: 'client' | 'model' | 'account',
  legacySlices: LegacySlice[] | undefined,
  postgres: Map<string, ReturnType<typeof summaryFromPostgres>>,
  keyFor: (slice: LegacySlice) => string,
  lookup?: (slice: LegacySlice, postgres: Map<string, ReturnType<typeof summaryFromPostgres>>) =>
    ReturnType<typeof summaryFromPostgres> | undefined,
) {
  for (const slice of legacySlices ?? []) {
    const key = keyFor(slice);
    const right = lookup ? lookup(slice, postgres) : postgres.get(key);
    const requests = slice.requests ?? 0;
    const priced = microsFromUsd(slice.priced_api_equivalent_usd ?? slice.api_equivalent_usd);
    compareField(mismatches, window, scope, key, 'confirmed_requests', requests, right?.confirmed_requests);
    compareField(mismatches, window, scope, key, 'priced_api_micros', priced, right?.priced_api_micros ?? null);
  }
}

function compareWindow(
  window: ShadowWindow,
  legacy: LegacyPeriod,
  groups: UsageWindowGroup[],
): { ok: boolean; mismatches: ParityMismatch[] } {
  const mismatches: ParityMismatch[] = [];
  compareSummaries(mismatches, window, legacy, groups);
  const confirmed = groups.filter(row => row.dimensions.status === null);
  const byClient = postgresByClient(groups);
  compareDimension(mismatches, window, 'client', legacy.by_client, byClient,
    slice => digestLabel(String(slice.name ?? '')));
  compareDimension(mismatches, window, 'model', legacy.by_model,
    new Map([...confirmed.reduce((map, row) => {
      const model = row.dimensions.model ?? '';
      const prev = map.get(model) ?? summaryFromPostgres([]);
      map.set(model, {
        ...prev,
        confirmed_requests: prev.confirmed_requests + Number(row.requests),
        priced_api_micros: String(Number(prev.priced_api_micros) + Number(row.priced_api_micros ?? 0)),
      });
      return map;
    }, new Map<string, ReturnType<typeof summaryFromPostgres>>())]),
    slice => String(slice.name ?? ''));
  const byAccount = confirmed.reduce((map, row) => {
    const account = row.dimensions.accountId ?? '';
    const prev = map.get(account) ?? summaryFromPostgres([]);
    map.set(account, {
      ...prev,
      confirmed_requests: prev.confirmed_requests + Number(row.requests),
      priced_api_micros: String(Number(prev.priced_api_micros) + Number(row.priced_api_micros ?? 0)),
    });
    return map;
  }, new Map<string, ReturnType<typeof summaryFromPostgres>>());
  const accountSlices = (legacy.by_account ?? []).filter(slice => slice.name && slice.name !== '?');
  compareDimension(mismatches, window, 'account', accountSlices, byAccount,
    slice => String(slice.name ?? ''),
    (slice, map) => [...map.entries()].find(([accountId]) =>
      legacyAccountMatches(String(slice.name ?? ''), accountId || null))?.[1]);
  return { ok: mismatches.length === 0, mismatches };
}

export function compareUsageShadow(
  legacy: LegacyRollup,
  postgres: { today: UsageWindowGroup[]; month: UsageWindowGroup[]; last_24h: UsageWindowGroup[] },
): ParityReport {
  const windows = {
    today: compareWindow('today', legacy.today, postgres.today),
    month: compareWindow('month', legacy.month, postgres.month),
    last_24h: compareWindow('last_24h', legacy.last_24h, postgres.last_24h),
  };
  return {
    ok: Object.values(windows).every(window => window.ok),
    generatedAt: legacy.generated,
    windows,
  };
}

export function parityReportJson(report: ParityReport): string {
  return JSON.stringify(report);
}

export type { UsageDimensions };