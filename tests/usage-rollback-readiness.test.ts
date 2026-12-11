import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { POST } from '../src/app/api/usage/ingest/route';
import { schema, usageObservations } from '../src/db/schema';
import { fetchBillingSnapshot } from '../src/lib/billing';
import { APP_ROLE, ensureTenant, MIGRATIONS_FOLDER, withTenant, type Db } from '../src/lib/db';
import { bearerDigest } from '../src/lib/snapshot-ingest';
import { storeSnapshot } from '../src/lib/snapshot-store';
import { ensureIngestTokens } from '../src/lib/tenant';
import { readUsageCalendarPeriod, refreshUsageProjection } from '../src/lib/usage-projection';

vi.mock('../src/lib/db', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/lib/db')>()),
  getDb: () => db,
}));
vi.mock('../src/lib/config', () => ({ loadConfig: () => ({ server: {} }) }));

const python = promisify(execFile);
const end = '2026-12-01T12:05:00Z';
const day = '2026-12-01';
const pricing = { models: { priced: { in: 1, out: 2 } } };
const token = 'fixture-rollback-ingest';
let pg: PGlite;
let db: Db;

beforeAll(async () => {
  pg = new PGlite();
  const owner = drizzle(pg, { schema });
  await migrate(owner, { migrationsFolder: MIGRATIONS_FOLDER });
  await pg.exec(`SET ROLE ${APP_ROLE}`);
  db = owner as unknown as Db;
}, 60_000);
afterAll(async () => { await pg.close(); });

const OUTBOX = `
from contextlib import closing
import json, runpy, sys
from pathlib import Path

state, source, endpoint, tenant, token, action, clock = sys.argv[1:]
ingest = runpy.run_path("collector/ai-usage-ingest")
with closing(ingest["open_outbox"](Path(state), endpoint, tenant)) as db:
    delivered = dead = 0
    if action == "send":
        ingest["capture"](db, Path(source), ingest["partition_id"]("fixture", Path(source).name))
        delivered, dead = ingest["drain"](db, lambda payload: ingest["deliver"](endpoint, tenant, token, payload),
                                          now=lambda: int(clock))
    print(json.dumps(dict(delivered=delivered, dead=dead, queued=[
        ingest["digest"](payload) for payload, in db.execute("SELECT payload FROM outbox ORDER BY id")])))
`;

const LEGACY = `
from datetime import datetime
import json, runpy, sys

end, state, prices = sys.argv[1:]
report = runpy.run_path("collector/ai-usage-report")
rollup = report["incremental_rollup"]
settings = rollup.__globals__
local_day = settings["local_day"]
settings["utc_now"] = lambda: datetime.fromisoformat(end)
settings["local_day"] = lambda ts=None: local_day(ts or end)
print(json.dumps(rollup(state, {}, json.loads(prices)["models"])))
`;

it('returns to the SQLite-backed dashboard snapshot and replays a pending Postgres delivery without loss', async () => {
  const tenant = await ensureTenant(db, 'rollback-readiness');
  await ensureIngestTokens(db, tenant.id, [bearerDigest(`Bearer ${token}`)!]);
  const scratch = await mkdtemp(join(tmpdir(), 'usage-rollback-'));
  const receipts: { committed: boolean; inserted: number; batchSha256: string }[] = [];
  let dropReceipt = false;
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const payload = Buffer.concat(chunks).toString();
      const result = await POST(new Request('https://example.test/api/usage/ingest', {
        method: 'POST',
        headers: { authorization: request.headers.authorization!, 'x-zecori-tenant': String(request.headers['x-zecori-tenant']) },
        body: payload,
      }));
      const receipt = await result.json();
      if (result.ok) receipts.push(receipt);
      if (dropReceipt) response.destroy();
      else response.writeHead(result.status, { 'content-type': 'application/json' }).end(JSON.stringify(receipt));
    } catch {
      response.writeHead(500).end();
    }
  });

  try {
    await new Promise<void>(resolve => server.listen(0, 'localhost', resolve));
    const endpoint = `http://localhost:${(server.address() as AddressInfo).port}/api/usage/ingest`;
    const source = join(scratch, 'ledger-2026-12.jsonl');
    const state = join(scratch, 'outbox.sqlite');
    const row = (output: number) => JSON.stringify({
      via: 'proxy', model: 'priced', ts: '2026-12-01T12:00:00Z', client: 'fixture', out_total: output,
    }) + '\n';
    async function outbox(action: 'send' | 'inspect', clock: number) {
      const { stdout } = await python('python3', ['-c', OUTBOX, state, source, endpoint, tenant.id, token, action, String(clock)]);
      return JSON.parse(stdout);
    }
    const projection = () => readUsageCalendarPeriod(db, tenant.id, 'day', day, end);
    const refresh = () => refreshUsageProjection(db, tenant.id, { timezone: 'UTC', pricing });
    const stored = () => withTenant(db, tenant.id, tx => tx.select({ output: usageObservations.outputTotal }).from(usageObservations));

    await writeFile(source, row(1));
    const legacyDir = join(scratch, 'legacy');
    await mkdir(legacyDir);
    await writeFile(join(legacyDir, 'ledger-2026-12.jsonl'), row(1));
    const { stdout } = await python('python3', ['-c', LEGACY, end, join(scratch, 'rollup.sqlite'), JSON.stringify(pricing)], {
      env: { ...process.env, AI_USAGE_LEDGER_DIR: legacyDir, AI_USAGE_TIMEZONE: 'UTC', AI_USAGE_ROUTING_DB: '' },
    });
    await storeSnapshot(db, tenant.id, JSON.stringify({ generated: end, providers: [], usage_ledger: JSON.parse(stdout) }), end);

    await appendFile(source, row(2));
    expect(await outbox('send', 10)).toEqual({ delivered: 1, dead: 0, queued: [] });
    await refresh();
    expect(await projection()).toMatchObject([{ requests: '2', output_total: '3' }]);

    await appendFile(source, row(3));
    dropReceipt = true;
    const beforeRollback = await outbox('send', 10);
    expect(beforeRollback).toEqual({ delivered: 0, dead: 0, queued: [receipts[1].batchSha256] });
    expect(receipts[1].inserted).toBe(1);

    // Return to the same reader used by the dashboard with its saved SQLite rollup.
    const dashboard = () => fetchBillingSnapshot({ scope: tenant });
    expect((await dashboard()).ledger).toMatchObject({ requests: 1, tokens: { outTotal: 1 } });
    expect((await stored()).map(row => row.output).sort()).toEqual([1n, 2n, 3n]);
    expect(await outbox('inspect', 20)).toEqual(beforeRollback);

    dropReceipt = false;
    expect(await outbox('send', 20)).toEqual({ delivered: 1, dead: 0, queued: [] });
    expect(receipts[2]).toEqual({ committed: true, inserted: 0, batchSha256: receipts[1].batchSha256 });
    await appendFile(source, row(4));
    expect(await outbox('send', 30)).toEqual({ delivered: 1, dead: 0, queued: [] });
    expect(receipts[3].inserted).toBe(1);
    await refresh();
    expect(await projection()).toMatchObject([{ requests: '4', output_total: '10' }]);
    expect((await stored()).map(row => row.output).sort()).toEqual([1n, 2n, 3n, 4n]);
    expect((await dashboard()).ledger).toMatchObject({ requests: 1, tokens: { outTotal: 1 } });
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(scratch, { recursive: true, force: true });
  }
}, 30_000);
