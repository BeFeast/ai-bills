import { createHash } from 'node:crypto';
import type { UsageWindowGroup } from './usage-projection';

const WINDOWS = ['today', 'month', 'last_24h'] as const;
const DIMENSIONS = { client: 'clientKeyId', model: 'model', account: 'accountId' } as const;
const UNRESOLVED = ['unreconciled_native', 'unreconciled_legacy'] as const;
const COUNTERS = {
  failed: 'failed',
  rate_limited: 'rate_limited',
  token_usage_unknown: 'token_usage_unknown',
  in_uncached: 'input_uncached',
  cache_read: 'cache_read',
  cache_write: 'cache_write',
  out_total: 'output_total',
  untimed_requests: 'untimed_requests',
} as const;

export type ShadowWindow = typeof WINDOWS[number];
type Dimension = keyof typeof DIMENSIONS;
type Metrics = ReturnType<typeof postgresMetrics>;
type LegacyPeriod = { summary: Metrics } & { [D in Dimension as `by_${D}`]: Record<string, Metrics> };
export type LegacyRollup = { generated: string } & Record<ShadowWindow, LegacyPeriod>;

export type ParityMismatch = {
  window: ShadowWindow;
  scope: 'summary' | Dimension;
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

const unknownIdentity = digestLabel('?');
const sum = (rows: UsageWindowGroup[], field: keyof Omit<UsageWindowGroup, 'dimensions'>) =>
  rows.reduce((total, row) => total + BigInt(row[field] ?? 0), 0n);
const sumNullable = (rows: UsageWindowGroup[], field: 'priced_api_micros' | 'estimated_api_micros' | 'api_equivalent_micros') =>
  rows.some(row => row[field] !== null) ? String(sum(rows, field)) : null;

function usageCounters(rows: UsageWindowGroup[]) {
  return Object.fromEntries(Object.entries(COUNTERS).map(([key, field]) => [key, String(sum(rows, field))]));
}

function postgresMetrics(rows: UsageWindowGroup[]) {
  const confirmed = rows.filter(row => row.dimensions.status === null);
  const metrics: Record<string, string | null> = {
    confirmed_requests: String(sum(confirmed, 'requests')),
    ...usageCounters(confirmed),
    untimed_requests: String(sum(rows, 'untimed_requests')),
    priced_api_micros: sumNullable(confirmed, 'priced_api_micros'),
    estimated_api_micros: sumNullable(confirmed, 'estimated_api_micros'),
    api_equivalent_micros: rows.length !== confirmed.length || confirmed.some(row => row.api_equivalent_micros === null)
      ? null : String(sum(confirmed, 'api_equivalent_micros')),
  };
  for (const status of UNRESOLVED) {
    const unresolved = rows.filter(row => row.dimensions.status === status);
    const tokens = sum(unresolved, 'input_uncached') + sum(unresolved, 'cache_read')
      + sum(unresolved, 'cache_write') + sum(unresolved, 'output_total');
    const counters = { requests: String(sum(unresolved, 'requests')), tokens: String(tokens), ...usageCounters(unresolved) };
    for (const [key, value] of Object.entries(counters)) metrics[`${status}_${key}`] = value;
  }
  return metrics;
}

function postgresSlices(rows: UsageWindowGroup[], scope: Dimension) {
  const groups = new Map<string, UsageWindowGroup[]>();
  for (const row of rows) {
    const value = row.dimensions[DIMENSIONS[scope]];
    const key = scope === 'model' ? value || '?' : value === unknownIdentity ? '' : value ?? '';
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function compareWindow(window: ShadowWindow, legacy: LegacyPeriod, rows: UsageWindowGroup[]) {
  const mismatches: ParityMismatch[] = [];

  function compare(scope: ParityMismatch['scope'], key: string, left?: Metrics, right?: Metrics) {
    if (!left || !right) {
      // An absent slice differs even when every metric in the other slice is zero or null.
      mismatches.push({ window, scope, key, field: 'slice_present', legacy: left ? 'yes' : null, postgres: right ? 'yes' : null });
    }
    for (const field of new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})])) {
      const legacy = left?.[field] ?? null;
      const postgres = right?.[field] ?? null;
      if (legacy !== postgres) mismatches.push({ window, scope, key, field, legacy, postgres });
    }
  }

  compare('summary', '*', legacy.summary, postgresMetrics(rows));
  for (const scope of Object.keys(DIMENSIONS) as Dimension[]) {
    const slices = legacy[`by_${scope}`];
    const postgres = postgresSlices(rows, scope);
    for (const key of [...new Set([...Object.keys(slices), ...postgres.keys()])].sort()) {
      const group = postgres.get(key);
      const left = Object.hasOwn(slices, key) ? slices[key] : undefined;
      const label = scope === 'model' || /^[a-f0-9]{64}$/.test(key) ? key : digestLabel(key);
      compare(scope, label, left, group && postgresMetrics(group));
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

export function compareUsageShadow(legacy: LegacyRollup, postgres: Record<ShadowWindow, UsageWindowGroup[]>): ParityReport {
  const windows = Object.fromEntries(WINDOWS.map(window =>
    [window, compareWindow(window, legacy[window], postgres[window])])) as ParityReport['windows'];
  return { ok: Object.values(windows).every(window => window.ok), generatedAt: legacy.generated, windows };
}

export function parityReportJson(report: ParityReport): string {
  return JSON.stringify(report);
}
