import { execFileSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { schema, usageObservations } from '../src/db/schema';
import { APP_ROLE, ensureTenant, MIGRATIONS_FOLDER, withTenant, type Db } from '../src/lib/db';
import { ingestUsageBatch, parseUsageBatch } from '../src/lib/usage-ingest';
import { compareUsageShadow, parityReportJson } from '../src/lib/usage-shadow-parity';
import { readUsageCalendarPeriod, readUsageLast24Hours, refreshUsageProjection } from '../src/lib/usage-projection';

let pg: PGlite;
let db: Db;
const fixtureData = () => JSON.parse(execFileSync('python3', ['tests/usage_projection_fixture.py'], { encoding: 'utf8' }));

beforeAll(async () => {
  pg = new PGlite();
  const owner = drizzle(pg, { schema });
  await migrate(owner, { migrationsFolder: MIGRATIONS_FOLDER });
  await pg.exec(`SET ROLE ${APP_ROLE}`);
  db = owner as unknown as Db;
}, 60_000);
afterAll(async () => { await pg.close(); });

it('emits a zero-diff shadow parity report for the representative backfill fixture', async () => {
  const fixture = fixtureData();
  const tenant = (await ensureTenant(db, 'shadow-parity')).id;
  for (const batch of fixture.batches) {
    const parsed = parseUsageBatch(JSON.stringify(batch));
    expect(parsed).not.toBeNull();
    await ingestUsageBatch(db, tenant, parsed!);
  }
  await refreshUsageProjection(db, tenant, { timezone: 'Asia/Jerusalem', pricing: fixture.pricing });

  const postgres = {
    today: await readUsageCalendarPeriod(db, tenant, 'day', '2026-11-01'),
    month: await readUsageCalendarPeriod(db, tenant, 'month', '2026-11-01'),
    last_24h: await readUsageLast24Hours(db, tenant, '2026-11-01T10:00:00Z'),
  };
  const report = compareUsageShadow(fixture.report, postgres);
  expect(report.ok).toBe(true);
  expect(JSON.parse(parityReportJson(report)).windows.today.mismatches).toEqual([]);
  await withTenant(db, tenant, tx => tx.select().from(usageObservations));
});

it('lists dimensional mismatches without raw credential fields', async () => {
  const fixture = fixtureData();
  const legacy = structuredClone(fixture.report);
  legacy.today.by_client = [{ name: 'missing-client', requests: 9, priced_api_equivalent_usd: 1 }];
  const report = compareUsageShadow(legacy, {
    today: [], month: [], last_24h: [],
  });
  expect(report.ok).toBe(false);
  const payload = parityReportJson(report);
  expect(payload).not.toMatch(/sk-/);
  expect(report.windows.today.mismatches.some(row => row.scope === 'client')).toBe(true);
});