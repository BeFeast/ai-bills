import { execFileSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { schema } from '../src/db/schema';
import { APP_ROLE, ensureTenant, MIGRATIONS_FOLDER, type Db } from '../src/lib/db';
import { ingestUsageBatch, parseUsageBatch } from '../src/lib/usage-ingest';
import { compareUsageShadow, digestLabel, parityReportJson, type LegacyRollup } from '../src/lib/usage-shadow-parity';
import { readUsageCalendarPeriod, readUsageLast24Hours, refreshUsageProjection,
  type UsageWindowGroup } from '../src/lib/usage-projection';

let pg: PGlite;
let db: Db;
let legacy: LegacyRollup;
let postgres: Record<'today' | 'month' | 'last_24h', UsageWindowGroup[]>;

beforeAll(async () => {
  pg = new PGlite();
  const owner = drizzle(pg, { schema });
  await migrate(owner, { migrationsFolder: MIGRATIONS_FOLDER });
  await pg.exec(`SET ROLE ${APP_ROLE}`);
  db = owner as unknown as Db;

  const fixture = JSON.parse(execFileSync('python3', ['tests/usage_projection_fixture.py', '--shadow'], { encoding: 'utf8' }));
  const tenant = (await ensureTenant(db, 'shadow-parity')).id;
  for (const batch of fixture.batches) {
    const parsed = parseUsageBatch(JSON.stringify(batch));
    expect(parsed).not.toBeNull();
    await ingestUsageBatch(db, tenant, parsed!);
  }
  await refreshUsageProjection(db, tenant, { timezone: 'Asia/Jerusalem', pricing: fixture.pricing });
  const end = '2026-11-01T10:00:00Z';
  postgres = {
    today: await readUsageCalendarPeriod(db, tenant, 'day', '2026-11-01', end),
    month: await readUsageCalendarPeriod(db, tenant, 'month', '2026-11-01', end),
    last_24h: await readUsageLast24Hours(db, tenant, end),
  };
  legacy = fixture.shadow;
}, 60_000);
afterAll(async () => { await pg.close(); });

it('has zero differences in every window for the representative backfill fixture', () => {
  const report = compareUsageShadow(legacy, postgres);
  expect(report.windows.today.mismatches).toEqual([]);
  expect(report.windows.month.mismatches).toEqual([]);
  expect(report.windows.last_24h.mismatches).toEqual([]);
  expect(report.ok).toBe(true);
});

it('detects Postgres-only and legacy-only slices without printing private identities', () => {
  const changed = structuredClone(legacy);
  changed.today.by_account['private-account@example.test'] = changed.today.summary;
  changed.today.by_client['private-client'] = changed.today.summary;
  const rows = structuredClone(postgres);
  const confirmed = rows.today.find(row => row.dimensions.status === null)!;
  confirmed.dimensions.accountId = digestLabel('postgres-account@example.test');
  confirmed.dimensions.clientKeyId = digestLabel('postgres-client');
  confirmed.dimensions.model = 'postgres-only-model';
  const report = compareUsageShadow(changed, rows);
  expect(report.ok).toBe(false);
  expect(report.windows.today.mismatches).toEqual(expect.arrayContaining([
    expect.objectContaining({ scope: 'account', key: digestLabel('private-account@example.test'), field: 'slice_present', legacy: 'yes', postgres: null }),
    expect.objectContaining({ scope: 'client', key: digestLabel('postgres-client'), field: 'slice_present', legacy: null, postgres: 'yes' }),
    expect.objectContaining({ scope: 'model', key: 'postgres-only-model', field: 'slice_present', legacy: null, postgres: 'yes' }),
  ]));
  expect(parityReportJson(report)).not.toMatch(/sk-|private-account|private-client|postgres-account|postgres-client/);
});

it('compares failures and redistributed token splits, costs and untimed counts per slice', () => {
  const rows = structuredClone(postgres);
  const first = rows.today.find(row => row.dimensions.status === null && row.dimensions.accountId === null)!;
  const second = rows.today.find(row => row.dimensions.status === null && row.dimensions.accountId !== null)!;
  for (const field of ['failed', 'input_uncached', 'cache_read', 'output_total', 'untimed_requests'] as const) {
    first[field] = String(BigInt(first[field] ?? '0') + 1n);
    second[field] = String(BigInt(second[field] ?? '0') - 1n);
  }
  const changes = compareUsageShadow(legacy, rows).windows.today.mismatches;
  expect(changes.filter(row => row.scope === 'summary')).toEqual([]);
  expect(changes.filter(row => row.scope === 'account' && row.key === digestLabel('')).map(row => row.field))
    .toEqual(expect.arrayContaining(['failed', 'in_uncached', 'cache_read', 'out_total', 'untimed_requests']));

  first.failed = String(Number(first.failed) + 1);
  first.priced_api_micros = '7';
  first.estimated_api_micros = '0';
  const report = compareUsageShadow(legacy, rows);
  expect(report.windows.today.mismatches).toEqual(expect.arrayContaining([
    expect.objectContaining({ scope: 'summary', field: 'failed' }),
    expect.objectContaining({ scope: 'account', key: digestLabel(''), field: 'priced_api_micros' }),
    expect.objectContaining({ scope: 'account', key: digestLabel(''), field: 'estimated_api_micros', legacy: null, postgres: '0' }),
  ]));
});

it('preserves null virtual costs regardless of group order and compares unresolved token splits', () => {
  const rows = structuredClone(postgres);
  rows.today.reverse();
  expect(compareUsageShadow(legacy, rows).ok).toBe(true);
  const unresolved = rows.today.find(row => row.dimensions.status === 'unreconciled_native')!;
  unresolved.input_uncached = String(BigInt(unresolved.input_uncached) + 1n);
  unresolved.output_total = String(BigInt(unresolved.output_total) - 1n);
  const changes = compareUsageShadow(legacy, rows).windows.today.mismatches;
  expect(changes).toEqual(expect.arrayContaining([
    expect.objectContaining({ scope: 'summary', field: 'unreconciled_native_in_uncached' }),
    expect.objectContaining({ scope: 'client', field: 'unreconciled_native_out_total' }),
  ]));
});
