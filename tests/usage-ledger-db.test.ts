import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { schema, usageAttempts, usageObservations, usageSourceCheckpoints } from '../src/db/schema';
import { APP_ROLE, MIGRATIONS_FOLDER, ensureTenant, withTenant, type Db } from '../src/lib/db';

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
