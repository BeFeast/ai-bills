import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { schema, usageAggregates, usageAttempts, usageObservationEvidence, usageObservations,
  usageProjectionState } from '../src/db/schema';
import { APP_ROLE, ensureTenant, MIGRATIONS_FOLDER, withTenant, type Db } from '../src/lib/db';
import { ingestUsageBatch, parseUsageBatch } from '../src/lib/usage-ingest';
import { readUsageCalendarPeriod, readUsageLast24Hours, refreshUsageProjection } from '../src/lib/usage-projection';

let pg: PGlite;
let db: Db;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const pricing = { models: { priced: { in: 1, out: 2 } } };
const end = '2026-12-02T10:30:00Z';
const fixtureData = () => JSON.parse(execFileSync('python3', ['tests/usage_projection_fixture.py'], { encoding: 'utf8' }));

beforeAll(async () => {
  pg = new PGlite();
  const owner = drizzle(pg, { schema });
  await migrate(owner, { migrationsFolder: MIGRATIONS_FOLDER });
  await pg.exec(`SET ROLE ${APP_ROLE}`);
  db = owner as unknown as Db;
}, 60_000);
afterAll(async () => { await pg.close(); });

async function ingest(tenant: string, batch: object) {
  const parsed = parseUsageBatch(JSON.stringify(batch));
  expect(parsed).not.toBeNull();
  return ingestUsageBatch(db, tenant, parsed!);
}

function event(id: string, observedAt: string | undefined, overrides: Record<string, unknown> = {}) {
  return {
    sourceId: 'proxy', sourceEventId: hash(id), contentHash: hash('content-' + id), observedAt,
    accountId: hash('account'), clientKeyId: hash('client'), provider: 'example', tokenSubtotalKnown: true,
    accountPresent: true, rateLimited: false, model: 'priced', tokenUsageKnown: true, inputUncached: '10',
    cacheRead: '1', cacheWrite: '0', outputTotal: '4', ...overrides,
  };
}

it('matches full JSON and SQLite rollups over the same backfill watermark', async () => {
  const fixture = fixtureData();
  const tenant = (await ensureTenant(db, 'projection-parity')).id;
  let expected = 0;
  for (const batch of fixture.batches) {
    expect(await ingest(tenant, batch)).toBe(batch.observations.length);
    expect(await ingest(tenant, batch)).toBe(0);
    expected += batch.observations.length;
  }
  expect(await withTenant(db, tenant, tx => tx.select().from(usageObservations))).toHaveLength(expected);

  await refreshUsageProjection(db, tenant, { timezone: 'Asia/Jerusalem', pricing: fixture.pricing });
  const rolling = await readUsageLast24Hours(db, tenant, '2026-11-01T10:00:00Z');
  const localToday = await readUsageCalendarPeriod(db, tenant, 'day', '2026-11-01');
  const month = await readUsageCalendarPeriod(db, tenant, 'month', '2026-11-01');
  for (const [groups, legacy] of [
    [rolling, fixture.report.last_24h], [localToday, fixture.report.today], [month, fixture.report.month],
  ] as const) {
    const confirmed = groups.filter(row => row.dimensions.status === null);
    const unresolved = groups.filter(row => row.dimensions.status === 'unreconciled_native');
    const sum = (values: (string | null)[]) => values.reduce<number>((total, n) => total + Number(n ?? 0), 0);
    expect(sum(confirmed.map(row => row.requests))).toBe(legacy.reconciliation.confirmed_requests);
    expect(sum(unresolved.map(row => row.requests))).toBe(legacy.reconciliation.unreconciled_native_observations);
    expect(sum(unresolved.flatMap(row => [row.input_uncached, row.cache_read, row.cache_write, row.output_total])))
      .toBe(legacy.reconciliation.unreconciled_native_token_observations);
    expect(confirmed.map(row => row.dimensions.accountId)).toContain(hash('sk-fixture-only'));
    expect({
      in_uncached: sum(confirmed.map(row => row.input_uncached)), cache_read: sum(confirmed.map(row => row.cache_read)),
      cache_write: sum(confirmed.map(row => row.cache_write)), out_total: sum(confirmed.map(row => row.output_total)),
    }).toEqual(legacy.counts);
    expect(sum(confirmed.map(row => row.rate_limited))).toBe(legacy.rate_limited);
    expect(sum(confirmed.map(row => row.priced_api_micros)) / 1e6).toBe(legacy.priced_api_equivalent_usd);
    expect(sum(confirmed.map(row => row.estimated_api_micros)) / 1e6).toBe(legacy.estimated_api_equivalent_usd);
    expect(sum(confirmed.map(row => row.api_unknown))).toBeGreaterThan(0);
  }
  const untimed = (row: { dimensions: { clientKeyId: string | null } }) => row.dimensions.clientKeyId === hash('untimed');
  expect(localToday.find(untimed)).toMatchObject({ output_total: '9', requests: '1', untimed_requests: '1' });
  expect(await readUsageCalendarPeriod(db, tenant, 'day', '2026-12-01')).toEqual([localToday.find(untimed)]);
  expect(await readUsageCalendarPeriod(db, tenant, 'month', '2026-12-01')).toEqual([localToday.find(untimed)]);
  expect(rolling.find(untimed)).toBeUndefined();
  expect(rolling.find(row => row.dimensions.model === 'unknown')).toMatchObject({
    api_equivalent_micros: null, priced_api_micros: null, estimated_api_micros: null,
  });
  expect(rolling.find(row => row.dimensions.model === 'gpt-5.2')).toMatchObject({
    api_equivalent_micros: null, priced_api_micros: null, estimated_api_micros: '2000040',
  });
}, 30_000);

it('replays anomalous Stage 2 deliveries to the same projection as a fresh backfill', async () => {
  const { anomalies, pricing } = fixtureData();
  const replayed = (await ensureTenant(db, 'projection-anomalies-replayed')).id;
  const fresh = (await ensureTenant(db, 'projection-anomalies-fresh')).id;
  const options = { timezone: 'UTC', pricing };
  const count = anomalies.stage2.observations.length;
  expect(await ingest(replayed, anomalies.stage2)).toBe(count);
  await expect(refreshUsageProjection(db, replayed, options)).rejects.toThrow('missing reconciliation evidence');

  for (const batch of anomalies.replay) {
    expect(await ingest(replayed, batch)).toBe(0);
    expect(await ingest(fresh, batch)).toBe(batch.observations.length);
  }
  const evidence = await withTenant(db, replayed, tx => tx.select().from(usageObservationEvidence));
  expect(evidence).toHaveLength(count);
  const untypedModel = anomalies.stage2.observations.find((row: { model?: string }) => row.model === undefined);
  expect(evidence.find(row => row.sourceEventId === untypedModel.sourceEventId)?.fingerprintHash).toMatch(/^[0-9a-f]{64}$/);
  await refreshUsageProjection(db, replayed, options);
  await refreshUsageProjection(db, fresh, options);
  const totals = await readUsageCalendarPeriod(db, replayed, 'day', '2026-11-01');
  expect(totals).toEqual(await readUsageCalendarPeriod(db, fresh, 'day', '2026-11-01'));
  expect(totals.find(row => row.dimensions.model === 'priced')).toMatchObject({
    requests: '6', untimed_requests: '1', output_total: '0',
  });
  expect(totals.find(row => row.dimensions.model === null)).toMatchObject({ requests: '1', output_total: '4' });
});

it('rejects mismatched evidence on a reused delivery key and rolls back the whole batch', async () => {
  const tenant = (await ensureTenant(db, 'projection-conflicting-evidence')).id;
  const original = event('old', '2026-12-01T11:59:59.123456Z');
  const { contentHash, tokenSubtotalKnown, accountPresent, rateLimited, ...stage2 } = original;
  await ingest(tenant, { observations: [stage2] });
  for (const mismatch of [{ observedAt: '2026-12-01T11:59:59.123457Z' }, { outputTotal: '5' }]) {
    await expect(ingest(tenant, { observations: [event('new', end), { ...original, ...mismatch }] }))
      .rejects.toThrow('Usage evidence does not match the stored observation');
    expect(await withTenant(db, tenant, tx => tx.select().from(usageObservationEvidence))).toEqual([]);
    expect(await withTenant(db, tenant, tx => tx.select().from(usageObservations))).toHaveLength(1);
  }
  expect(await ingest(tenant, { observations: [original] })).toBe(0);
});

it('attaches evidence to a Stage 2 replay and atomically replaces old buckets on late correction and price change', async () => {
  const tenant = (await ensureTenant(db, 'projection-correction')).id;
  const refresh = (prices = pricing) => refreshUsageProjection(db, tenant, { timezone: 'UTC', pricing: prices });
  const attempt = hash('attempt');
  const old = event('old', '2026-12-01T11:59:59.123456Z', { attemptIdentityHash: attempt });
  const { contentHash, tokenSubtotalKnown, accountPresent, rateLimited, ...legacy } = old;
  expect(await ingest(tenant, { observations: [legacy] })).toBe(1);
  await expect(refresh()).rejects.toThrow('missing reconciliation evidence');
  expect(await withTenant(db, tenant, tx => tx.select().from(usageProjectionState))).toEqual([]);
  expect(await ingest(tenant, { observations: [old] })).toBe(0);
  await ingest(tenant, { observations: [
    event('before', '2026-12-01T10:29:59.999999Z', { model: 'old-edge' }),
    event('lower-bound', '2026-12-01T10:30:00.000000Z', { model: 'edge' }),
    event('upper-edge', '2026-12-02T10:29:59.999999Z', { model: 'edge' }),
    event('upper-bound', end, { model: 'new-edge' }),
  ] });
  const first = await refresh();
  const correction = event('new', '2026-12-02T01:00:00Z', { attemptIdentityHash: attempt, inputUncached: '3' });
  await ingest(tenant, { observations: [correction] });
  await refresh();
  const moved = await withTenant(db, tenant, tx => tx.select().from(usageAggregates));
  expect(moved.some(row => row.bucketStart.startsWith('2026-12-01 11:'))).toBe(false);
  expect(moved.filter(row => row.dimensions.model === 'priced').map(row => row.inputUncached)).toEqual(['3', '3']);

  const differentlyPriced = await refresh({ models: { priced: { in: 2, out: 2 } } });
  expect(differentlyPriced.priceVersion).not.toBe(first.priceVersion);
  const window = await readUsageLast24Hours(db, tenant, end);
  expect(window).toHaveLength(2);
  expect(window.find(row => row.dimensions.model === 'edge')).toMatchObject({ requests: '2', api_equivalent_micros: null });
  expect(window.find(row => row.dimensions.model === 'priced')).toMatchObject({
    requests: '1', input_uncached: '3', priced_api_micros: '14', api_equivalent_micros: '14',
  });
  await refresh({ models: { priced: { in: 2, out: 2 } } });
  expect(await readUsageLast24Hours(db, tenant, end)).toEqual(window);
});

it('separates ambiguous retries and incomplete usage and carries native ingress data', async () => {
  const tenant = (await ensureTenant(db, 'projection-reconciliation')).id;
  const since = '2026-12-02T01:10:00Z';
  const request = hash('same downstream and timestamp');
  const up = hash('upstream');
  const retry = (id: string, attempt: string) => event(id, since, {
    correlationIdentityHash: hash(attempt), requestIdentityHash: request, ledgerSchemaVersion: 2,
  });
  await ingest(tenant, { observations: [
    { ...retry('one', 'first'), upstreamIdentityHash: up, tokenUsageKnown: false, tokenSubtotalKnown: false,
      inputUncached: '999', authType: 'oauth', billingMode: 'included' },
    retry('two', 'second'),
    event('legacy-ambiguous', since, { requestIdentityHash: request }),
    event('terminal', since, { isTerminal: true }),
  ] });
  await refreshUsageProjection(db, tenant, { timezone: 'UTC', pricing });
  const initial = await withTenant(db, tenant, tx => tx.select().from(usageAttempts));
  const incompleteProxy = initial.find(row => !row.tokenUsageKnown)!;
  await ingest(tenant, { observations: [
    event('native-snapshot', since, {
      sourceId: 'direct', nativeIdentityHash: hash('native'), upstreamIdentityHash: up, accountId: undefined,
      accountPresent: false, provider: undefined, clientKeyId: hash('native-client'),
    }),
    event('native-final', undefined, {
      sourceId: 'direct', nativeIdentityHash: hash('native'), accountId: undefined, accountPresent: false,
      provider: undefined, clientKeyId: hash('native-client'), ledgerSchemaVersion: 2,
    }),
    event('fingerprint-1', since, { fingerprintHash: hash('fingerprint'), model: 'fingerprint' }),
    event('fingerprint-2', '2026-12-02T01:20:00Z', {
      sourceId: 'direct', fingerprintHash: hash('fingerprint'), model: 'fingerprint', accountId: undefined,
      accountPresent: false,
    }),
    event('fingerprint-3', '2026-12-02T01:20:00.000001Z', {
      sourceId: 'direct', fingerprintHash: hash('fingerprint'), model: 'fingerprint', accountId: undefined,
      accountPresent: false,
    }),
    event('incomplete', since, { model: 'incomplete', tokenUsageKnown: false, cacheWrite: undefined }),
    event('keyless', since, { contentHash: hash('duplicated row'), model: 'keyless' }),
    event('keyless-copy', since, { contentHash: hash('duplicated row'), model: 'keyless' }),
  ] });
  await refreshUsageProjection(db, tenant, { timezone: 'UTC', pricing });
  const attempts = await withTenant(db, tenant, tx => tx.select().from(usageAttempts));
  expect(attempts).toHaveLength(7);
  const native = attempts.find(row => row.proxyAttribution);
  expect(native).toMatchObject({
    attemptId: incompleteProxy.attemptId, sourceId: 'direct', accountId: hash('account'),
    clientKeyId: hash('native-client'), provider: 'example',
    proxyAttribution: { clientKeyId: hash('client'), accountId: hash('account'), authType: 'oauth', billingMode: 'included' },
  });
  expect(new Date(native!.observedAt!).toISOString()).toBe('2026-12-02T01:10:00.000Z');
  expect(attempts.filter(row => row.reconciliationStatus === 'unreconciled_legacy')).toHaveLength(1);
  const window = await readUsageLast24Hours(db, tenant, end);
  expect(window.find(row => row.dimensions.model === 'incomplete')).toMatchObject({
    input_uncached: '10', token_usage_unknown: '1', api_equivalent_micros: null,
  });
  expect(window.find(row => row.dimensions.status === 'unreconciled_native')).toMatchObject({ requests: '1' });
});

it('isolates observations, evidence, attempts and both aggregate grains by tenant', async () => {
  const a = (await ensureTenant(db, 'projection-isolation-a')).id;
  const b = (await ensureTenant(db, 'projection-isolation-b')).id;
  const observations = [event('shared', '2026-12-02T01:00:00Z')];
  await ingest(a, { observations });
  await ingest(b, { observations });
  await refreshUsageProjection(db, a, { timezone: 'UTC', pricing });
  expect(await readUsageLast24Hours(db, b, end)).toEqual([]);
  await refreshUsageProjection(db, b, { timezone: 'UTC', pricing });
  expect(await db.select().from(usageAggregates)).toEqual([]);
  expect(await db.select().from(usageObservationEvidence)).toEqual([]);
  await withTenant(db, b, async tx => {
    expect((await tx.select().from(usageAggregates)).map(row => row.tenantId)).toEqual([b, b]);
    expect((await tx.select().from(usageObservationEvidence)).map(row => row.tenantId)).toEqual([b]);
    expect(await tx.delete(usageAggregates).where(eq(usageAggregates.tenantId, a)).returning()).toEqual([]);
  });
  await expect(withTenant(db, a, tx => tx.delete(usageObservationEvidence)))
    .rejects.toMatchObject({ cause: { code: '42501' } });
  await expect(withTenant(db, a, tx => tx.update(usageAggregates).set({ tenantId: b })))
    .rejects.toMatchObject({ cause: { code: '42501' } });
});
