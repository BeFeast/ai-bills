import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { schema } from '../src/db/schema';
import { APP_ROLE, ensureTenant, MIGRATIONS_FOLDER, type Db } from '../src/lib/db';
import { ingestUsageBatch, parseUsageBatch } from '../src/lib/usage-ingest';
import { readUsageCalendarPeriod, refreshUsageProjection } from '../src/lib/usage-projection';

const REPRESENTATIVE_OBSERVATIONS = 3_600;
const SAMPLES = 21;

let pg: PGlite;
let db: Db;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const pricing = { models: { priced: { in: 1, out: 2 } } };

beforeAll(async () => {
  pg = new PGlite();
  const owner = drizzle(pg, { schema });
  await migrate(owner, { migrationsFolder: MIGRATIONS_FOLDER });
  await pg.exec(`SET ROLE ${APP_ROLE}`);
  db = owner as unknown as Db;
}, 120_000);
afterAll(async () => { await pg.close(); });

function percentile(samples: number[], fraction: number) {
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1);
  return sorted[index];
}

function observation(index: number) {
  const id = `bench-${index}`;
  return {
    sourceId: 'proxy',
    sourceEventId: hash(id),
    contentHash: hash(`content-${id}`),
    observedAt: `2026-12-01T${String(index % 24).padStart(2, '0')}:00:00.000000Z`,
    clientKeyId: hash(`client-${index % 40}`),
    accountId: hash(`account-${index % 12}`),
    provider: 'example',
    model: 'priced',
    tokenSubtotalKnown: true,
    accountPresent: true,
    rateLimited: false,
    tokenUsageKnown: true,
    isTerminal: false,
    inputUncached: String(10 + (index % 7)),
    cacheRead: '0',
    cacheWrite: '0',
    outputTotal: String(4 + (index % 3)),
  };
}

it('measures incremental refresh latency and preserves representative totals', async () => {
  const tenant = (await ensureTenant(db, 'refresh-benchmark')).id;
  const observations = Array.from({ length: REPRESENTATIVE_OBSERVATIONS + SAMPLES }, (_, index) => observation(index));
  async function ingest(batch: typeof observations) {
    const parsed = parseUsageBatch(JSON.stringify({ observations: batch }));
    expect(parsed).not.toBeNull();
    expect(await ingestUsageBatch(db, tenant, parsed!)).toBe(batch.length);
  }
  for (let index = 0; index < REPRESENTATIVE_OBSERVATIONS; index += 250) {
    await ingest(observations.slice(index, Math.min(index + 250, REPRESENTATIVE_OBSERVATIONS)));
  }

  await refreshUsageProjection(db, tenant, { timezone: 'UTC', pricing });

  const samples: number[] = [];
  for (const row of observations.slice(REPRESENTATIVE_OBSERVATIONS)) {
    await ingest([row]);
    const start = performance.now();
    await refreshUsageProjection(db, tenant, { timezone: 'UTC', pricing });
    samples.push(performance.now() - start);
  }

  const p50 = percentile(samples, 0.5);
  const p95 = percentile(samples, 0.95);
  console.log(JSON.stringify({ representativeObservations: REPRESENTATIVE_OBSERVATIONS, samples: SAMPLES, p50_ms: p50, p95_ms: p95 }));
  const totals = await readUsageCalendarPeriod(db, tenant, 'day', '2026-12-01');
  expect(totals.reduce((total, row) => total + Number(row.requests), 0)).toBe(observations.length);
  expect(totals.reduce((total, row) => total + Number(row.output_total), 0))
    .toBe(observations.reduce((total, row) => total + Number(row.outputTotal), 0));

  const budget = process.env.USAGE_REFRESH_P95_TARGET_MS;
  if (budget !== undefined) {
    const target = Number(budget);
    expect(target, 'USAGE_REFRESH_P95_TARGET_MS must be positive and finite').toBeGreaterThan(0);
    expect(Number.isFinite(target)).toBe(true);
    expect(p95).toBeLessThan(target);
  }
}, 180_000);
