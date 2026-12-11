import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { schema, usageAttempts, usageObservations, usageSourceCheckpoints } from '../src/db/schema';
import { APP_ROLE, MIGRATIONS_FOLDER, ensureTenant, withTenant, type Db } from '../src/lib/db';
import { POST } from '../src/app/api/usage/ingest/route';
import { bearerDigest } from '../src/lib/snapshot-ingest';
import { ensureIngestTokens } from '../src/lib/tenant';

vi.mock('../src/lib/db', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/lib/db')>()),
  getDb: () => db,
}));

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

describe('usage ledger storage', () => {
  it('deduplicates deliveries by tenant and source and preserves unknown token buckets', async () => {
    const a = await ensureTenant(db, 'usage-a');
    const b = await ensureTenant(db, 'usage-b');
    const event = {
      tenantId: a.id, sourceId: 'proxy', sourceEventId: 'event-1',
      attemptIdentityHash: 'a'.repeat(64), cacheRead: 0n,
    };
    const deliveryKey = [usageObservations.tenantId, usageObservations.sourceId, usageObservations.sourceEventId];

    await withTenant(db, a.id, async tx => {
      const first = await tx.insert(usageObservations).values(event).onConflictDoNothing({ target: deliveryKey }).returning();
      expect(first).toHaveLength(1);
      expect(first[0]).toMatchObject({ cacheRead: 0n, inputUncached: null, tokenUsageKnown: false, receivedAt: expect.any(String) });
    });
    // The first transaction committed before the producer retried the delivery.
    await withTenant(db, a.id, async tx => {
      expect(await tx.insert(usageObservations).values({ ...event, cacheRead: 12n })
        .onConflictDoNothing({ target: deliveryKey }).returning()).toEqual([]);
      expect(await tx.select({ cacheRead: usageObservations.cacheRead }).from(usageObservations)).toEqual([{ cacheRead: 0n }]);
      expect(await tx.insert(usageObservations).values({ ...event, sourceEventId: 'event-2' }).returning()).toHaveLength(1);
      expect(await tx.insert(usageObservations).values({ ...event, sourceId: 'native' }).returning()).toHaveLength(1);
    });
    await withTenant(db, b.id, async tx => {
      await tx.insert(usageObservations).values({ ...event, tenantId: b.id });
      expect((await tx.select().from(usageObservations)).map(row => row.tenantId)).toEqual([b.id]);
    });
    expect(await db.select().from(usageObservations)).toEqual([]);
    expect(await withTenant(db, a.id, tx => tx.select().from(usageObservations))).toHaveLength(3);
  });

  it('rejects cross-tenant writes and keeps observations append-only', async () => {
    const a = await ensureTenant(db, 'usage-writer');
    const b = await ensureTenant(db, 'usage-other');
    const event = { tenantId: a.id, sourceId: 'proxy', sourceEventId: 'event-2' };

    await withTenant(db, a.id, tx => tx.insert(usageObservations).values(event));
    await expect(withTenant(db, a.id, tx =>
      tx.insert(usageObservations).values({ ...event, tenantId: b.id }),
    )).rejects.toMatchObject({ cause: { code: '42501' } });
    await expect(db.insert(usageObservations).values(event))
      .rejects.toMatchObject({ cause: { code: '42501' } });
    await expect(withTenant(db, a.id, tx =>
      tx.update(usageObservations).set({ model: 'another-model' }),
    )).rejects.toMatchObject({ cause: { code: '42501' } });
    await expect(withTenant(db, a.id, tx =>
      tx.delete(usageObservations),
    )).rejects.toMatchObject({ cause: { code: '42501' } });
    await expect(withTenant(db, a.id, tx =>
      tx.execute(sql`truncate usage_observations`),
    )).rejects.toMatchObject({ cause: { code: '42501' } });
    await expect(pg.transaction(async tx => {
      await tx.exec('SET LOCAL ROLE NONE');
      await tx.query('delete from tenants where id = $1', [a.id]);
    })).rejects.toMatchObject({ constraint: 'usage_observations_tenant_id_tenants_id_fk' });
    expect(await withTenant(db, a.id, tx => tx.select().from(usageObservations))).toHaveLength(1);
  });

  it('rejects empty delivery keys and negative token counts or offsets', async () => {
    const tenant = await ensureTenant(db, 'usage-constraints');
    const event = { tenantId: tenant.id, sourceId: 'proxy', sourceEventId: 'event-1' };

    for (const invalid of [{ sourceEventId: '' }, { cacheRead: -1n }, { sourceOffset: -1n }]) {
      await expect(withTenant(db, tenant.id, tx => tx.insert(usageObservations).values({ ...event, ...invalid })))
        .rejects.toMatchObject({ cause: { code: '23514' } });
    }
  });

  it('keeps mutable projections and checkpoints tenant-scoped', async () => {
    const a = await ensureTenant(db, 'usage-projector');
    const b = await ensureTenant(db, 'usage-reader-other');
    const checkpoint = { sourceId: 'proxy', partitionId: 'part-1', committedOffset: 10n };

    await withTenant(db, a.id, async tx => {
      await tx.insert(usageAttempts).values({ tenantId: a.id, attemptId: 'attempt-1', model: 'model-1' });
      await tx.insert(usageSourceCheckpoints).values({ ...checkpoint, tenantId: a.id });
      await tx.update(usageAttempts).set({ model: 'model-2' });
      await tx.update(usageSourceCheckpoints).set({ committedOffset: 20n });
    });
    await withTenant(db, b.id, async tx => {
      expect(await tx.select().from(usageAttempts)).toEqual([]);
      expect(await tx.select().from(usageSourceCheckpoints)).toEqual([]);
      expect(await tx.delete(usageAttempts).returning()).toEqual([]);
      expect(await tx.update(usageSourceCheckpoints).set({ committedOffset: 30n }).returning()).toEqual([]);
      // Another tenant can reuse both projection keys.
      await tx.insert(usageAttempts).values({ tenantId: b.id, attemptId: 'attempt-1' });
      await tx.insert(usageSourceCheckpoints).values({ ...checkpoint, tenantId: b.id });
    });
    await expect(withTenant(db, a.id, tx => tx.update(usageAttempts).set({ tenantId: b.id })))
      .rejects.toMatchObject({ cause: { code: '42501' } });
    await expect(withTenant(db, a.id, tx => tx.insert(usageSourceCheckpoints).values({ ...checkpoint, tenantId: b.id })))
      .rejects.toMatchObject({ cause: { code: '42501' } });
    await withTenant(db, a.id, async tx => {
      expect(await tx.select().from(usageAttempts)).toMatchObject([{ model: 'model-2' }]);
      expect(await tx.select().from(usageSourceCheckpoints)).toMatchObject([{ committedOffset: 20n }]);
    });
  });

  it('uses the time, client and model indexes for selective tenant queries', async () => {
    const tenant = await ensureTenant(db, 'usage-query-plan');

    const samples = sql`
      select ${tenant.id}::uuid, n::text, timestamptz '2026-01-01 00:00+00' + n * interval '1 minute',
        'client-' || (n % 503), 'model-' || (n % 211)
      from generate_series(1, 6000) as n
    `;
    await withTenant(db, tenant.id, async tx => {
      await tx.execute(sql`
        insert into usage_attempts (tenant_id, attempt_id, observed_at, client_key_id, model)
        ${samples}
      `);
      await tx.execute(sql`
        insert into usage_observations (tenant_id, source_event_id, observed_at, client_key_id, model, source_id)
        select samples.*, 'proxy' from (${samples}) as samples
      `);
    });
    await pg.transaction(async tx => {
      await tx.exec('SET LOCAL ROLE NONE; ANALYZE usage_attempts; ANALYZE usage_observations');
    });

    await pg.transaction(async tx => {
      await tx.query("select set_config('app.tenant_id', $1, true)", [tenant.id]);
      const modes = [
        ["observed_at >= '2026-01-05 03:55+00'", 'tenant_time_idx'],
        ["client_key_id = 'client-6' and observed_at >= '2026-01-01 12:00+00'", 'tenant_key_time_idx'],
        ["model = 'model-6' and observed_at >= '2026-01-01 12:00+00'", 'tenant_model_time_idx'],
      ];
      for (const table of ['usage_observations', 'usage_attempts']) {
        for (const [filter, index] of modes) {
          const plan = await tx.query(`explain (format json) select observed_at from ${table} where ${filter}`);
          expect(JSON.stringify(plan.rows)).toContain(`"${table}_${index}"`);
        }
      }
    });
  });
});

describe('usage batch endpoint', () => {
  const firstToken = 'fixture-ingest-1';
  const secondToken = 'fixture-ingest-2';
  const sample = {
    sourceId: 'proxy', sourceEventId: '1'.repeat(64), attemptIdentityHash: 'a'.repeat(64),
    observedAt: '2026-01-01T01:02:03.123456Z', cacheRead: '0', outputTotal: '9223372036854775807',
  };
  const batch = JSON.stringify({ observations: [sample, { ...sample, sourceEventId: '2'.repeat(64) }] });
  const post = (token: string, tenant: string, body = batch) => POST(new Request('https://example.test/api/usage/ingest', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-zecori-tenant': tenant }, body,
  }));
  const rows = (tenant: string) => withTenant(db, tenant, tx => tx.select().from(usageObservations));

  it('commits the batch once even when the original HTTP response is lost', async () => {
    const tenant = await ensureTenant(db, 'usage-batch-retry');
    await ensureIngestTokens(db, tenant.id, [bearerDigest(`Bearer ${firstToken}`)!]);
    const response = await post(firstToken, tenant.id);
    expect(response.status).toBe(200);
    // The collector did not receive the original response body.
    await response.body?.cancel();
    expect(await rows(tenant.id)).toHaveLength(2);

    const replay = await post(firstToken, tenant.id);
    expect(await replay.json()).toEqual({
      committed: true, batchSha256: createHash('sha256').update(batch).digest('hex'), inserted: 0,
    });
    expect(await rows(tenant.id)).toHaveLength(2);
    expect((await rows(tenant.id))[0]).toMatchObject({
      inputUncached: null, cacheRead: 0n, outputTotal: 9223372036854775807n, tokenUsageKnown: false,
    });
  });

  it('returns no receipt on a database outage and accepts the same batch on recovery', async () => {
    const tenant = await ensureTenant(db, 'usage-batch-outage');
    const token = 'fixture-ingest-outage';
    await ensureIngestTokens(db, tenant.id, [bearerDigest(`Bearer ${token}`)!]);
    const transaction = db.transaction.bind(db);
    const unavailable = vi.spyOn(db, 'transaction')
      .mockImplementationOnce(transaction) // The token lookup updates last-used time.
      .mockRejectedValueOnce(new Error('DB unavailable'));
    try {
      const result = await post(token, tenant.id);
      expect(result.status).toBe(503);
      expect(await result.json()).not.toHaveProperty('committed');
    } finally {
      unavailable.mockRestore();
    }
    expect(await rows(tenant.id)).toHaveLength(0);
    expect((await post(token, tenant.id)).status).toBe(200);
    expect(await rows(tenant.id)).toHaveLength(2);
  });

  it('scopes identical keys to the authenticated tenant and rejects a cross-tenant assertion', async () => {
    const a = await ensureTenant(db, 'usage-batch-a');
    const b = await ensureTenant(db, 'usage-batch-b');
    const token = 'fixture-ingest-a';
    await ensureIngestTokens(db, a.id, [bearerDigest(`Bearer ${token}`)!]);
    await ensureIngestTokens(db, b.id, [bearerDigest(`Bearer ${secondToken}`)!]);

    expect((await post('unknown', a.id)).status).toBe(401);
    expect((await post(token, a.id)).status).toBe(200);
    expect((await post(token, b.id)).status).toBe(403);
    expect(await rows(b.id)).toEqual([]);
    expect((await post(secondToken, b.id)).status).toBe(200);
    expect((await rows(a.id)).map(row => row.tenantId)).toEqual([a.id, a.id]);
    expect((await rows(b.id)).map(row => row.tenantId)).toEqual([b.id, b.id]);
  });

  it('rejects the whole batch for unknown fields, credentials or invalid typed values', async () => {
    const tenant = await ensureTenant(db, 'usage-batch-validation');
    const token = 'fixture-ingest-validation';
    await ensureIngestTokens(db, tenant.id, [bearerDigest(`Bearer ${token}`)!]);
    const invalid = [
      { tenantId: tenant.id }, { receivedAt: sample.observedAt }, { apiKey: 'fixture-key' },
      { clientKeyId: 'fixture-key' }, { model: 'prefix/sk-example' }, { accountId: 'fixture-key' },
      { observedAt: '2026-02-31T01:02:03Z' }, { outputTotal: '9223372036854775808' }, { cacheRead: -1 },
    ];
    for (const fields of invalid) {
      expect((await post(token, tenant.id, JSON.stringify({
        observations: [sample, { ...sample, ...fields }],
      }))).status).toBe(400);
    }
    expect((await post(token, tenant.id, ' '.repeat(512 * 1024 + 1))).status).toBe(413);
    expect(await rows(tenant.id)).toEqual([]);
  });
});
