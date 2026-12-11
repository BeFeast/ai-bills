import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { main } from '../ops/usage-shadow-verify';
import { schema } from '../src/db/schema';
import { APP_ROLE, ensureTenant, MIGRATIONS_FOLDER, type Db } from '../src/lib/db';
import { ingestUsageBatch, parseUsageBatch } from '../src/lib/usage-ingest';
import { refreshUsageProjection } from '../src/lib/usage-projection';
import { digestLabel } from '../src/lib/usage-shadow-parity';

vi.mock('../src/lib/db', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/lib/db')>()),
  getDb: () => db,
}));

let pg: PGlite;
let db: Db;
let scratch: string;
let tenant: string;
let pricingPath: string;
const timezone = 'Asia/Jerusalem';
const end = '2026-11-30T22:30:00.123456Z'; // December 1 locally.
const pricing = { models: { priced: { in: 1, out: 2 } }, defaults: {} };

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'usage-shadow-cli-'));
  pricingPath = join(scratch, 'pricing.yml');
  const ledger = join(scratch, 'ledger-2026-11.jsonl');
  await writeFile(pricingPath, 'models:\n  priced: { in: 1, out: 2 }\n');

  pg = new PGlite();
  const owner = drizzle(pg, { schema });
  await migrate(owner, { migrationsFolder: MIGRATIONS_FOLDER });
  await pg.exec(`SET ROLE ${APP_ROLE}`);
  db = owner as unknown as Db;
  tenant = (await ensureTenant(db, 'shadow-cli')).id;

  const observations = [
    ['2026-11-29T22:30:00.123455Z', 100], // Before the rolling window.
    ['2026-11-29T22:30:00.123456Z', 1], // Rolling only.
    ['2026-11-30T21:59:59.999999Z', 2], // November locally.
    ['2026-11-30T22:00:00Z', 4], // First second of December locally.
    ['2026-11-30T22:30:00.123455Z', 8],
    [end, 16], // Excluded by the rolling and as-of calendar upper bound.
    ['2026-11-30T23:00:00Z', 32],
    [undefined, 64], // Untimed, calendar only.
  ] as const;
  await writeFile(ledger, observations.map(([ts, out_total]) =>
    JSON.stringify({ via: 'proxy', model: 'priced', client: 'test-client', account: '?', ts, out_total })).join('\n') + '\n');
  const batch = parseUsageBatch(JSON.stringify({
    observations: observations.map(([observedAt, count], index) => ({
      sourceEventId: digestLabel(`event-${index}`), contentHash: digestLabel(`body-${index}`),
      sourceId: 'proxy', model: 'priced', clientKeyId: digestLabel('test-client'), accountId: digestLabel('?'),
      observedAt, tokenSubtotalKnown: true, accountPresent: true, tokenUsageKnown: true,
      rateLimited: false, outputTotal: String(count),
    })),
  }));
  expect(batch).not.toBeNull();
  await ingestUsageBatch(db, tenant, batch!);
  await refreshUsageProjection(db, tenant, { timezone, pricing });
}, 60_000);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await pg?.close();
  if (scratch) await rm(scratch, { recursive: true, force: true });
});

it('runs the script entrypoint and signals invalid invocation through the process exit code', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createServer } from 'vite';
    import { resolve } from 'node:path';
    const entry = 'ops/usage-shadow-verify.ts';
    process.argv = [process.execPath, resolve(entry)];
    const server = await createServer({
      configFile: false,
      resolve: { alias: { '@': resolve('src') } },
      server: { middlewareMode: true, ws: false, watch: null },
    });
    try {
      await server.ssrLoadModule('/' + entry);
    } finally {
      await server.close();
    }
  `], { encoding: 'utf8' });
  expect(result.stderr).toContain('Usage: bun ops/usage-shadow-verify.ts');
  expect(result.stdout).toBe('');
  expect(result.status).toBe(1);
});

it('aligns all three windows using the local month boundary and the pinned exclusive end', async () => {
  vi.stubEnv('AI_USAGE_LEDGER_DIR', scratch);
  vi.stubEnv('AI_USAGE_ROUTING_DB', '');
  vi.stubEnv('AI_USAGE_KEYMAP', join(scratch, 'keymap.json'));
  await writeFile(join(scratch, 'keymap.json'), JSON.stringify({ '?': 'fixture' }));
  const stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  const args = [tenant.toUpperCase(), pricingPath, timezone, end];
  let raw = '';
  const state = join(scratch, 'shadow.sqlite');
  for (const mode of [[], [state], [state]]) {
    expect(await main([...args, ...mode])).toBe(0);
    const output = stdout.mock.lastCall?.[0];
    const report = JSON.parse(output);
    expect(report).toMatchObject({ ok: true, windows: {
      today: { mismatches: [] }, month: { mismatches: [] }, last_24h: { mismatches: [] },
    } });
    expect(new Date(report.generatedAt).toISOString()).toBe('2026-11-30T22:30:00.123Z');
    if (raw) expect(output).toBe(raw);
    raw = output;
  }

  const mismatch = join(scratch, 'mismatch');
  await mkdir(mismatch);
  await writeFile(join(mismatch, 'ledger-2026-11.jsonl'), '');
  vi.stubEnv('AI_USAGE_LEDGER_DIR', mismatch);
  expect(await main(args)).toBe(1);
  expect(JSON.parse(stdout.mock.lastCall?.[0])).toMatchObject({ ok: false });
});

it('rejects an invalid end, timezone, and pricing or timezone drift from the projection', async () => {
  vi.stubEnv('AI_USAGE_LEDGER_DIR', scratch);
  const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
  const otherPricing = join(scratch, 'other-pricing.yml');
  await writeFile(otherPricing, 'models:\n  priced: { in: 2, out: 2 }\n');
  for (const [path, zone, stop, error] of [
    [pricingPath, timezone, '2026-11-31T12:00:00Z', 'must be an ISO timestamp'],
    [pricingPath, timezone, '2026-11-30T12:00:00', 'must be an ISO timestamp'],
    [pricingPath, 'Invalid/Timezone', end, 'must be a valid IANA timezone'],
    [pricingPath, 'UTC', end, 'does not match the stored projection timezone'],
    [otherPricing, timezone, end, 'does not match the stored projection price version'],
  ]) {
    expect(await main([tenant, path, zone, stop])).toBe(1);
    expect(stderr.mock.lastCall?.[0]).toContain(error);
  }
});
