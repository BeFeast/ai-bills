import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { schema } from '../src/db/schema';
import { APP_ROLE, MIGRATIONS_FOLDER, ensureTenant, withTenant, type Db } from '../src/lib/db';
import { buildProductOverview } from '../src/lib/overview';
import { scheduleAnchor } from '../src/lib/renewals';
import { validateRecord } from '../src/lib/accounting';
import { RESEND_AFTER_MS, anchorOf, dbDecisionStore, decisionHolds, decisionSummaries, decisionTargets, latestDecision, linkExpiry, plan, renewalHistory, sameVersions, signLink, validateCollectorEvent, verifyLink, type RenewalEvent } from '../src/lib/decisions';
import type { AppConfig } from '../src/lib/config';

let pg: PGlite; let db: Db;
vi.mock('../src/lib/db', async importOriginal => ({ ...(await importOriginal<typeof import('../src/lib/db')>()), getDb: () => db }));
// The routes that need a signed-in person or an ingest token read it from here.
const current = vi.hoisted(() => ({ tenant: null as unknown }));
vi.mock('../src/lib/tenant', () => ({ requireTenant: async () => ({ tenant: current.tenant, forbidden: null }) }));
beforeAll(async () => { pg = new PGlite(); const owner = drizzle(pg, { schema }); await migrate(owner, { migrationsFolder: MIGRATIONS_FOLDER }); await pg.exec(`SET ROLE ${APP_ROLE}`); db = owner as unknown as Db; }, 60_000);
afterAll(async () => { await pg.close(); });

const SECRET = 'fixture-secret-fixture-secret-fixture-secret';
/** The account and billing facts of the `pro-a` fixture row, part of its schedule anchor. */
const PRO_A = { status: 'active', kind: 'subscription', provider: 'Fixture AI', plan: 'Pro', accountKeys: [] as string[], billingAccount: null };
const config = { server: { timezone: 'Asia/Jerusalem' }, subscriptions: [] } as unknown as AppConfig;
const TODAY = '2026-12-02';
const rows = [
  { id: 'pro-a', provider: 'Fixture AI', plan: 'Pro', status: 'active', amount: 200, currency: 'USD', period: 'month', renews_at: '2026-12-07', payment_method: 'Visa 1234' },
  { id: 'pro-b', provider: 'Fixture Code', plan: 'Plus', status: 'past_due', amount: 60, currency: 'USD', period: 'month', renews_at: '2026-12-05' },
  { id: 'later', provider: 'Fixture Late', plan: 'Team', status: 'active', amount: 30, currency: 'USD', period: 'month', renews_at: '2026-12-08' },
  { id: 'gone', provider: 'Fixture Gone', plan: 'Old', status: 'cancelled', amount: 10, currency: 'USD', period: 'month', renews_at: '2026-12-04' },
  { id: 'metered', provider: 'Fixture API', plan: 'Usage', status: 'active', kind: 'payg', renews_at: '2026-12-04' },
  { provider: 'Fixture Positional', plan: 'Pro', status: 'active', amount: 5, currency: 'USD', period: 'month', renews_at: '2026-12-04' },
];
const overview = (today = TODAY) => buildProductOverview(config, { subscriptions: rows }, today.slice(0, 7), {}, { routing: false }, { today });
const link = (claims: { s: string; p: string; c: string; n: string }) => `https://zecori.example/r/${claims.s}/${claims.c}/${claims.n}`;
let n = 0;
// Decisions, cards and their deliveries carry the schedule version they belong to (its anchor), as the routes and the
// collector record it.
const ANCHORS: Record<string, string | null> = Object.fromEntries(overview().subscriptions.map(value => [value.id, anchorOf(value)]));
const event = (value: Partial<RenewalEvent>): RenewalEvent => {
  const base: RenewalEvent = { id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`, subscriptionId: 'pro-a', period: '2026-12-07', kind: 'decision', choice: null, source: 'collector', actor: '', nonce: null, detail: {}, createdAt: `2026-12-0${Math.min(n, 9)}T00:00:00Z`, ...value };
  return ['decision', 'card_sent', 'card_delivered', 'reminder_sent', 'reminder_delivered'].includes(base.kind) && !('anchor' in base.detail) ? { ...base, detail: { ...base.detail, anchor: ANCHORS[base.subscriptionId] } } : base;
};

describe('signed links', () => {
  const claims = { v: 1 as const, t: 'tenant', s: 'pro-a', p: '2026-12-07', c: 'cancel' as const, n: 'nonce-nonce-nonce-1', e: linkExpiry('2026-12-07', 'Asia/Jerusalem') };
  it('verify the signed claims until the end of the charge date in the tenant timezone', () => {
    const token = signLink(claims, SECRET);
    // The link ends at the start of 8 December in Jerusalem (UTC+2): 22:00 UTC on the 7th, exclusive.
    expect(claims.e).toBe(Date.parse('2026-12-07T22:00:00Z') / 1000);
    expect(verifyLink(token, SECRET, Date.parse('2026-12-07T21:59:59.999Z'))).toEqual({ ok: true, claims });
    expect(verifyLink(token, SECRET, Date.parse('2026-12-07T22:00:00Z'))).toEqual({ ok: false, reason: 'expired' });
    expect(linkExpiry('2026-07-07', 'Asia/Jerusalem')).toBe(Date.parse('2026-07-07T21:00:00Z') / 1000);
    expect(linkExpiry('2026-12-07')).toBe(Date.parse('2026-12-08T00:00:00Z') / 1000);
  });
  it('refuse a tampered choice, another secret and junk', () => {
    const token = signLink(claims, SECRET);
    const [payload, signature] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...claims, c: 'keep' })).toString('base64url');
    expect(verifyLink(`${forged}.${signature}`, SECRET).ok).toBe(false);
    expect(verifyLink(token, 'another-secret-another-secret-another').ok).toBe(false);
    expect(verifyLink(`${payload}.x`, SECRET).ok).toBe(false);
    expect(verifyLink('nonsense', SECRET).ok).toBe(false);
  });
});

const NONCE = 'nonce-nonce-nonce-1';
const reserved = (value: Partial<RenewalEvent> = {}) => event({ kind: 'card_sent', detail: { nonce: NONCE }, ...value });
const delivered = (value: Partial<RenewalEvent> = {}) => event({ kind: 'card_delivered', detail: { chat_id: '1', message_id: 7 }, ...value });

describe('planning cards, reminders, defaults and actions', () => {
  it('sends one card per billable fixed plan within five days, none for metered, cancelled or position-id rows', () => {
    const result = plan(overview(), [], TODAY, link);
    expect(result.cards.map(card => [card.subscriptionId, card.kind, card.daysLeft, card.resend])).toEqual([['pro-a', 'card', 5, false], ['pro-b', 'card', 3, false]]);
    const card = result.cards[0];
    expect(card.buttons.map(button => button.choice)).toEqual(['keep', 'downgrade', 'cancel', 'move']);
    expect(new Set(card.buttons.map(button => button.url.split('/').at(-1)))).toEqual(new Set([card.nonce]));
    expect(card.lines.join('\n')).toContain('Visa 1234');
    expect(card.lines.join('\n')).toContain('$200.00 per month');
    expect(plan(overview(), [], TODAY, link, { decisionDays: 7 }).cards.map(value => value.subscriptionId)).toEqual(['pro-a', 'pro-b', 'later']);
  });
  it('sends no first card on the charge day itself, still cards from one to five days before', () => {
    const onTheDay = plan(overview('2026-12-07'), [], '2026-12-07', link);
    expect(onTheDay.cards.some(card => card.subscriptionId === 'pro-a' && card.kind === 'card')).toBe(false);
    expect(plan(overview('2026-12-06'), [], '2026-12-06', link).cards.find(card => card.subscriptionId === 'pro-a')).toMatchObject({ kind: 'card', daysLeft: 1 });
  });
  it('offers a reserved but undelivered card again with the same nonce, never a second one', () => {
    const again = plan(overview(), [reserved()], TODAY, link, { now: Date.parse('2026-12-31T00:00:00Z') }).cards.find(card => card.subscriptionId === 'pro-a');
    expect(again).toMatchObject({ kind: 'card', resend: true, attempt: 1, nonce: NONCE });
    expect(plan(overview(), [reserved(), delivered()], TODAY, link).cards.map(card => card.subscriptionId)).toEqual(['pro-b']);
  });
  it('reminds the day before with the card nonce, and stops once decided, acknowledging both messages', () => {
    const reminder = plan(overview('2026-12-06'), [reserved(), delivered()], '2026-12-06', link).cards.find(card => card.subscriptionId === 'pro-a');
    expect(reminder).toMatchObject({ kind: 'reminder', nonce: NONCE, daysLeft: 1, resend: false });
    const remindedEvents = [reserved(), delivered(), event({ kind: 'reminder_sent', detail: { nonce: NONCE } }), event({ kind: 'reminder_delivered', detail: { chat_id: '1', message_id: 9 } })];
    const decided = plan(overview('2026-12-06'), [...remindedEvents, event({ kind: 'decision', choice: 'keep', source: 'link' })], '2026-12-06', link);
    expect(decided.cards.some(card => card.subscriptionId === 'pro-a')).toBe(false);
    const decision = decided.acknowledgements[0]?.decisionId;
    expect(decided.acknowledgements).toEqual([7, 9].map(message_id => ({ subscriptionId: 'pro-a', period: '2026-12-07', choice: 'keep', source: 'link', decisionId: decision, message: { chat_id: '1', message_id } })));
    // Acknowledged per decision and message: a later decision shows on both messages again.
    const acked = [...remindedEvents, event({ kind: 'decision', choice: 'keep', source: 'link' })];
    const keep = acked.at(-1)!;
    const both = [...acked, event({ kind: 'acknowledged', detail: { decisionId: keep.id, chat_id: '1', message_id: 7 } }), event({ kind: 'acknowledged', detail: { decisionId: keep.id, chat_id: '1', message_id: 9 } })];
    expect(plan(overview('2026-12-06'), both, '2026-12-06', link).acknowledgements).toEqual([]);
    const changed = plan(overview('2026-12-06'), [...both, event({ kind: 'decision', choice: 'cancel', source: 'dashboard' })], '2026-12-06', link);
    expect(changed.acknowledgements.map(ack => [ack.choice, ack.message.message_id])).toEqual([['cancel', 7], ['cancel', 9]]);
  });
  it('records Keep by default once the local charge date passed, even when the card was never delivered', () => {
    const result = plan(overview('2026-12-08'), [reserved()], '2026-12-08', link);
    expect(result.defaults).toEqual([expect.objectContaining({ subscriptionId: 'pro-a', period: '2026-12-07', choice: 'keep', source: 'default' })]);
    expect(plan(overview('2026-12-07'), [reserved()], '2026-12-07', link).defaults).toEqual([]);
  });
  it('lets a person decision win over a default Keep recorded at the same time', () => {
    const defaultKeep = event({ choice: 'keep', source: 'default' }); const tap = event({ choice: 'cancel', source: 'link' }); const lateDefault = event({ choice: 'keep', source: 'default' });
    expect(plan(overview('2026-12-08'), [tap, lateDefault], '2026-12-08', link).actions.map(action => action.choice)).toEqual(['cancel']);
    expect(plan(overview('2026-12-08'), [defaultKeep], '2026-12-08', link).actions).toEqual([]);
  });
  it('executes Cancel at once and Move only after the charge date, until done; a started one is resumed', () => {
    const cancel = event({ subscriptionId: 'pro-b', period: '2026-12-05', choice: 'cancel', source: 'link' });
    const move = event({ choice: 'move', source: 'dashboard' });
    expect(plan(overview(), [cancel, move], TODAY, link).actions.map(action => [action.subscriptionId, action.choice, action.started])).toEqual([['pro-b', 'cancel', false]]);
    const started = event({ subscriptionId: 'pro-b', period: '2026-12-05', kind: 'execution', detail: { decisionId: cancel.id, state: 'started' } });
    const after = plan(overview('2026-12-08'), [cancel, move, started], '2026-12-08', link);
    expect(after.actions.map(action => [action.subscriptionId, action.choice, action.periodEnded, action.started])).toEqual([['pro-b', 'cancel', true, true], ['pro-a', 'move', true, false]]);
    const done = event({ subscriptionId: 'pro-b', period: '2026-12-05', kind: 'execution', detail: { decisionId: cancel.id, state: 'done' } });
    expect(plan(overview('2026-12-08'), [cancel, move, started, done], '2026-12-08', link).actions.map(action => action.choice)).toEqual(['move']);
  });
  it('never executes a decision made before the recorded renewal date was changed, even by a whole period', () => {
    const shifted = rows.map(row => row.id === 'pro-a' ? { ...row, renews_at: '2027-01-07' } : row);
    const data = buildProductOverview(config, { subscriptions: shifted }, '2026-12', {}, { routing: false }, { today: '2026-12-08' });
    expect(plan(data, [event({ choice: 'move', source: 'link' })], '2026-12-08', link).actions).toEqual([]);
  });
  it('sends a new card with a new nonce once the schedule version changed, and keeps no old reminder going', () => {
    const old = { anchor: '2026-12-07@old' };
    const events = [event({ kind: 'card_sent', detail: { nonce: NONCE, ...old } }), event({ kind: 'card_delivered', detail: { chat_id: '1', message_id: 7, ...old } })];
    const card = plan(overview(), events, TODAY, link).cards.find(value => value.subscriptionId === 'pro-a');
    expect(card).toMatchObject({ kind: 'card', resend: false, anchor: ANCHORS['pro-a'] });
    expect(card?.nonce).not.toBe(NONCE);
    // A decision made on the old card does not hold for the new schedule version.
    const answered = plan(overview(), [...events, event({ kind: 'decision', choice: 'cancel', source: 'link', detail: old })], TODAY, link);
    expect(answered.cards.some(value => value.subscriptionId === 'pro-a')).toBe(true);
    expect(answered.actions).toEqual([]);
  });
  it('never executes a decision whose date is no longer the subscription\'s', () => {
    const move = event({ choice: 'move', source: 'link', period: '2026-11-30' });
    expect(plan(overview('2026-12-08'), [move], '2026-12-08', link).actions).toEqual([]);
  });
  it('keeps a Move for a date the schedule rolled past after charges confirmed it', () => {
    const rolled = [{ id: 'roll', provider: 'Fixture Roll', plan: 'Pro', status: 'active', amount: 20, currency: 'USD', period: 'month', renews_at: '2026-11-07' }];
    const charge = (id: string, date: string) => validateRecord({ sourceId: 'manual', sourceRecordId: id, accountId: 'f', provider: 'f', kind: 'charge', subscriptionId: 'roll', amount: 20, currency: 'USD', date, evidence: 'receipt' });
    const data = buildProductOverview(config, { subscriptions: rolled }, '2026-12', {}, { routing: false }, { today: '2026-12-08', charges: [charge('a', '2026-11-07'), charge('b', '2026-12-07')] });
    expect(data.subscriptions[0].renewal?.nextRenewsAt).toBe('2027-01-07');
    const move = event({ subscriptionId: 'roll', period: '2026-12-07', choice: 'move', source: 'link', detail: { anchor: anchorOf(data.subscriptions[0]) } });
    expect(plan(data, [move], '2026-12-08', link).actions.map(action => action.choice)).toEqual(['move']);
  });
  it('names the account on every card', () => {
    expect(plan(overview(), [], TODAY, link).cards[0].lines[0]).toMatch(/^Account: /);
  });
  it('a date set back to its earlier value does not revive a decision, and a stale decision does not suppress the card', () => {
    const edited = buildProductOverview(config, { subscriptions: rows }, '2026-12', { 'pro-a': { renewsAt: '2026-12-07', updatedAt: '2026-12-01T10:00:00Z' } }, { routing: false }, { today: TODAY });
    const move = event({ choice: 'move', source: 'link' });  // anchored to the inventory version, before the edit
    expect(plan(edited, [move], TODAY, link).cards.map(card => card.subscriptionId)).toContain('pro-a');
    const later = buildProductOverview(config, { subscriptions: rows }, '2026-12', { 'pro-a': { renewsAt: '2026-12-07', updatedAt: '2026-12-01T10:00:00Z' } }, { routing: false }, { today: '2026-12-08' });
    expect(plan(later, [move], '2026-12-08', link).actions).toEqual([]);
  });
  it('lets the latest person decision of a period win', () => {
    const first = event({ choice: 'cancel', source: 'link' }); const second = event({ choice: 'keep', source: 'dashboard' });
    expect(plan(overview(), [first, second], TODAY, link).actions).toEqual([]);
  });
  it('cards instance-configured rows only for the default tenant', () => {
    const configured = { ...config, subscriptions: [{ id: 'shared', provider: 'Fixture Shared', plan: 'Pro', status: 'active', amount: 9, currency: 'USD', period: 'month', renews_at: '2026-12-04' }] } as unknown as AppConfig;
    const data = buildProductOverview(configured, { subscriptions: [] }, '2026-12', {}, { routing: false }, { today: TODAY });
    expect(plan(data, [], TODAY, link).cards).toEqual([]);
    expect(plan(data, [], TODAY, link, { includeConfigured: true }).cards.map(card => card.subscriptionId)).toEqual(['shared']);
  });
});

describe('collector events', () => {
  it('accepts reservations with a nonce, deliveries with a message and executions with a state', () => {
    expect(validateCollectorEvent({ kind: 'card_sent', subscriptionId: 'pro-a', period: '2026-12-07', detail: { nonce: NONCE } })).toMatchObject({ kind: 'card_sent', nonce: null });
    expect(validateCollectorEvent({ kind: 'card_delivered', subscriptionId: 'pro-a', period: '2026-12-07', detail: { chat_id: '1', message_id: 3 } })).toMatchObject({ kind: 'card_delivered' });
    expect(validateCollectorEvent({ kind: 'execution', subscriptionId: 'pro-a', period: '2026-12-07', detail: { decisionId: '00000000-0000-4000-8000-000000000001', state: 'started', anchor: '2026-12-07@x' } })).toMatchObject({ nonce: 'exec:00000000-0000-4000-8000-000000000001' });
    expect(validateCollectorEvent({ kind: 'execution', subscriptionId: 'pro-a', period: '2026-12-07', detail: { decisionId: '00000000-0000-4000-8000-000000000001', state: 'done' } })).toMatchObject({ nonce: 'done:00000000-0000-4000-8000-000000000001' });
    for (const bad of [{ kind: 'decision' }, { kind: 'card_sent', detail: {} }, { kind: 'card_delivered', detail: { chat_id: '1' } }, { kind: 'execution', detail: { decisionId: '00000000-0000-4000-8000-000000000001' } }, { kind: 'card_sent', period: 'soon', detail: { nonce: NONCE } }])
      expect(() => validateCollectorEvent({ subscriptionId: 'pro-a', period: '2026-12-07', ...bad })).toThrow();
  });
});

describe('renewal_events in the database', () => {
  it('refuses a checked write when a snapshot or an edit landed after the versions were read', async () => {
    const tenant = await ensureTenant(db, 'decisions-versions');
    const store = dbDecisionStore(db, tenant.id);
    const seen = await store.versions('pro-a');
    await withTenant(db, tenant.id, tx => tx.insert(schema.snapshots).values({ tenantId: tenant.id, generatedAt: new Date(), bytes: 2, body: {} }));
    const decision = { subscriptionId: 'pro-a', period: '2026-12-07', kind: 'decision' as const, choice: 'cancel' as const, source: 'link' as const, actor: 'telegram', nonce: 'nonce-versions-0001', detail: { anchor: ANCHORS['pro-a'] } };
    expect(await store.addChecked(decision, (_events, now) => sameVersions(seen, now))).toEqual({ allowed: false, event: null });
    const fresh = await store.versions('pro-a');
    expect((await store.addChecked(decision, (_events, now) => sameVersions(fresh, now))).allowed).toBe(true);
  });
  it('is append-only, single-use per nonce, once per card and isolated per tenant', async () => {
    const tenant = await ensureTenant(db, 'decisions-a'); const other = await ensureTenant(db, 'decisions-b');
    const store = dbDecisionStore(db, tenant.id);
    const decision = { subscriptionId: 'pro-a', period: '2026-12-07', kind: 'decision' as const, choice: 'cancel' as const, source: 'link' as const, actor: 'telegram', nonce: 'nonce-nonce-nonce-9', detail: {} };
    expect(await store.add(decision)).not.toBeNull();
    // The card's other buttons share the nonce: a second press records nothing.
    expect(await store.add({ ...decision, choice: 'keep' })).toBeNull();
    const card = { subscriptionId: 'pro-a', period: '2026-12-07', kind: 'card_sent' as const, choice: null, source: 'collector' as const, actor: 'collector', nonce: null, detail: { nonce: 'x' } };
    expect(await store.add(card)).not.toBeNull();
    expect(await store.add(card)).toBeNull();
    await expect(withTenant(db, tenant.id, tx => tx.execute(sql`update renewal_events set choice = 'keep'`))).rejects.toThrow();
    await expect(withTenant(db, tenant.id, tx => tx.execute(sql`delete from renewal_events`))).rejects.toThrow();
    expect((await store.read()).map(row => row.kind)).toEqual(['decision', 'card_sent']);
    expect(await dbDecisionStore(db, other.id).read()).toEqual([]);
    // A decision without a choice is refused by the table itself.
    await expect(store.add({ ...decision, nonce: null, choice: null as never })).rejects.toThrow();
  });
});

describe('confirmation link route', () => {
  it('records on POST only, once, and sends used or forged links to the dashboard', async () => {
    process.env.AI_BILLS_DECISION_SECRET = SECRET; process.env.AI_BILLS_PUBLIC_ORIGIN = 'https://zecori.example';
    const { resetConfigCache } = await import('../src/lib/config');
    process.env.AI_BILLS_CONFIG = new URL('./fixtures/accounts.toml', import.meta.url).pathname; resetConfigCache();
    const tenant = await ensureTenant(db, 'decisions-link');
    // The tenant's snapshot carries the subscription: the link's date must be its current renewal date.
    const { storeSnapshot } = await import('../src/lib/snapshot-store');
    await storeSnapshot(db, tenant.id, JSON.stringify({ generated: '2026-12-02T08:00:00Z', subscriptions: [{ id: 'pro-a', provider: 'Fixture AI', plan: 'Pro', status: 'active', amount: 200, currency: 'USD', period: 'month', renews_at: '2099-01-07' }] }), '2026-12-02T08:00:00Z');
    const stale = signLink({ v: 1, t: tenant.id, s: 'pro-a', p: '2099-01-07', c: 'move', n: 'nonce-stale-stale-st', e: linkExpiry('2099-01-07'), a: '2098-12-07@' }, SECRET);
    const route0 = await import('../src/app/r/[link]/route');
    expect((await route0.POST(new Request(`https://zecori.example/r/${stale}`, { method: 'POST' }), { params: Promise.resolve({ link: stale }) })).status).toBe(303);
    const anchor = scheduleAnchor({ ...PRO_A, renewsAt: '2099-01-07', period: 'month', amount: 200, currency: 'USD', endsAt: null, scheduleVersion: null })!;
    const token = signLink({ v: 1, t: tenant.id, s: 'pro-a', p: '2099-01-07', c: 'cancel', n: 'nonce-link-link-link', e: linkExpiry('2099-01-07'), a: anchor }, SECRET);
    await dbDecisionStore(db, tenant.id).add({ subscriptionId: 'pro-a', period: '2099-01-07', kind: 'card_sent', choice: null, source: 'collector', actor: 'collector', nonce: null, detail: { nonce: 'nonce-link-link-link', anchor } });
    const route = await import('../src/app/r/[link]/route');
    const params = { params: Promise.resolve({ link: token }) };
    const shown = await route.GET(new Request(`https://zecori.example/r/${token}`), params);
    expect(shown.status).toBe(200);
    expect(await shown.text()).toContain('method="post"');
    expect((await dbDecisionStore(db, tenant.id).read()).filter(row => row.kind === 'decision')).toEqual([]);
    const posted = await route.POST(new Request(`https://zecori.example/r/${token}`, { method: 'POST' }), params);
    expect(posted.status).toBe(200);
    expect(await posted.text()).toContain('Cancel: recorded');
    expect((await dbDecisionStore(db, tenant.id).read()).filter(row => row.kind === 'decision').map(row => [row.choice, row.source])).toEqual([['cancel', 'link']]);
    const again = await route.POST(new Request(`https://zecori.example/r/${token}`, { method: 'POST' }), params);
    expect([again.status, again.headers.get('location')]).toEqual([303, 'https://zecori.example/?view=subscriptions']);
    const forged = await route.POST(new Request('https://zecori.example/r/x', { method: 'POST' }), { params: Promise.resolve({ link: `${token.split('.')[0]}.${'A'.repeat(43)}` }) });
    expect(forged.status).toBe(303);
    expect((await dbDecisionStore(db, tenant.id).read()).filter(row => row.kind === 'decision')).toHaveLength(1);
  });
});

describe('review round 7', () => {
  const sub = (overrides: Record<string, unknown> = {}) => ({ id: 'plan-x', provider: 'Fixture Round', plan: 'Pro', status: 'active', amount: 20, currency: 'USD', period: 'month', renews_at: '2026-12-07', ...overrides });
  const build = (row: Record<string, unknown>, today: string, overrides = {}, charges: ReturnType<typeof validateRecord>[] = []) =>
    buildProductOverview(config, { subscriptions: [row] }, today.slice(0, 7), overrides, { routing: false }, { today, charges });

  it('1: a new inventory billing period under a saved date edit is a new schedule version', () => {
    const edit = { 'plan-x': { renewsAt: '2026-12-07', updatedAt: '2026-12-01T10:00:00Z' } };
    const monthly = build(sub({ observed_at: '2026-11-01' }), TODAY, edit).subscriptions[0];
    const yearly = build(sub({ period: 'year', observed_at: '2026-12-02' }), TODAY, edit).subscriptions[0];
    expect(anchorOf(yearly)).not.toBe(anchorOf(monthly));
    // The same inventory version too: any schedule field that changes, from any source, changes the anchor.
    expect(anchorOf(build(sub({ period: 'year' }), TODAY).subscriptions[0])).not.toBe(anchorOf(build(sub(), TODAY).subscriptions[0]));
    expect(anchorOf(build(sub({ amount: 200 }), TODAY).subscriptions[0])).not.toBe(anchorOf(build(sub(), TODAY).subscriptions[0]));
    // A Cancel made on the monthly card is not executed for the yearly plan.
    const cancel = event({ subscriptionId: 'plan-x', choice: 'cancel', source: 'link', detail: { anchor: anchorOf(monthly) } });
    const after = build(sub({ period: 'year', observed_at: '2026-12-02' }), TODAY, edit);
    expect(plan(after, [cancel], TODAY, link).actions).toEqual([]);
    expect(plan(build(sub({ observed_at: '2026-11-01' }), TODAY, edit), [cancel], TODAY, link).actions.map(action => action.choice)).toEqual(['cancel']);
  });

  it('3: a decision for a period only a charge made reachable stops holding once that charge is gone', () => {
    const charge = (id: string, date: string) => validateRecord({ sourceId: 'manual', sourceRecordId: id, accountId: 'f', provider: 'f', kind: 'charge', subscriptionId: 'plan-x', amount: 20, currency: 'USD', date, evidence: 'receipt' });
    const row = sub({ renews_at: '2026-11-07' });
    const confirmed = build(row, '2026-12-10', {}, [charge('nov', '2026-11-07'), charge('dec', '2026-12-07')]);
    expect(confirmed.subscriptions[0].renewal?.nextRenewsAt).toBe('2027-01-07');
    const cancel = event({ subscriptionId: 'plan-x', period: '2027-01-07', choice: 'cancel', source: 'link', detail: { anchor: anchorOf(confirmed.subscriptions[0]) } });
    expect(plan(confirmed, [cancel], '2026-12-10', link).actions.map(action => action.choice)).toEqual(['cancel']);
    // The December charge corrected away: December is unconfirmed again, January is not the next renewal any more.
    const corrected = build(row, '2026-12-10', {}, [charge('nov', '2026-11-07')]);
    expect(corrected.subscriptions[0].renewal).toMatchObject({ state: 'not_confirmed', nextRenewsAt: '2026-12-07' });
    expect(decisionHolds(corrected.subscriptions[0], '2027-01-07', anchorOf(corrected.subscriptions[0]))).toBe(false);
    expect(plan(corrected, [cancel], '2026-12-10', link).actions).toEqual([]);
  });

  it('7: an undelivered card is offered again only after the resend delay, as a numbered attempt that is unique', async () => {
    const card = reserved({ createdAt: '2026-12-02T08:00:00.000Z' });
    const at = (iso: string) => plan(overview(), [card], TODAY, link, { now: Date.parse(iso) }).cards.find(value => value.subscriptionId === 'pro-a');
    expect(at('2026-12-02T08:00:30Z')).toBeUndefined();
    expect(at(new Date(Date.parse('2026-12-02T08:00:00Z') + RESEND_AFTER_MS).toISOString())).toMatchObject({ resend: true, attempt: 1, nonce: NONCE });
    const first = event({ kind: 'resend', detail: { nonce: NONCE, of: 'card', attempt: 1 }, createdAt: '2026-12-02T09:00:00.000Z' });
    first.detail.anchor = ANCHORS['pro-a'];
    expect(plan(overview(), [card, first], TODAY, link, { now: Date.parse('2026-12-02T09:01:00Z') }).cards.some(value => value.subscriptionId === 'pro-a')).toBe(false);
    expect(plan(overview(), [card, first], TODAY, link, { now: Date.parse('2026-12-02T10:00:00Z') }).cards.find(value => value.subscriptionId === 'pro-a')).toMatchObject({ attempt: 2 });
    // Two passes reserving the same attempt: the database takes one.
    const tenant = await ensureTenant(db, 'decisions-resend');
    const store = dbDecisionStore(db, tenant.id);
    const attempt = validateCollectorEvent({ kind: 'resend', subscriptionId: 'pro-a', period: '2026-12-07', detail: { nonce: NONCE, of: 'card', attempt: 1, anchor: ANCHORS['pro-a'] } });
    expect(attempt.nonce).toBe(`resend:card:${NONCE}:1`);
    expect(await store.add(attempt)).not.toBeNull();
    expect(await store.add(attempt)).toBeNull();
  });

  it('8: only the current schedule version\'s card gets the default Keep, once', () => {
    const old = reserved({ detail: { nonce: 'nonce-old-old-old-old', anchor: '2026-12-07@old' }, createdAt: '2026-12-01T00:00:00.000Z' });
    const live = reserved({ detail: { nonce: NONCE }, createdAt: '2026-12-03T00:00:00.000Z' });
    const result = plan(overview('2026-12-08'), [old, live], '2026-12-08', link);
    expect(result.defaults.map(row => row.detail.anchor)).toEqual([ANCHORS['pro-a']]);
    const recorded = { ...result.defaults[0], id: '00000000-0000-4000-8000-0000000000d1', createdAt: '2026-12-08T00:00:00.000Z' };
    expect(plan(overview('2026-12-08'), [old, live, recorded], '2026-12-08', link).defaults).toEqual([]);
  });
});

describe('review round 7: routes and stores', () => {
  const env = async () => {
    process.env.AI_BILLS_DECISION_SECRET = SECRET; process.env.AI_BILLS_PUBLIC_ORIGIN = 'https://zecori.example';
    process.env.AI_BILLS_CONFIG = new URL('./fixtures/accounts.toml', import.meta.url).pathname;
    (await import('../src/lib/config')).resetConfigCache();
  };
  const row = { id: 'pro-a', provider: 'Fixture AI', plan: 'Pro', status: 'active', amount: 200, currency: 'USD', period: 'month', renews_at: '2099-01-07' };
  const anchorFor = (overrides: { period?: string; scheduleVersion?: string | null } = {}) => scheduleAnchor({ ...PRO_A, renewsAt: '2099-01-07', period: 'month', amount: 200, currency: 'USD', endsAt: null, scheduleVersion: null, ...overrides })!;
  const snapshotFor = async (tenantId: string, body: Record<string, unknown>) => (await import('../src/lib/snapshot-store')).storeSnapshot(db, tenantId, JSON.stringify(body), '2026-12-02T08:00:00Z');

  it('2: the dashboard decides only on the schedule it showed', async () => {
    await env();
    const tenant = await ensureTenant(db, 'decisions-dashboard');
    await snapshotFor(tenant.id, { subscriptions: [row] });
    current.tenant = { id: tenant.id, slug: tenant.slug, role: 'owner', userId: 'user', email: null, access: 'session' };
    const shown = anchorFor();
    // Another tab makes it yearly on the same date.
    const { dbOverridesStore } = await import('../src/lib/storage');
    await dbOverridesStore(db, tenant.id).write('pro-a', { period: 'year', renewsAt: '2099-01-07', updatedAt: '2026-12-02T09:00:00.000Z' });
    const route = await import('../src/app/api/renewals/route');
    const post = (body: Record<string, unknown>) => route.POST(new Request('https://zecori.example/api/renewals', { method: 'POST', body: JSON.stringify({ subscriptionId: 'pro-a', period: '2099-01-07', choice: 'cancel', ...body }) }));
    expect((await post({})).status).toBe(400);
    expect((await post({ anchor: shown })).status).toBe(409);
    expect(await dbDecisionStore(db, tenant.id).read()).toEqual([]);
    const yearly = anchorFor({ period: 'year', scheduleVersion: '2026-12-02T09:00:00.000Z|' });
    const ok = await post({ anchor: yearly });
    expect(ok.status).toBe(200);
    expect((await dbDecisionStore(db, tenant.id).read()).map(event => event.detail.anchor)).toEqual([yearly]);
  });

  it('4: an execution start for a schedule changed since the plan is refused', async () => {
    await env();
    const tenant = await ensureTenant(db, 'decisions-execution');
    await snapshotFor(tenant.id, { subscriptions: [row] });
    current.tenant = { id: tenant.id, slug: tenant.slug, role: 'owner', userId: null, email: null, access: 'ingest' };
    const store = dbDecisionStore(db, tenant.id);
    const decision = await store.add({ subscriptionId: 'pro-a', period: '2099-01-07', kind: 'decision', choice: 'cancel', source: 'link', actor: 'telegram', nonce: 'nonce-exec-exec-exec', detail: { anchor: anchorFor() } });
    const route = await import('../src/app/api/renewals/events/route');
    const start = (anchor?: string) => route.POST(new Request('https://zecori.example/api/renewals/events', { method: 'POST', body: JSON.stringify({ kind: 'execution', subscriptionId: 'pro-a', period: '2099-01-07', detail: { decisionId: decision!.id, state: 'started', ...(anchor ? { anchor } : {}) } }) }));
    expect((await start()).status).toBe(400);
    expect((await start('2099-01-07@older')).status).toBe(409);
    expect((await start(anchorFor())).status).toBe(200);
  });

  it('4: storing a snapshot takes the tenant\'s schedule lock', async () => {
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect(); const executed: string[] = [];
    const wrap = <T extends object>(target: T, onExecute?: boolean): T => new Proxy(target, { get(object, key) {
      const value = Reflect.get(object, key);
      if (key === 'transaction') return (fn: (tx: unknown) => unknown) => (value as (f: (tx: object) => unknown) => unknown).call(object, tx => fn(wrap(tx, true)));
      if (onExecute && key === 'execute') return (query: Parameters<typeof dialect.sqlToQuery>[0]) => { const compiled = dialect.sqlToQuery(query); executed.push(`${compiled.sql} ${compiled.params.join(' ')}`); return (value as (q: unknown) => unknown).call(object, query); };
      return typeof value === 'function' ? value.bind(object) : value;
    } });
    const tenant = await ensureTenant(db, 'decisions-ingest-lock');
    const { storeSnapshot } = await import('../src/lib/snapshot-store');
    await storeSnapshot(wrap(db), tenant.id, '{}', '2026-12-02T08:00:00Z');
    expect(executed.some(query => query.includes('pg_advisory_xact_lock(') && query.includes(`renewal-schedules|${tenant.id}`))).toBe(true);
  });

  it('5: the link page records nothing until Confirm is tapped, and a link of an unreserved card is dead', async () => {
    await env();
    const tenant = await ensureTenant(db, 'decisions-confirm');
    await snapshotFor(tenant.id, { subscriptions: [row] });
    const token = signLink({ v: 1, t: tenant.id, s: 'pro-a', p: '2099-01-07', c: 'cancel', n: 'nonce-confirm-confirm', e: linkExpiry('2099-01-07'), a: anchorFor() }, SECRET);
    const route = await import('../src/app/r/[link]/route');
    const params = { params: Promise.resolve({ link: token }) };
    // Never reserved (a plan answer that was not sent): no Confirm page, and nothing is recorded.
    expect((await route.GET(new Request(`https://zecori.example/r/${token}`), params)).status).toBe(303);
    expect((await route.POST(new Request(`https://zecori.example/r/${token}`, { method: 'POST' }), params)).status).toBe(303);
    expect(await dbDecisionStore(db, tenant.id).read()).toEqual([]);
    await dbDecisionStore(db, tenant.id).add({ subscriptionId: 'pro-a', period: '2099-01-07', kind: 'card_sent', choice: null, source: 'collector', actor: 'collector', nonce: null, detail: { nonce: 'nonce-confirm-confirm', anchor: anchorFor() } });
    const page = await (await route.GET(new Request(`https://zecori.example/r/${token}`), params)).text();
    expect(page).not.toContain('<script');
    expect(page).toContain('Confirm Cancel');
    expect((await dbDecisionStore(db, tenant.id).read()).filter(row => row.kind === 'decision')).toEqual([]);
  });

  it('5: a dry-run plan carries no links', async () => {
    await env();
    const tenant = await ensureTenant(db, 'decisions-plan-dry');
    const { localDate } = await import('../src/lib/renewals');
    const soon = new Date(Date.parse(`${localDate('Asia/Jerusalem')}T12:00:00Z`) + 2 * 86_400_000).toISOString().slice(0, 10);
    await snapshotFor(tenant.id, { subscriptions: [{ ...row, renews_at: soon }] });
    current.tenant = { id: tenant.id, slug: tenant.slug, role: 'owner', userId: null, email: null, access: 'ingest' };
    const route = await import('../src/app/api/renewals/plan/route');
    const answer = await (await route.POST(new Request('https://zecori.example/api/renewals/plan?dry_run=1', { method: 'POST' }))).json();
    expect(answer.cards.length).toBe(1);
    expect(answer.cards[0].buttons.map((button: { url: string }) => button.url)).toEqual(['', '', '', '']);
  });

  it('5b: a card carries the quota use over its billing period from the stored quota history', async () => {
    await env();
    const tenant = await ensureTenant(db, 'decisions-plan-quota');
    const { localDate } = await import('../src/lib/renewals');
    const { defaultTenantSlug } = await import('../src/lib/db');
    const { storeSnapshot } = await import('../src/lib/snapshot-store');
    const soon = new Date(Date.parse(`${localDate('Asia/Jerusalem')}T12:00:00Z`) + 2 * 86_400_000).toISOString().slice(0, 10);
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const subscriptions = [{ ...row, renews_at: soon, account_keys: ['claude-personal'], payment_method: 'Visa 0000' }];
    // Two collector passes, each with the account's newest quota observation; another account's observation is not this plan's.
    await storeSnapshot(db, tenant.id, JSON.stringify({ subscriptions, claude_usage: { 'claude-personal': { ok: true, fetched_at: ago(3), data: { seven_day: { utilization: 80 } } }, 'claude-work': { ok: true, fetched_at: ago(3), data: { seven_day: { utilization: 99 } } } } }), ago(3));
    await storeSnapshot(db, tenant.id, JSON.stringify({ subscriptions, claude_usage: { 'claude-personal': { ok: true, fetched_at: ago(1), data: { seven_day: { utilization: 40 } } } } }), ago(1));
    current.tenant = { id: tenant.id, slug: defaultTenantSlug(), role: 'owner', userId: null, email: null, access: 'ingest' };
    const route = await import('../src/app/api/renewals/plan/route');
    const answer = await (await route.POST(new Request('https://zecori.example/api/renewals/plan?dry_run=1', { method: 'POST' }))).json();
    const card = answer.cards.find((value: { subscriptionId: string }) => value.subscriptionId === 'pro-a');
    expect(card.lines).toContain('Payment card: Visa 0000');
    expect(card.lines).toContain('Last charge: unknown');
    const { addPeriods } = await import('../src/lib/renewals');
    expect(card.lines).toContain(`Quota use since ${addPeriods(soon, 'month', -1)}: weekly limit peak 80%, latest 40% (${ago(1).slice(0, 10)})`);
  });

  it('6: another tenant\'s account keys never resolve to the instance configuration\'s emails', async () => {
    await env();
    const tenant = await ensureTenant(db, 'decisions-other-tenant');
    await snapshotFor(tenant.id, { subscriptions: [{ ...row, account_keys: ['claude-personal'] }] });
    const { productOverview } = await import('../src/lib/overview');
    const { loadConfig } = await import('../src/lib/config');
    const other = (await productOverview(loadConfig(), { id: tenant.id, slug: tenant.slug })).subscriptions.find(value => value.id === 'pro-a');
    expect(other?.label).toBe('Fixture AI · email not recorded');
    // The owner of the configuration still sees its own account names.
    const { defaultTenantSlug } = await import('../src/lib/db');
    const owner = (await productOverview(loadConfig(), { id: tenant.id, slug: defaultTenantSlug() })).subscriptions.find(value => value.id === 'pro-a');
    expect(owner?.label).toBe('claude-personal@example.com');
  });
});

describe('review round 8', () => {
  const env = async (extra = '') => {
    process.env.AI_BILLS_DECISION_SECRET = SECRET; process.env.AI_BILLS_PUBLIC_ORIGIN = 'https://zecori.example';
    const { mkdtempSync, readFileSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
    const file = join(mkdtempSync(join(tmpdir(), 'zecori-renewals-')), 'config.toml');
    writeFileSync(file, `${readFileSync(new URL('./fixtures/accounts.toml', import.meta.url), 'utf8')}\n${extra}`);
    process.env.AI_BILLS_CONFIG = file;
    (await import('../src/lib/config')).resetConfigCache();
  };
  const row = { id: 'pro-a', provider: 'Fixture AI', plan: 'Pro', status: 'active', amount: 200, currency: 'USD', period: 'month', renews_at: '2099-01-07' };
  const anchor = (overrides: Record<string, unknown> = {}) => scheduleAnchor({ ...PRO_A, renewsAt: '2099-01-07', period: 'month', amount: 200, currency: 'USD', endsAt: null, scheduleVersion: null, ...overrides })!;
  const snapshotFor = async (tenantId: string, body: Record<string, unknown>) => (await import('../src/lib/snapshot-store')).storeSnapshot(db, tenantId, JSON.stringify(body), new Date().toISOString());
  const ingest = (tenant: { id: string; slug: string }) => { current.tenant = { id: tenant.id, slug: tenant.slug, role: 'owner', userId: null, email: null, access: 'ingest' }; };
  const post = async (body: Record<string, unknown>) => (await import('../src/app/api/renewals/events/route')).POST(new Request('https://zecori.example/api/renewals/events', { method: 'POST', body: JSON.stringify({ subscriptionId: 'pro-a', period: '2099-01-07', ...body }) }));
  const decide = (tenantId: string, choice: 'keep' | 'cancel' | 'move', nonce: string | null = null, detail: Record<string, unknown> = { anchor: anchor() }) =>
    dbDecisionStore(db, tenantId).add({ subscriptionId: 'pro-a', period: '2099-01-07', kind: 'decision', choice, source: 'dashboard', actor: 'owner', nonce, detail });

  it('1: the agent\'s start after the collector opened its task is allowed; only `done` closes the decision', async () => {
    await env();
    const tenant = await ensureTenant(db, 'round8-task'); await snapshotFor(tenant.id, { subscriptions: [row] }); ingest(tenant);
    const decision = await decide(tenant.id, 'cancel');
    const step = (detail: Record<string, unknown>) => post({ kind: 'execution', detail: { decisionId: decision!.id, ...detail } });
    expect((await step({ state: 'started', anchor: anchor() })).status).toBe(200);
    expect((await step({ state: 'task_created', choice: 'cancel' })).status).toBe(200);
    // The agent re-asks right before acting on the provider: allowed, the task is not the execution.
    const agent = await step({ state: 'started', anchor: anchor() });
    expect([agent.status, (await agent.json()).allowed]).toEqual([200, true]);
    expect((await step({ state: 'done', result: 'cancelled' })).status).toBe(200);
    expect((await step({ state: 'started', anchor: anchor() })).status).toBe(409);
    // The planner hands it over once: no action after `task_created`.
    const events = await dbDecisionStore(db, tenant.id).read();
    const data = buildProductOverview(config, { subscriptions: [row] }, '2026-12', {}, { routing: false }, { today: TODAY });
    expect(plan(data, events.filter(event => event.detail.state !== 'done'), TODAY, link).actions).toEqual([]);
  });

  it('2: the decision inserted last wins even when its transaction started first', async () => {
    const tenant = await ensureTenant(db, 'round8-order');
    // Keep's transaction began first (older created_at) but waited for the lock and inserted after Cancel.
    const insert = (choice: 'keep' | 'cancel', at: string) => withTenant(db, tenant.id, tx => tx.insert(schema.renewalEvents).values({ tenantId: tenant.id, subscriptionId: 'pro-a', period: '2099-01-07', kind: 'decision', choice, source: 'dashboard', actor: 'owner', detail: {}, createdAt: new Date(at) }));
    await insert('cancel', '2026-12-04T10:00:00.002Z');
    await insert('keep', '2026-12-04T10:00:00.001Z');
    const events = await dbDecisionStore(db, tenant.id).read();
    expect(latestDecision(events, 'pro-a', '2099-01-07')?.choice).toBe('keep');
  });

  it('3: a journal record between the overview read and the write refuses it, and journal writes take the schedule lock', async () => {
    const tenant = await ensureTenant(db, 'round8-journal');
    const store = dbDecisionStore(db, tenant.id);
    const seen = await store.versions('pro-a');
    const { dbJournalStore } = await import('../src/lib/storage');
    const charge = validateRecord({ sourceId: 'manual', sourceRecordId: 'round8', accountId: 'f', provider: 'f', kind: 'charge', subscriptionId: 'pro-a', amount: 200, currency: 'USD', date: '2026-12-01', evidence: 'receipt' });
    await dbJournalStore(db, tenant.id).add([{ recordId: charge.id, record: charge, observedAt: new Date() }]);
    const decision = { subscriptionId: 'pro-a', period: '2099-01-07', kind: 'decision' as const, choice: 'cancel' as const, source: 'dashboard' as const, actor: 'owner', nonce: null, detail: { anchor: anchor() } };
    expect(await store.addChecked(decision, (_events, now) => sameVersions(seen, now))).toEqual({ allowed: false, event: null });
    const { PgDialect } = await import('drizzle-orm/pg-core');
    const dialect = new PgDialect(); const executed: string[] = [];
    const wrap = <T extends object>(target: T, onExecute?: boolean): T => new Proxy(target, { get(object, key) {
      const value = Reflect.get(object, key);
      if (key === 'transaction') return (fn: (tx: unknown) => unknown) => (value as (f: (tx: object) => unknown) => unknown).call(object, tx => fn(wrap(tx, true)));
      if (onExecute && key === 'execute') return (query: Parameters<typeof dialect.sqlToQuery>[0]) => { const compiled = dialect.sqlToQuery(query); executed.push(`${compiled.sql} ${compiled.params.join(' ')}`); return (value as (q: unknown) => unknown).call(object, query); };
      return typeof value === 'function' ? value.bind(object) : value;
    } });
    const second = validateRecord({ sourceId: 'manual', sourceRecordId: 'round8-b', accountId: 'f', provider: 'f', kind: 'charge', subscriptionId: 'pro-a', amount: 200, currency: 'USD', date: '2026-11-01', evidence: 'receipt' });
    await dbJournalStore(wrap(db), tenant.id).add([{ recordId: second.id, record: second, observedAt: new Date() }]);
    expect(executed.some(query => query.includes('pg_advisory_xact_lock(') && query.includes(`renewal-schedules|${tenant.id}`))).toBe(true);
  });

  it('4: a cancelled status or another account on the same date and price ends the decision', () => {
    const build = (value: Record<string, unknown>) => buildProductOverview(config, { subscriptions: [value] }, '2026-12', {}, { routing: false }, { today: '2026-12-08' });
    const base = { ...row, renews_at: '2026-12-07', account_keys: ['acct-a'] };
    const move = event({ subscriptionId: 'pro-a', period: '2026-12-07', choice: 'move', source: 'link', detail: { anchor: anchorOf(build(base).subscriptions[0]) } });
    expect(plan(build(base), [move], '2026-12-08', link).actions.map(action => action.choice)).toEqual(['move']);
    // A cancelled plan ends a Cancel or Downgrade (round 9: a Move keeps holding, see there).
    const cancelled = build({ ...base, status: 'cancelled' });
    const cancel = event({ subscriptionId: 'pro-a', period: '2026-12-07', choice: 'cancel', source: 'link', detail: { anchor: move.detail.anchor } });
    expect(decisionHolds(cancelled.subscriptions[0], '2026-12-07', move.detail.anchor)).toBe(false);
    expect(decisionHolds(cancelled.subscriptions[0], '2026-12-07', move.detail.anchor, 'cancel')).toBe(false);
    expect(plan(cancelled, [cancel], '2026-12-08', link).actions).toEqual([]);
    expect(plan(build({ ...base, account_keys: ['acct-b'] }), [move], '2026-12-08', link).actions).toEqual([]);
    expect(plan(build({ ...base, billing_account: 'billing@example.com' }), [move], '2026-12-08', link).actions).toEqual([]);
    // A failed payment the provider retries (past_due) is still the same plan.
    expect(anchorOf(build({ ...base, status: 'past_due' }).subscriptions[0])).toBe(move.detail.anchor);
  });

  it('5: a stale page is answered 409 even when the date moved, and decisions wait for a clean form', async () => {
    await env();
    const tenant = await ensureTenant(db, 'round8-dashboard'); await snapshotFor(tenant.id, { subscriptions: [row] });
    current.tenant = { id: tenant.id, slug: tenant.slug, role: 'owner', userId: 'user', email: null, access: 'session' };
    const { dbOverridesStore } = await import('../src/lib/storage');
    await dbOverridesStore(db, tenant.id).write('pro-a', { renewsAt: '2099-01-09', updatedAt: '2026-12-04T09:00:00.000Z' });
    const route = await import('../src/app/api/renewals/route');
    const answer = await route.POST(new Request('https://zecori.example/api/renewals', { method: 'POST', body: JSON.stringify({ subscriptionId: 'pro-a', period: '2099-01-07', choice: 'cancel', anchor: anchor() }) }));
    expect(answer.status).toBe(409);
    const { draftOf, formDiffers } = await import('../src/components/ProductOverviewPanel');
    const saved = buildProductOverview(config, { subscriptions: [row] }, '2026-12', {}, { routing: false }, { today: TODAY }).subscriptions[0];
    expect(formDiffers(draftOf(saved), saved)).toBe(false);
    expect(formDiffers({ ...draftOf(saved), amount: '20' }, saved)).toBe(true);
    expect(formDiffers({ ...draftOf(saved), status: 'cancelled' }, saved)).toBe(true);
  });

  it('6: an opened link of an answered card says so instead of offering Confirm; a tap that gets the lock after expiry records nothing', async () => {
    await env();
    const tenant = await ensureTenant(db, 'round8-link'); await snapshotFor(tenant.id, { subscriptions: [row] });
    const store = dbDecisionStore(db, tenant.id);
    const reserve = (nonce: string) => store.add({ subscriptionId: 'pro-a', period: '2099-01-07', kind: 'card_sent', choice: null, source: 'collector', actor: 'collector', nonce: null, detail: { nonce, anchor: anchor() } });
    const route = await import('../src/app/r/[link]/route');
    const expiry = linkExpiry('2099-01-07');
    const token = (nonce: string, c: 'keep' | 'cancel') => signLink({ v: 1, t: tenant.id, s: 'pro-a', p: '2099-01-07', c, n: nonce, e: expiry, a: anchor() }, SECRET);
    await reserve('nonce-round8-used-0001');
    await decide(tenant.id, 'keep', 'nonce-round8-used-0001');
    const used = token('nonce-round8-used-0001', 'cancel');
    const page = await route.GET(new Request(`https://zecori.example/r/${used}`), { params: Promise.resolve({ link: used }) });
    const html = await page.text();
    expect(html).toContain('Already answered');
    expect(html).not.toContain('method="post"');
    // Valid when the tap arrived, expired by the time it holds the lock.
    await reserve('nonce-round8-late-0001');
    const late = token('nonce-round8-late-0001', 'cancel');
    let calls = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (calls++ === 0 ? expiry * 1000 - 1000 : expiry * 1000 + 1000));
    try {
      const answer = await route.POST(new Request(`https://zecori.example/r/${late}`, { method: 'POST' }), { params: Promise.resolve({ link: late }) });
      expect(answer.status).toBe(303);
    } finally { clock.mockRestore(); }
    expect((await store.read()).filter(value => value.kind === 'decision').map(value => value.nonce)).toEqual(['nonce-round8-used-0001']);
  });

  it('7: a resend of a message reported delivered meanwhile, or a card planned before an edit, is not reserved', async () => {
    await env();
    const tenant = await ensureTenant(db, 'round8-resend'); await snapshotFor(tenant.id, { subscriptions: [row] }); ingest(tenant);
    expect((await post({ kind: 'card_sent', detail: { nonce: 'nonce-round8-card-0001', anchor: 'stale@x' } })).status).toBe(409);
    expect((await post({ kind: 'card_sent', detail: { nonce: 'nonce-round8-card-0001', anchor: anchor() } })).status).toBe(200);
    // Another pass delivered the card after this one planned its resend.
    expect((await post({ kind: 'card_delivered', detail: { chat_id: '1', message_id: 5, anchor: anchor() } })).status).toBe(200);
    expect((await post({ kind: 'resend', detail: { nonce: 'nonce-round8-card-0001', of: 'card', attempt: 1, anchor: anchor() } })).status).toBe(409);
    expect((await dbDecisionStore(db, tenant.id).read()).map(value => value.kind)).toEqual(['card_sent', 'card_delivered']);
  });

  it('8: a default Keep made on an earlier price is shown as outdated', async () => {
    const tenant = await ensureTenant(db, 'round8-summary');
    const subscriptions = (amount: number) => buildProductOverview(config, { subscriptions: [{ ...row, amount }] }, '2026-12', {}, { routing: false }, { today: TODAY }).subscriptions;
    await dbDecisionStore(db, tenant.id).add({ subscriptionId: 'pro-a', period: '2099-01-07', kind: 'decision', choice: 'keep', source: 'default', actor: 'zecori', nonce: 'default:round8', detail: { anchor: anchorOf(subscriptions(200)[0]) } });
    expect((await decisionSummaries(db, tenant.id, subscriptions(200)))['pro-a'][0].stale).toBe(false);
    expect((await decisionSummaries(db, tenant.id, subscriptions(250)))['pro-a'][0].stale).toBe(true);
  });

  it('9: instance-configured subscriptions belong to the default tenant only', async () => {
    await env();
    const tenant = await ensureTenant(db, 'round8-isolation'); await snapshotFor(tenant.id, { subscriptions: [row] });
    const { productOverview } = await import('../src/lib/overview');
    const { loadConfig } = await import('../src/lib/config');
    const { defaultTenantSlug } = await import('../src/lib/db');
    const configured = { ...loadConfig(), subscriptions: [{ id: 'shared', provider: 'Fixture AI', plan: 'Team', status: 'active', amount: 9, currency: 'USD', period: 'month' as const, billing_account: 'owner@example.com' }] };
    const other = await productOverview(configured, { id: tenant.id, slug: tenant.slug });
    expect(other.subscriptions.map(value => value.id)).toEqual(['pro-a']);
    expect(JSON.stringify(other)).not.toContain('owner@example.com');
    const owner = await productOverview(configured, { id: tenant.id, slug: defaultTenantSlug() });
    expect(owner.subscriptions.map(value => value.id)).toContain('shared');
  });

  it('10: a Move records the mapped pools and a Downgrade its target plan; the executor gets them after the period end', async () => {
    await env('[renewal.move_pools]\n"pro-a" = ["pool-a", "--all"]\n[renewal.downgrade_plans]\n"pro-a" = "Plus"\n');
    const { loadConfig } = await import('../src/lib/config');
    const owner = { ownsConfig: true };
    expect(decisionTargets(loadConfig(), 'pro-a', 'move', owner)).toEqual({ targetPools: ['pool-a'] });
    expect(decisionTargets(loadConfig(), 'pro-a', 'downgrade', owner)).toEqual({ targetPlan: 'Plus' });
    expect(decisionTargets(loadConfig(), 'pro-a', 'downgrade', { ...owner, requestedPlan: 'Free' })).toEqual({ targetPlan: 'Free' });
    expect(decisionTargets(loadConfig(), 'other', 'move', owner)).toEqual({ targetPools: [] });
    expect(decisionTargets(loadConfig(), 'pro-a', 'cancel', owner)).toEqual({});
    // Through the one-tap link of the tenant that owns the configuration: the record names the pools.
    const previous = process.env.AI_BILLS_TENANT; process.env.AI_BILLS_TENANT = 'round8-move';
    const tenant = await ensureTenant(db, 'round8-move'); await snapshotFor(tenant.id, { subscriptions: [row] });
    const store = dbDecisionStore(db, tenant.id);
    await store.add({ subscriptionId: 'pro-a', period: '2099-01-07', kind: 'card_sent', choice: null, source: 'collector', actor: 'collector', nonce: null, detail: { nonce: 'nonce-round8-move-0001', anchor: anchor() } });
    const token = signLink({ v: 1, t: tenant.id, s: 'pro-a', p: '2099-01-07', c: 'move', n: 'nonce-round8-move-0001', e: linkExpiry('2099-01-07'), a: anchor() }, SECRET);
    const route = await import('../src/app/r/[link]/route');
    try {
      expect((await route.POST(new Request(`https://zecori.example/r/${token}`, { method: 'POST' }), { params: Promise.resolve({ link: token }) })).status).toBe(200);
    } finally { if (previous === undefined) delete process.env.AI_BILLS_TENANT; else process.env.AI_BILLS_TENANT = previous; }
    const recorded = (await store.read()).find(value => value.kind === 'decision')!;
    expect(recorded.detail).toEqual({ anchor: anchor(), targetPools: ['pool-a'] });
    // The planner passes the pools on, and only once the paid period ended.
    const data = (today: string) => buildProductOverview(config, { subscriptions: [{ ...row, renews_at: '2026-12-07' }] }, '2026-12', {}, { routing: false }, { today });
    const move = event({ subscriptionId: 'pro-a', period: '2026-12-07', choice: 'move', source: 'link', detail: { anchor: anchorOf(data(TODAY).subscriptions[0]), targetPools: ['pool-a'] } });
    expect(plan(data('2026-12-07'), [move], '2026-12-07', link, { includeConfigured: true }).actions).toEqual([]);
    expect(plan(data('2026-12-08'), [move], '2026-12-08', link, { includeConfigured: true }).actions.map(action => [action.choice, action.periodEnded, action.targetPools])).toEqual([['move', true, ['pool-a']]]);
  });
});

describe('review round 9', () => {
  const env = async (extra = '') => {
    process.env.AI_BILLS_DECISION_SECRET = SECRET; process.env.AI_BILLS_PUBLIC_ORIGIN = 'https://zecori.example';
    const { mkdtempSync, readFileSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
    const file = join(mkdtempSync(join(tmpdir(), 'zecori-renewals-')), 'config.toml');
    writeFileSync(file, `${readFileSync(new URL('./fixtures/accounts.toml', import.meta.url), 'utf8')}\n${extra}`);
    process.env.AI_BILLS_CONFIG = file;
    (await import('../src/lib/config')).resetConfigCache();
  };
  const row = { id: 'pro-a', provider: 'Fixture AI', plan: 'Pro', status: 'active', amount: 200, currency: 'USD', period: 'month', renews_at: '2099-01-07' };
  const anchor = (overrides: Record<string, unknown> = {}) => scheduleAnchor({ ...PRO_A, renewsAt: '2099-01-07', period: 'month', amount: 200, currency: 'USD', endsAt: null, scheduleVersion: null, ...overrides })!;
  const snapshotFor = async (tenantId: string, body: Record<string, unknown>) => (await import('../src/lib/snapshot-store')).storeSnapshot(db, tenantId, JSON.stringify(body), new Date().toISOString());
  const ingest = (tenant: { id: string; slug: string }) => { current.tenant = { id: tenant.id, slug: tenant.slug, role: 'owner', userId: null, email: null, access: 'ingest' }; };
  const post = async (body: Record<string, unknown>) => (await import('../src/app/api/renewals/events/route')).POST(new Request('https://zecori.example/api/renewals/events', { method: 'POST', body: JSON.stringify({ subscriptionId: 'pro-a', period: '2099-01-07', ...body }) }));
  const charge = (subscriptionId: string, id: string, date: string, amount = 20) => validateRecord({ sourceId: 'manual', sourceRecordId: id, accountId: 'f', provider: 'f', kind: 'charge', subscriptionId, amount, currency: 'USD', date, evidence: 'receipt' });
  const build = (value: Record<string, unknown>, today: string, charges: ReturnType<typeof validateRecord>[] = []) =>
    buildProductOverview(config, { subscriptions: [value] }, today.slice(0, 7), {}, { routing: false }, { today, charges });

  it('1: the operator\'s Move pools and Downgrade plans never apply to another tenant\'s row with the same id', async () => {
    await env('[renewal.move_pools]\n"pro-a" = ["pool-a"]\n[renewal.downgrade_plans]\n"pro-a" = "Plus"\n');
    const { loadConfig } = await import('../src/lib/config');
    expect(decisionTargets(loadConfig(), 'pro-a', 'move', { ownsConfig: false })).toEqual({ targetPools: [] });
    expect(decisionTargets(loadConfig(), 'pro-a', 'downgrade', { ownsConfig: false })).toEqual({ targetPlan: null });
    expect(decisionTargets(loadConfig(), 'pro-a', 'downgrade', { ownsConfig: false, requestedPlan: 'Free' })).toEqual({ targetPlan: 'Free' });
    const tenant = await ensureTenant(db, 'round9-other-tenant'); await snapshotFor(tenant.id, { subscriptions: [row] });
    const store = dbDecisionStore(db, tenant.id);
    // Confirmation link of another tenant.
    await store.add({ subscriptionId: 'pro-a', period: '2099-01-07', kind: 'card_sent', choice: null, source: 'collector', actor: 'collector', nonce: null, detail: { nonce: 'nonce-round9-move-0001', anchor: anchor() } });
    const token = signLink({ v: 1, t: tenant.id, s: 'pro-a', p: '2099-01-07', c: 'move', n: 'nonce-round9-move-0001', e: linkExpiry('2099-01-07'), a: anchor() }, SECRET);
    const route = await import('../src/app/r/[link]/route');
    expect((await route.POST(new Request(`https://zecori.example/r/${token}`, { method: 'POST' }), { params: Promise.resolve({ link: token }) })).status).toBe(200);
    expect((await store.read()).filter(value => value.kind === 'decision').map(value => value.detail)).toEqual([{ anchor: anchor(), targetPools: [] }]);
    // Dashboard of another tenant.
    current.tenant = { id: tenant.id, slug: tenant.slug, role: 'owner', userId: 'user', email: null, access: 'session' };
    const dashboard = await import('../src/app/api/renewals/route');
    expect((await dashboard.POST(new Request('https://zecori.example/api/renewals', { method: 'POST', body: JSON.stringify({ subscriptionId: 'pro-a', period: '2099-01-07', choice: 'downgrade', anchor: anchor() }) }))).status).toBe(200);
    expect((await store.read()).filter(value => value.kind === 'decision').at(-1)?.detail).toEqual({ anchor: anchor(), targetPlan: null });
    // A record that names pools is not handed to Launch for a tenant that does not own the configuration.
    const data = build({ ...row, renews_at: '2026-12-07' }, '2026-12-08');
    const move = event({ choice: 'move', source: 'link', detail: { anchor: anchorOf(data.subscriptions[0]), targetPools: ['pool-a'] } });
    expect(plan(data, [move], '2026-12-08', link).actions.map(action => action.targetPools)).toEqual([[]]);
    expect(plan(data, [move], '2026-12-08', link, { includeConfigured: true }).actions.map(action => action.targetPools)).toEqual([['pool-a']]);
  });

  it('2: a Cancel charged before it was carried out, or superseded by a later charge\'s decision, is listed and never executed', () => {
    const value = { id: 'plan-x', provider: 'Fixture Round', plan: 'Pro', status: 'active', amount: 20, currency: 'USD', period: 'month', renews_at: '2026-12-07' };
    const unpaid = build(value, '2026-12-10');
    const cancel = event({ subscriptionId: 'plan-x', period: '2026-12-07', choice: 'cancel', source: 'link', detail: { anchor: anchorOf(unpaid.subscriptions[0]) } });
    // The charge date passed unconfirmed: the Cancel is still due.
    expect(plan(unpaid, [cancel], '2026-12-10', link).actions.map(action => action.choice)).toEqual(['cancel']);
    // Charged for 7 Dec (renewed), then a Keep for 7 Jan.
    const paid = build(value, '2026-12-10', [charge('plan-x', 'dec', '2026-12-07')]);
    expect(paid.subscriptions[0].renewal?.nextRenewsAt).toBe('2027-01-07');
    const keep = event({ subscriptionId: 'plan-x', period: '2027-01-07', choice: 'keep', source: 'dashboard', detail: { anchor: anchorOf(paid.subscriptions[0]) } });
    for (const events of [[cancel], [cancel, keep]]) {
      const result = plan(paid, events, '2026-12-10', link);
      expect(result.actions).toEqual([]);
      expect(result.lapsed.map(row => [row.decisionId, row.choice, row.lapse])).toEqual([[cancel.id, 'cancel', 'missed']]);
    }
    // Already handed to an agent: still listed, and the agent's re-ask is refused (route test below).
    const task = event({ subscriptionId: 'plan-x', period: '2026-12-07', kind: 'execution', detail: { decisionId: cancel.id, state: 'task_created' } });
    expect(plan(paid, [cancel, task], '2026-12-10', link).lapsed.map(row => row.lapse)).toEqual(['missed']);
    // A Move is not missed by the charge, but a decision about a later charge supersedes it.
    const move = event({ subscriptionId: 'plan-x', period: '2026-12-07', choice: 'move', source: 'link', detail: { anchor: anchorOf(paid.subscriptions[0]) } });
    expect(plan(paid, [move], '2026-12-10', link).actions.map(action => action.choice)).toEqual(['move']);
    const superseded = plan(paid, [move, keep], '2026-12-10', link);
    expect([superseded.actions, superseded.lapsed.map(row => row.lapse)]).toEqual([[], ['superseded']]);
  });

  it('2: the executor\'s start for a Cancel whose period was charged meanwhile is refused, and the dashboard says it was missed', async () => {
    await env();
    const { localDate, addPeriods } = await import('../src/lib/renewals');
    const today = localDate('Asia/Jerusalem');
    const due = new Date(Date.parse(`${today}T12:00:00Z`) - 5 * 86_400_000).toISOString().slice(0, 10);
    const tenant = await ensureTenant(db, 'round9-missed'); await snapshotFor(tenant.id, { subscriptions: [{ ...row, renews_at: due }] }); ingest(tenant);
    const { productOverview } = await import('../src/lib/overview');
    const { loadConfig } = await import('../src/lib/config');
    const subscription = async () => (await productOverview(loadConfig(), { id: tenant.id, slug: tenant.slug })).subscriptions.find(value => value.id === 'pro-a')!;
    const before = await subscription();
    const decision = await dbDecisionStore(db, tenant.id).add({ subscriptionId: 'pro-a', period: due, kind: 'decision', choice: 'cancel', source: 'link', actor: 'telegram', nonce: 'nonce-round9-missed-01', detail: { anchor: anchorOf(before) } });
    const start = () => post({ kind: 'execution', period: due, detail: { decisionId: decision!.id, state: 'started', anchor: anchorOf(before) } });
    expect((await start()).status).toBe(200);
    const { dbJournalStore } = await import('../src/lib/storage');
    const paid = charge('pro-a', 'round9-missed', due, 200);
    await dbJournalStore(db, tenant.id).add([{ recordId: paid.id, record: paid, observedAt: new Date() }]);
    const after = await subscription();
    expect(after.renewal?.nextRenewsAt).toBe(addPeriods(due, 'month', 1));
    expect((await start()).status).toBe(409);
    const summary = (await decisionSummaries(db, tenant.id, [after]))['pro-a'];
    expect(summary.map(item => [item.choice, item.stale, item.lapse])).toEqual([['cancel', false, 'missed']]);
    const { lapseNote, missedDecision } = await import('../src/components/ProductOverviewPanel');
    expect(missedDecision(summary, after.renewal!.nextRenewsAt)?.period).toBe(due);
    expect(lapseNote(summary[0])).toContain('not carried out before the charge');
  });

  it('3: no card, reminder or resend is reserved for a period that already has a decision in force', async () => {
    await env();
    const tenant = await ensureTenant(db, 'round9-reserve'); await snapshotFor(tenant.id, { subscriptions: [row] }); ingest(tenant);
    expect((await post({ kind: 'card_sent', detail: { nonce: 'nonce-round9-card-0001', anchor: anchor() } })).status).toBe(200);
    // The plan offered the reminder and a resend; Keep is recorded on the dashboard before the collector reserves them.
    await dbDecisionStore(db, tenant.id).add({ subscriptionId: 'pro-a', period: '2099-01-07', kind: 'decision', choice: 'keep', source: 'dashboard', actor: 'owner', nonce: null, detail: { anchor: anchor() } });
    expect((await post({ kind: 'reminder_sent', detail: { nonce: 'nonce-round9-card-0001', anchor: anchor() } })).status).toBe(409);
    expect((await post({ kind: 'resend', detail: { nonce: 'nonce-round9-card-0001', of: 'card', attempt: 1, anchor: anchor() } })).status).toBe(409);
    const other = await ensureTenant(db, 'round9-reserve-b'); await snapshotFor(other.id, { subscriptions: [row] }); ingest(other);
    await dbDecisionStore(db, other.id).add({ subscriptionId: 'pro-a', period: '2099-01-07', kind: 'decision', choice: 'keep', source: 'dashboard', actor: 'owner', nonce: null, detail: { anchor: anchor() } });
    expect((await post({ kind: 'card_sent', detail: { nonce: 'nonce-round9-card-0002', anchor: anchor() } })).status).toBe(409);
    expect((await dbDecisionStore(db, other.id).read()).map(value => value.kind)).toEqual(['decision']);
  });

  it('4: a card whose delivery is unknown is never offered again; the reminder still goes out', () => {
    const unknown = validateCollectorEvent({ kind: 'card_delivered', subscriptionId: 'pro-a', period: '2026-12-07', detail: { unknown: true, anchor: ANCHORS['pro-a'] } });
    expect(unknown).toMatchObject({ kind: 'card_delivered', detail: { unknown: true } });
    expect(() => validateCollectorEvent({ kind: 'card_delivered', subscriptionId: 'pro-a', period: '2026-12-07', detail: { unknown: 'yes' } })).toThrow();
    const card = reserved({ createdAt: '2026-12-02T08:00:00.000Z' });
    const maybe = event({ kind: 'card_delivered', detail: { unknown: true } });
    const later = Date.parse('2026-12-03T08:00:00Z');
    expect(plan(overview(), [card], TODAY, link, { now: later }).cards.find(value => value.subscriptionId === 'pro-a')).toMatchObject({ resend: true });
    expect(plan(overview(), [card, maybe], TODAY, link, { now: later }).cards.some(value => value.subscriptionId === 'pro-a')).toBe(false);
    expect(plan(overview('2026-12-06'), [card, maybe], '2026-12-06', link, { now: later }).cards.find(value => value.subscriptionId === 'pro-a')).toMatchObject({ kind: 'reminder', resend: false, nonce: NONCE });
    // Nothing to edit for it once decided.
    expect(plan(overview(), [card, maybe, event({ choice: 'keep', source: 'link' })], TODAY, link).acknowledgements).toEqual([]);
  });

  it('5: each disabled pool of a Move is its own event, and the plan names the pools already done', () => {
    const decisionId = '00000000-0000-4000-8000-0000000000aa';
    expect(validateCollectorEvent({ kind: 'execution', subscriptionId: 'pro-a', period: '2026-12-07', detail: { decisionId, state: 'pool_disabled', pool: 'pool-a' } })).toMatchObject({ nonce: `pool:${decisionId}:pool-a` });
    for (const pool of [undefined, '--all']) expect(() => validateCollectorEvent({ kind: 'execution', subscriptionId: 'pro-a', period: '2026-12-07', detail: { decisionId, state: 'pool_disabled', pool } })).toThrow();
    const data = build({ ...row, renews_at: '2026-12-07' }, '2026-12-08');
    const move = event({ choice: 'move', source: 'link', detail: { anchor: anchorOf(data.subscriptions[0]), targetPools: ['pool-a', 'pool-b'] } });
    const first = event({ kind: 'execution', detail: { decisionId: move.id, state: 'pool_disabled', pool: 'pool-a' } });
    expect(plan(data, [move, first], '2026-12-08', link, { includeConfigured: true }).actions.map(action => [action.targetPools, action.poolsDisabled])).toEqual([[['pool-a', 'pool-b'], ['pool-a']]]);
  });

  it('a Move keeps holding when the plan is cancelled before its period end; Cancel, Downgrade and Keep do not', () => {
    const base = { ...row, renews_at: '2026-12-07' };
    const before = build(base, '2026-12-05').subscriptions[0];
    const decided = anchorOf(before);
    for (const cancelled of [build({ ...base, status: 'cancelled' }, '2026-12-08'), build({ ...base, status: 'cancelled', ends_at: '2026-12-07' }, '2026-12-08')]) {
      const subscription = cancelled.subscriptions[0];
      expect(decisionHolds(subscription, '2026-12-07', decided, 'move')).toBe(true);
      for (const choice of ['cancel', 'downgrade', 'keep'] as const) expect(decisionHolds(subscription, '2026-12-07', decided, choice)).toBe(false);
      const move = event({ choice: 'move', source: 'link', detail: { anchor: decided } });
      expect(plan(cancelled, [move], '2026-12-08', link).actions.map(action => [action.choice, action.periodEnded])).toEqual([['move', true]]);
    }
    // Expired, or cancelled with an end before the Move's date: nothing holds.
    expect(decisionHolds(build({ ...base, status: 'expired' }, '2026-12-08').subscriptions[0], '2026-12-07', decided, 'move')).toBe(false);
    expect(decisionHolds(build({ ...base, status: 'cancelled', ends_at: '2026-12-01' }, '2026-12-08').subscriptions[0], '2026-12-07', decided, 'move')).toBe(false);
  });

  it('keeps an accepted Move after the dashboard saves Cancelled with unchanged billing fields', async () => {
    await env();
    const tenant = await ensureTenant(db, 'dashboard-cancelled-move');
    await snapshotFor(tenant.id, { subscriptions: [row] });
    current.tenant = { id: tenant.id, slug: tenant.slug, role: 'owner', userId: 'user', email: null, access: 'session' };
    const dashboard = await import('../src/app/api/renewals/route');
    const overviewRoute = await import('../src/app/api/overview/route');
    const save = (changes: Record<string, unknown>) => overviewRoute.PATCH(new Request('https://zecori.example/api/overview', {
      method: 'PATCH', body: JSON.stringify({ id: 'pro-a', amount: 200, currency: 'USD', period: 'month', renewsAt: row.renews_at, endsAt: row.renews_at, status: 'cancelled', ...changes }),
    }));
    const decision = await dashboard.POST(new Request('https://zecori.example/api/renewals', {
      method: 'POST', body: JSON.stringify({ subscriptionId: 'pro-a', period: row.renews_at, choice: 'move', anchor: anchor() }),
    }));
    expect(decision.status).toBe(200);

    const saved = await save({});
    expect(saved.status).toBe(200);
    const data = await saved.json();
    const events = await dbDecisionStore(db, tenant.id).read();
    expect(data.decisions['pro-a'][0]).toMatchObject({ choice: 'move', stale: false });
    expect(plan(data, events, '2099-01-08', link).actions.map(action => [action.choice, action.periodEnded])).toEqual([['move', true]]);

    const changed = await save({ amount: 201 });
    expect(changed.status).toBe(200);
    expect((await changed.json()).decisions['pro-a'][0]).toMatchObject({ choice: 'move', stale: true });
  });

  it('closes a Telegram Confirm page when the dashboard records Keep before the locked write', async () => {
    await env();
    const tenant = await ensureTenant(db, 'dashboard-answers-card');
    await snapshotFor(tenant.id, { subscriptions: [row] });
    current.tenant = { id: tenant.id, slug: tenant.slug, role: 'owner', userId: 'user', email: null, access: 'session' };
    const decisions = await import('../src/lib/decisions');
    const store = decisions.dbDecisionStore(db, tenant.id);
    const nonce = 'nonce-dashboard-keep-01';
    await store.add({ subscriptionId: 'pro-a', period: row.renews_at, kind: 'card_sent', choice: null, source: 'collector', actor: 'collector', nonce: null, detail: { nonce, anchor: anchor() } });
    const token = signLink({ v: 1, t: tenant.id, s: 'pro-a', p: row.renews_at, c: 'cancel', n: nonce, e: linkExpiry(row.renews_at), a: anchor() }, SECRET);
    const route = await import('../src/app/r/[link]/route');
    const url = `https://zecori.example/r/${token}`;
    const params = { params: Promise.resolve({ link: token }) };
    const get = async () => (await route.GET(new Request(url), params)).text();
    expect(await get()).toContain('Confirm Cancel');

    const dashboard = await import('../src/app/api/renewals/route');
    let dashboardStatus: number | undefined;
    const interleave = vi.spyOn(decisions, 'dbDecisionStore').mockReturnValueOnce({
      ...store,
      async addChecked(event, check) {
        const response = await dashboard.POST(new Request('https://zecori.example/api/renewals', {
          method: 'POST', body: JSON.stringify({ subscriptionId: 'pro-a', period: row.renews_at, choice: 'keep', anchor: anchor() }),
        }));
        dashboardStatus = response.status;
        return store.addChecked(event, check);
      },
    });
    try {
      const posted = await route.POST(new Request(url, { method: 'POST' }), params);
      expect(dashboardStatus).toBe(200);
      expect(posted.status).toBe(303);
    } finally { interleave.mockRestore(); }

    expect(await get()).toContain('Already answered');
    expect(await get()).not.toContain('Confirm Cancel');
    expect((await store.read()).filter(event => event.kind === 'decision').map(event => [event.choice, event.source, event.nonce]))
      .toEqual([['keep', 'dashboard', null]]);
  });

  it('keeps an unfinished Move when the next period receives an automatic Keep', () => {
    const first = '2026-12-07';
    const next = '2027-01-07';
    const today = '2027-01-08';
    const data = build({ ...row, renews_at: first }, today, [charge('pro-a', 'first', first)]);
    const move = event({ period: first, choice: 'move', source: 'dashboard' });
    const nextCard = event({ period: next, kind: 'card_sent' });
    const result = plan(data, [move, nextCard], today, link);
    expect(result.defaults.map(item => [item.period, item.source, item.choice])).toEqual([[next, 'default', 'keep']]);
    expect(result.actions.map(action => action.decisionId)).toEqual([move.id]);
    expect(result.lapsed).toEqual([]);
    const savedDefault = event(result.defaults[0]);
    expect(plan(data, [move, nextCard, savedDefault], today, link).actions.map(action => action.decisionId)).toEqual([move.id]);
  });

  it.each(['cancel', 'downgrade'] as const)('marks %s as missed and refuses execution on the charge day', async choice => {
    await env();
    const { localDate, addPeriods } = await import('../src/lib/renewals');
    const { productOverview } = await import('../src/lib/overview');
    const { loadConfig } = await import('../src/lib/config');
    const { dbJournalStore } = await import('../src/lib/storage');
    const due = localDate(loadConfig().server.timezone);
    const tenant = await ensureTenant(db, `charge-day-${choice}`);
    await snapshotFor(tenant.id, { subscriptions: [{ ...row, renews_at: due }] });
    ingest(tenant);
    const store = dbDecisionStore(db, tenant.id);
    const before = (await productOverview(loadConfig(), tenant)).subscriptions.find(value => value.id === 'pro-a')!;
    const decision = await store.add({ subscriptionId: 'pro-a', period: due, kind: 'decision', choice, source: 'dashboard', actor: 'user', nonce: null, detail: { anchor: anchorOf(before) } });
    const paid = charge('pro-a', 'charge-day', due, 200);
    await dbJournalStore(db, tenant.id).add([{ recordId: paid.id, record: paid, observedAt: new Date() }]);

    const data = await productOverview(loadConfig(), tenant);
    expect(data.subscriptions.find(value => value.id === 'pro-a')?.renewal).toMatchObject({
      nextRenewsAt: addPeriods(due, 'month', 1), confirmedBy: [paid.id],
    });
    const result = plan(data, await store.read(), due, link);
    expect(result.actions).toEqual([]);
    expect(result.lapsed).toMatchObject([{ decisionId: decision!.id, choice, lapse: 'missed' }]);
    const started = await post({ kind: 'execution', period: due, detail: { decisionId: decision!.id, state: 'started', anchor: anchorOf(before) } });
    expect(started.status).toBe(409);
  });

  it('a: the Confirm page names the provider, plan and price, never an account email', async () => {
    await env();
    const tenant = await ensureTenant(db, 'round9-confirm'); await snapshotFor(tenant.id, { subscriptions: [{ ...row, account_keys: ['claude-personal'] }] });
    const facts = anchor({ accountKeys: ['claude-personal'] });
    await dbDecisionStore(db, tenant.id).add({ subscriptionId: 'pro-a', period: '2099-01-07', kind: 'card_sent', choice: null, source: 'collector', actor: 'collector', nonce: null, detail: { nonce: 'nonce-round9-page-0001', anchor: facts } });
    const token = signLink({ v: 1, t: tenant.id, s: 'pro-a', p: '2099-01-07', c: 'cancel', n: 'nonce-round9-page-0001', e: linkExpiry('2099-01-07'), a: facts }, SECRET);
    const route = await import('../src/app/r/[link]/route');
    const html = await (await route.GET(new Request(`https://zecori.example/r/${token}`), { params: Promise.resolve({ link: token }) })).text();
    expect(html).toContain('Fixture AI · Pro · $200.00 per month');
    expect(html).not.toContain('@');
  });
});

describe('renewal history for the dashboard', () => {
  it('lists one subscription newest first, names who decided and the targets, and keeps message ids and nonces on the server', () => {
    const card = reserved();
    const delivery = delivered();
    const decision = event({ kind: 'decision', choice: 'move', source: 'dashboard', actor: 'owner@example.test', nonce: null, detail: { targetPools: ['pool-a'], targetPlan: null } });
    const other = event({ subscriptionId: 'pro-b', kind: 'decision', choice: 'keep', source: 'link', actor: 'telegram' });
    const started = event({ kind: 'execution', source: 'executor', actor: 'collector', nonce: `exec:${decision.id}`, detail: { decisionId: decision.id, state: 'started', anchor: 'a' } });
    const pool = event({ kind: 'execution', source: 'executor', actor: 'collector', detail: { decisionId: decision.id, state: 'pool_disabled', pool: 'pool-a' } });
    const unknown = event({ kind: 'reminder_delivered', detail: { unknown: true } });
    const fallback = event({ period: '2026-11-07', kind: 'decision', choice: 'keep', source: 'default', actor: 'zecori', detail: { reason: 'No answer by the charge date' } });
    const history = renewalHistory([card, delivery, decision, other, started, pool, unknown, fallback], 'pro-a');
    expect(history.map(entry => entry.id)).toEqual([fallback, unknown, pool, started, decision, delivery, card].map(value => value.id));
    expect(history.find(entry => entry.id === decision.id)).toMatchObject({ kind: 'decision', choice: 'move', source: 'dashboard', actor: 'owner@example.test', targetPools: ['pool-a'], targetPlan: null });
    expect(history.find(entry => entry.id === pool.id)).toMatchObject({ state: 'pool_disabled', pool: 'pool-a', decisionChoice: 'move' });
    expect(history.find(entry => entry.id === unknown.id)?.deliveryUnknown).toBe(true);
    expect(history[0]).toMatchObject({ source: 'default', reason: 'No answer by the charge date' });
    const serialized = JSON.stringify(history);
    for (const hidden of ['message_id', 'chat_id', 'nonce', 'anchor', NONCE]) expect(serialized).not.toContain(hidden);
    expect(renewalHistory([card, delivery], 'pro-a', 1).map(entry => entry.id)).toEqual([delivery.id]);
  });
  it('is served by GET /api/renewals?subscription= to owners and viewers of the tenant only', async () => {
    const tenant = await ensureTenant(db, 'history-a'); const other = await ensureTenant(db, 'history-b');
    const store = dbDecisionStore(db, tenant.id);
    await store.add({ subscriptionId: 'pro-a', period: '2026-12-07', kind: 'card_sent', choice: null, source: 'collector', actor: 'collector', nonce: null, detail: { nonce: 'history-nonce-0001', anchor: 'x' } });
    await store.add({ subscriptionId: 'pro-a', period: '2026-12-07', kind: 'decision', choice: 'cancel', source: 'link', actor: 'telegram', nonce: 'history-nonce-0001', detail: { anchor: 'x' } });
    await store.add({ subscriptionId: 'pro-b', period: '2026-12-05', kind: 'decision', choice: 'keep', source: 'link', actor: 'telegram', nonce: 'history-nonce-0002', detail: { anchor: 'y' } });
    const route = await import('../src/app/api/renewals/route');
    const read = async (tenantValue: { id: string; slug: string }, role: string, query = '?subscription=pro-a') => {
      current.tenant = { id: tenantValue.id, slug: tenantValue.slug, role, userId: 'user', email: null, access: 'session' };
      return route.GET(new Request(`https://zecori.example/api/renewals${query}`));
    };
    for (const role of ['owner', 'viewer']) {
      const response = await read(tenant, role);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.subscriptionId).toBe('pro-a');
      expect(body.history.map((entry: { kind: string }) => entry.kind)).toEqual(['decision', 'card_sent']);
      expect(JSON.stringify(body)).not.toContain('history-nonce');
    }
    expect((await (await read(other, 'owner')).json()).history).toEqual([]);
    expect((await read(tenant, 'owner', '?subscription=')).status).toBe(400);
    // Without the parameter the route keeps its old answer: decisions and executions per subscription.
    expect(Object.keys((await (await read(tenant, 'owner', '')).json()).decisions).sort()).toEqual(['pro-a', 'pro-b']);
  });
});
