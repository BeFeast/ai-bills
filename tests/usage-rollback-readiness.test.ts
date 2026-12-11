import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { schema, usageObservations } from '../src/db/schema';
import { normalizeMaestroSnapshot } from '../src/lib/billing';
import { APP_ROLE, ensureTenant, MIGRATIONS_FOLDER, withTenant, type Db } from '../src/lib/db';
import { ingestUsageBatch, parseUsageBatch } from '../src/lib/usage-ingest';

let pg: PGlite;
let db: Db;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

beforeAll(async () => {
  pg = new PGlite();
  const owner = drizzle(pg, { schema });
  await migrate(owner, { migrationsFolder: MIGRATIONS_FOLDER });
  await pg.exec(`SET ROLE ${APP_ROLE}`);
  db = owner as unknown as Db;
}, 60_000);
afterAll(async () => { await pg.close(); });

it('keeps Postgres ingest durable while the dashboard reader stays on the snapshot rollup', async () => {
  const tenant = (await ensureTenant(db, 'rollback-readiness')).id;
  const observation = {
    sourceId: 'proxy',
    sourceEventId: hash('rollback-1'),
    contentHash: hash('rollback-content'),
    observedAt: '2026-12-01T12:00:00.000000Z',
    clientKeyId: hash('rollback-client'),
    accountId: hash('rollback-account'),
    provider: 'example',
    model: 'priced',
    tokenSubtotalKnown: true,
    accountPresent: true,
    rateLimited: false,
    tokenUsageKnown: true,
    inputUncached: '3',
    cacheRead: '0',
    cacheWrite: '0',
    outputTotal: '1',
  };
  const parsed = parseUsageBatch(JSON.stringify({ observations: [observation] }));
  expect(parsed).not.toBeNull();
  expect(await ingestUsageBatch(db, tenant, parsed!)).toBe(1);
  const stored = await withTenant(db, tenant, tx => tx.select().from(usageObservations));
  expect(stored).toHaveLength(1);

  const snapshotRollup = {
    generated: '2026-12-01T12:05:00Z',
    today: {
      date: '2026-12-01',
      period: 'day',
      requests: 0,
      counts: { in_uncached: 0, cache_read: 0, cache_write: 0, out_total: 0 },
      priced_api_equivalent_usd: 0,
      by_client: [],
      by_model: [],
      by_account: [],
    },
  };
  const snapshot = normalizeMaestroSnapshot({ usage_ledger: snapshotRollup });
  expect(snapshot.ledger?.requests).toBe(0);

  const outbox = join(tmpdir(), `usage-outbox-${hash(`${tenant}-rollback`)}.sqlite`);
  execFileSync('python3', [
    '-c',
    'import os, runpy, sys, tempfile; from pathlib import Path; '
    + 'ingest = runpy.run_path(sys.argv[1]); '
    + 'path = Path(sys.argv[2]); '
    + 'db = ingest["open_outbox"](path, "https://example.test/api/usage/ingest", sys.argv[3]); '
    + 'db.execute("INSERT INTO outbox(payload) VALUES (?)", (b\'{"observations":[]}\',)); db.commit(); db.close()',
    'collector/ai-usage-ingest',
    outbox,
    tenant,
  ]);
  expect(existsSync(outbox)).toBe(true);
  expect(stored).toHaveLength(1);
});