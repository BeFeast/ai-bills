import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { schema } from '../src/db/schema';
import { APP_ROLE, ensureTenant, MIGRATIONS_FOLDER, type Db } from '../src/lib/db';
import { ingestUsageBatch, parseUsageBatch } from '../src/lib/usage-ingest';
import { refreshUsageProjection } from '../src/lib/usage-projection';

const REPRESENTATIVE_OBSERVATIONS = 3_600;
const P95_TARGET_MS = Number(process.env.USAGE_REFRESH_P95_TARGET_MS ?? 2_000);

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

it('keeps incremental refresh p95 under the representative-workload target', async () => {
  const tenant = (await ensureTenant(db, 'refresh-benchmark')).id;
  const observations = [];
  for (let index = 0; index < REPRESENTATIVE_OBSERVATIONS; index += 250) {
    const batch = [];
    for (let inner = 0; inner < 250 && index + inner < REPRESENTATIVE_OBSERVATIONS; inner += 1) {
      const n = index + inner;
      const id = `bench-${n}`;
      batch.push({
        sourceId: 'proxy',
        sourceEventId: hash(id),
        contentHash: hash(`content-${id}`),
        observedAt: `2026-12-01T${String(n % 24).padStart(2, '0')}:00:00.000000Z`,
        clientKeyId: hash(`client-${n % 40}`),
        accountId: hash(`account-${n % 12}`),
        provider: 'example',
        model: 'priced',
        tokenSubtotalKnown: true,
        accountPresent: true,
        rateLimited: false,
        tokenUsageKnown: true,
        isTerminal: false,
        inputUncached: String(10 + (n % 7)),
        cacheRead: '0',
        cacheWrite: '0',
        outputTotal: String(4 + (n % 3)),
      });
    }
    observations.push(batch);
  }
  for (const batch of observations) {
    const parsed = parseUsageBatch(JSON.stringify({ observations: batch }));
    expect(parsed).not.toBeNull();
    await ingestUsageBatch(db, tenant, parsed!);
  }

  await refreshUsageProjection(db, tenant, { timezone: 'UTC', pricing });

  const samples: number[] = [];
  for (let run = 0; run < 5; run += 1) {
    const start = performance.now();
    await refreshUsageProjection(db, tenant, { timezone: 'UTC', pricing });
    samples.push(performance.now() - start);
  }

  const p50 = percentile(samples, 0.5);
  const p95 = percentile(samples, 0.95);
  console.log(JSON.stringify({ representativeObservations: REPRESENTATIVE_OBSERVATIONS, p50_ms: p50, p95_ms: p95 }));
  expect(p95).toBeLessThan(P95_TARGET_MS);
}, 180_000);