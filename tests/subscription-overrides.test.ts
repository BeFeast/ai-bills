import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { schema } from '../src/db/schema';
import { APP_ROLE, MIGRATIONS_FOLDER, ensureTenant, type Db } from '../src/lib/db';
import type { AppConfig } from '../src/lib/config';
import { productOverview } from '../src/lib/overview';
import { storeSnapshot } from '../src/lib/snapshot-store';
import { dbJournalStore, dbOverridesStore } from '../src/lib/storage';
import { appendFinancialRecordsTo } from '../src/lib/accounting';
import { addPeriods, localDate } from '../src/lib/renewals';
import { saveSubscriptionOverride, SubscriptionStoreError, validateSubscriptionPatch } from '../src/lib/subscription-overrides';

let pg: PGlite; let db: Db; let n = 0;
vi.mock('../src/lib/db', async importOriginal => ({ ...(await importOriginal<typeof import('../src/lib/db')>()), getDb: () => db }));
beforeAll(async () => { pg = new PGlite(); const owner = drizzle(pg, { schema }); await migrate(owner, { migrationsFolder: MIGRATIONS_FOLDER }); await pg.exec(`SET ROLE ${APP_ROLE}`); db = owner as unknown as Db; }, 60_000);
afterAll(async () => { await pg.close(); });
const source = JSON.stringify({ generated: '2026-09-21T10:00:00Z', providers: [{ provider: 'Fixture', plan: 'Pro', billing: 'subscription', cost_usd_month: '~20', status: 'active' }] });
/** A tenant with one collector snapshot; the overrides store of that tenant is what saveSubscriptionOverride writes to. */
async function fixture() {
  const tenant = await ensureTenant(db, `overrides-${++n}`);
  await storeSnapshot(db, tenant.id, source, '2026-09-21T10:00:00Z');
  const config = { server: { timezone: 'Asia/Jerusalem' }, billing: {}, accounting: {}, accounts: [] } as unknown as AppConfig;
  return { config, scope: { id: tenant.id }, store: dbOverridesStore(db, tenant.id) };
}
describe('subscription metadata overrides', () => {
  it('persists manual dates across source refresh without touching the source and preserves estimated price evidence', async () => {
    const { config, scope, store } = await fixture();
    const before = await productOverview(config, scope); const id = before.subscriptions[0].id;
    await saveSubscriptionOverride(config, { id, amount: 20, currency: 'USD', period: 'month', renewsAt: '2026-10-03', endsAt: null, status: 'active' }, before, store);
    // The next collector delivery replaces only its own source; the edit survives it.
    await storeSnapshot(db, scope.id, source, '2026-09-21T10:05:00Z');
    const after = await productOverview(config, scope);
    expect(after.subscriptions[0].renewsAt).toBe('2026-10-03');
    expect(after.subscriptions[0].costEvidence).toBe('estimated');
    expect(after.summary.monthlyCostEvidence).toBe('estimated');
    expect(Object.keys(await store.read())).toEqual([id]);
  });
  it('recalculates amounts and currency after a price edit and supports explicit null date clearing', async () => {
    const { config, scope, store } = await fixture(); const before = await productOverview(config, scope); const id = before.subscriptions[0].id;
    await saveSubscriptionOverride(config, { id, amount: 120, currency: 'EUR', period: 'year', renewsAt: '2026-10-03' }, before, store);
    const updated = await productOverview(config, scope);
    expect(updated.summary.knownMonthlyCosts).toEqual([{ currency: 'EUR', amount: 10 }]);
    expect(updated.subscriptions[0].costEvidence).toBe('declared');
    await saveSubscriptionOverride(config, { id, renewsAt: null }, updated, store);
    expect((await productOverview(config, scope)).subscriptions[0].renewsAt).toBeNull();
  });
  it('rejects invalid dates, currency, negative costs, unsupported fields and invented identities', async () => {
    for (const changes of [{ amount: -1 }, { currency: 'ZZZ' }, { renewsAt: '2026-02-30' }, { endsAt: 'tomorrow' }, { status: 'surprise' }, { apiKey: 'secret' }]) expect(() => validateSubscriptionPatch({ id: 'known', ...changes })).toThrow();
    const { config, scope, store } = await fixture();
    await expect(saveSubscriptionOverride(config, { id: 'invented', amount: 1 }, await productOverview(config, scope), store)).rejects.toThrow('no longer exists');
    const before = await productOverview(config, scope);
    await expect(saveSubscriptionOverride(config, { id: before.subscriptions[0].id, amount: 1 }, before, null)).rejects.toThrow(SubscriptionStoreError);
  });
  it('rolls a past renewal forward from a charge in the tenant journal and keeps payment fields and past_due', async () => {
    const { config, scope, store } = await fixture();
    // Charges link only to an explicit inventory id, never to a position-derived one.
    await storeSnapshot(db, scope.id, JSON.stringify({ generated: '2026-09-21T10:10:00Z', subscription_inventory_complete: true, subscriptions: [{ id: 'fixture-pro', provider: 'Fixture', plan: 'Pro', status: 'active' }] }), '2026-09-21T10:10:00Z');
    const before = await productOverview(config, scope); const id = before.subscriptions[0].id;
    expect(id).toBe('fixture-pro');
    // Dates relative to the real clock: productOverview judges renewals against the tenant-local today.
    const today = localDate('Asia/Jerusalem'); const past = addPeriods(today, 'month', -1);
    await saveSubscriptionOverride(config, { id, amount: 20, currency: 'USD', period: 'month', renewsAt: past, status: 'active', paymentMethod: 'Visa 1234', kind: 'subscription', category: 'ai' }, before, store);
    const unconfirmed = (await productOverview(config, scope)).subscriptions[0];
    expect(unconfirmed.renewal).toMatchObject({ state: 'not_confirmed', unconfirmedSince: past });
    expect(unconfirmed.paymentMethod).toBe('Visa 1234');
    const journal = dbJournalStore(db, scope.id);
    await appendFinancialRecordsTo(journal, [{ sourceId: 'fixture-receipts', sourceRecordId: 'r-1', accountId: 'fixture-account', provider: 'Fixture', kind: 'charge', subscriptionId: id, amount: 21, currency: 'USD', date: past, evidence: 'receipt' }]);
    const confirmed = (await productOverview(config, scope)).subscriptions[0];
    expect(confirmed.renewal).toMatchObject({ state: 'scheduled', derived: true, nextRenewsAt: addPeriods(past, 'month', 1) });
    expect(confirmed.lastCharge).toMatchObject({ at: past, amount: 21, source: 'journal' });
    expect(confirmed.conditions?.[0]).toMatchObject({ kind: 'price_change', changePercent: 5 });
    await saveSubscriptionOverride(config, { id, status: 'past_due' }, await productOverview(config, scope), store);
    const overdue = await productOverview(config, scope);
    expect(overdue.subscriptions[0].status).toBe('past_due');
    expect(overdue.summary.knownMonthlyCosts).toEqual([{ currency: 'USD', amount: 20 }]);
  });
  it('stores one correction per charge even when two arrive at the same time', async () => {
    const { scope } = await fixture();
    const journal = dbJournalStore(db, scope.id);
    const charge = { sourceId: 'fixture-receipts', accountId: 'fixture-account', provider: 'Fixture', kind: 'charge', subscriptionId: 'fixture-pro', amount: 20, currency: 'USD', date: '2026-11-10', evidence: 'receipt' };
    await appendFinancialRecordsTo(journal, [{ ...charge, sourceRecordId: 'a' }]);
    const target = ((await journal.read()).rows[0].record as { id: string }).id;
    const results = await Promise.allSettled([21, 22].map(amount => appendFinancialRecordsTo(journal, [{ ...charge, sourceRecordId: `fix-${amount}`, amount, supersedes: target }])));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect((await journal.read()).rows).toHaveLength(2);
    // The index holds even past the application check: a second row naming the same charge is not stored.
    const rows = (await journal.read()).rows; const stored = rows[1].record as Record<string, unknown>;
    expect(await journal.add([{ recordId: 'raw-duplicate', record: { ...stored, id: 'raw-duplicate', sourceRecordId: 'raw' }, observedAt: new Date() }])).toBe(0);
  });
});
