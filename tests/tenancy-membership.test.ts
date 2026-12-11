/// <reference types="vite/client" />

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { schema, memberships, ingestTokens } from '../src/db/schema';
import { APP_ROLE, MIGRATIONS_FOLDER, ensureTenant, withTenant, type Db } from '../src/lib/db';
import { MEMBERSHIP_CACHE_MAX, ensureIngestTokens, isDenied, membershipCacheSize, membershipFor, rememberMembership, requireTenant, resetTenantCache, resolveTenant, tenantForIngestDigest, type TenantDenied } from '../src/lib/tenant';
import { currentMonth, validateRecord } from '../src/lib/accounting';
import { resetInfisicalCache } from '../src/lib/infisical';
import { dbJournalStore } from '../src/lib/storage';
import { resetConfigCache } from '../src/lib/config';
import { storeSnapshot } from '../src/lib/snapshot-store';
import { IDENTITY_HEADERS, membershipMode, stripIdentityHeaders } from '../src/lib/hosted-auth';

let requestHeaders = new Headers();
vi.mock('next/headers', () => ({ headers: async () => requestHeaders }));
vi.mock('../src/lib/db', async importOriginal => {
  const original = await importOriginal<typeof import('../src/lib/db')>();
  return { ...original, getDb: () => db };
});

const { fetchUsageThroughCdp, fetchLiveBalances, recordHistory } = vi.hoisted(() => ({
  fetchUsageThroughCdp: vi.fn(),
  fetchLiveBalances: vi.fn(),
  recordHistory: vi.fn(),
}));
vi.mock('../src/lib/cdp', async importOriginal => ({
  ...await importOriginal<typeof import('../src/lib/cdp')>(),
  fetchUsageThroughCdp,
}));
vi.mock('../src/lib/balances', () => ({ fetchLiveBalances }));
vi.mock('../src/lib/history', async importOriginal => ({
  ...await importOriginal<typeof import('../src/lib/history')>(),
  recordHistory,
}));

let pg: PGlite; let db: Db;
beforeAll(async () => {
  pg = new PGlite();
  const owner = drizzle(pg, { schema });
  await migrate(owner, { migrationsFolder: MIGRATIONS_FOLDER });
  await pg.exec(`SET ROLE ${APP_ROLE}`);
  db = owner as unknown as Db;
}, 60_000);
afterAll(async () => { await pg.close(); });

describe('membership mode', () => {
  it('is on only with Clerk and a database', () => {
    expect(membershipMode({ AI_BILLS_AUTH: 'clerk', DATABASE_URL: 'postgres://x' })).toBe(true);
    expect(membershipMode({ AI_BILLS_AUTH: 'clerk' })).toBe(false);
    expect(membershipMode({ DATABASE_URL: 'postgres://x' })).toBe(false);
  });
  it('drops identity headers a caller tries to present', () => {
    const clean = stripIdentityHeaders(new Headers({ [IDENTITY_HEADERS.userId]: 'user_evil', [IDENTITY_HEADERS.email]: 'evil@example.test', 'x-zecori-denied-email': 'x', accept: 'application/json' }));
    expect(clean.get(IDENTITY_HEADERS.userId)).toBeNull(); expect(clean.get(IDENTITY_HEADERS.email)).toBeNull(); expect(clean.get('x-zecori-denied-email')).toBeNull();
    expect(clean.get('accept')).toBe('application/json');
  });
});

describe('membership decides the tenant', () => {
  const env = { AI_BILLS_TENANT: 'oleg', AI_BILLS_ALLOWED_EMAILS: 'owner@example.test, second@example.test', AI_BILLS_ADMIN_EMAILS: 'owner@example.test' };

  it('adopts an allow-listed address into the default tenant once, with the role the lists give it', async () => {
    const first = await membershipFor(db, 'user_owner', 'Owner@Example.test', env);
    expect(isDenied(first)).toBe(false);
    if (isDenied(first)) return;
    expect(first).toMatchObject({ slug: 'oleg', role: 'admin', userId: 'user_owner' });
    const again = await membershipFor(db, 'user_owner', 'owner@example.test', { ...env, AI_BILLS_ALLOWED_EMAILS: '' });
    expect(again).toMatchObject({ id: first.id, role: 'admin' });
    const rows = await withTenant(db, first.id!, tx => tx.select().from(memberships));
    expect(rows.map(row => [row.clerkUserId, row.email, row.role])).toEqual([['user_owner', 'owner@example.test', 'admin']]);
    const member = await membershipFor(db, 'user_second', 'second@example.test', env);
    expect(member).toMatchObject({ id: first.id, role: 'member' });
  });

  it('denies a signed-in stranger by name and a session without an address, and never creates a row for them', async () => {
    const stranger = await membershipFor(db, 'user_stranger', 'stranger@example.test', env);
    expect(stranger).toEqual({ denied: true, reason: 'not-a-member', email: 'stranger@example.test' });
    const anonymous = await membershipFor(db, 'user_ghost', null, env);
    expect(anonymous).toEqual({ denied: true, reason: 'no-identity', email: null });
    const tenant = await ensureTenant(db, 'oleg');
    const rows = await withTenant(db, tenant.id, tx => tx.select({ user: memberships.clerkUserId }).from(memberships));
    expect(rows.map(row => row.user)).not.toContain('user_stranger');
  });

  it('follows an existing membership over the allow list, so a revoked list entry does not re-admit and a listed address does not move tenants', async () => {
    const other = await ensureTenant(db, 'other');
    await withTenant(db, other.id, tx => tx.insert(memberships).values({ tenantId: other.id, clerkUserId: 'user_moved', email: 'moved@example.test', role: 'member' }));
    const resolved = await membershipFor(db, 'user_moved', 'moved@example.test', { ...env, AI_BILLS_ALLOWED_EMAILS: 'moved@example.test' });
    expect(resolved).toMatchObject({ id: other.id, slug: 'other', role: 'member' });
  });

  it('keeps an empty allow list open, as the allow list always did', async () => {
    const open = await membershipFor(db, 'user_open', 'anyone@example.test', { AI_BILLS_TENANT: 'oleg' });
    expect(open).toMatchObject({ slug: 'oleg', role: 'member' });
  });
});

describe('resolveTenant through the forwarded identity', () => {
  const env = { AI_BILLS_AUTH: 'clerk', DATABASE_URL: 'postgres://mocked', AI_BILLS_TENANT: 'oleg', AI_BILLS_ALLOWED_EMAILS: 'owner@example.test' };
  const asUser = (userId: string, email: string) => { requestHeaders = new Headers({ [IDENTITY_HEADERS.userId]: userId, [IDENTITY_HEADERS.email]: email }); };
  it('reads the identity the middleware forwarded and caches the answer per user', async () => {
    resetTenantCache();
    // Every uncached membership lookup starts with one select on memberships; a cache hit makes none.
    const lookups = vi.spyOn(db, 'select');
    try {
      asUser('user_owner', 'owner@example.test');
      expect(await resolveTenant(env)).toMatchObject({ slug: 'oleg', userId: 'user_owner' });
      const afterFirst = lookups.mock.calls.length;
      expect(afterFirst).toBeGreaterThan(0);
      expect(await resolveTenant(env)).toMatchObject({ slug: 'oleg', userId: 'user_owner' });
      expect(lookups).toHaveBeenCalledTimes(afterFirst);
      asUser('user_stranger', 'stranger@example.test');
      expect(await resolveTenant(env)).toEqual({ denied: true, reason: 'not-a-member', email: 'stranger@example.test' });
      expect(lookups.mock.calls.length).toBeGreaterThan(afterFirst);
      requestHeaders = new Headers();
      expect(await resolveTenant(env)).toEqual({ denied: true, reason: 'no-identity', email: null });
    } finally { lookups.mockRestore(); }
  });
  it('keeps the cache at its cap and lets the oldest user go first', async () => {
    resetTenantCache();
    // Reaching the cap through resolveTenant() costs one PGlite query per user, which timed out on a busy CI runner (#106).
    // The cap belongs to the cache, so fill it directly and cross it through the request path.
    const seeded: TenantDenied = { denied: true, reason: 'not-a-member', email: 'seeded@example.test' };
    for (let i = 0; i < MEMBERSHIP_CACHE_MAX; i++) rememberMembership(`user_seed_${i}`, seeded);
    expect(membershipCacheSize()).toBe(MEMBERSHIP_CACHE_MAX);
    const lookups = vi.spyOn(db, 'select');
    try {
      for (const i of [0, 1]) {
        asUser(`user_new_${i}`, `new${i}@example.test`);
        expect(await resolveTenant(env)).toEqual({ denied: true, reason: 'not-a-member', email: `new${i}@example.test` });
      }
      expect(lookups).toHaveBeenCalledTimes(2);
      expect(membershipCacheSize()).toBe(MEMBERSHIP_CACHE_MAX);
      // The oldest survivor and the newest entry are still answered from the cache, without a lookup.
      asUser('user_seed_2', 'seed2@example.test');
      expect(await resolveTenant(env)).toEqual(seeded);
      asUser('user_new_1', 'new1@example.test');
      expect(await resolveTenant(env)).toEqual({ denied: true, reason: 'not-a-member', email: 'new1@example.test' });
      expect(lookups).toHaveBeenCalledTimes(2);
      // The first seeded user was the oldest entry and is gone, so asking again goes to the database.
      asUser('user_seed_0', 'seed0@example.test');
      expect(await resolveTenant(env)).toEqual({ denied: true, reason: 'not-a-member', email: 'seed0@example.test' });
      expect(lookups).toHaveBeenCalledTimes(3);
      expect(membershipCacheSize()).toBe(MEMBERSHIP_CACHE_MAX);
    } finally { lookups.mockRestore(); }
  });
  it("lets a machine client in with the tenant's live ingest token and answers 401 to anything else", async () => {
    resetTenantCache();
    const tenant = await ensureTenant(db, 'oleg');
    await ensureIngestTokens(db, tenant.id, [createHash('sha256').update('zk_machine').digest('hex')]);
    requestHeaders = new Headers({ authorization: 'Bearer zk_machine' });
    expect(await resolveTenant(env)).toMatchObject({ id: tenant.id, slug: 'oleg', role: 'member', userId: null });
    requestHeaders = new Headers({ authorization: 'Bearer zk_wrong', [IDENTITY_HEADERS.userId]: 'user_owner', [IDENTITY_HEADERS.email]: 'owner@example.test' });
    // A presented bearer decides on its own; a forged identity header beside a bad token does not rescue the request.
    expect(await resolveTenant(env)).toEqual({ denied: true, reason: 'no-identity', email: null });
    // requireTenant reads process.env; give it the same membership-mode environment for this call only.
    const saved = { AI_BILLS_AUTH: process.env.AI_BILLS_AUTH, DATABASE_URL: process.env.DATABASE_URL, AI_BILLS_TENANT: process.env.AI_BILLS_TENANT };
    Object.assign(process.env, { AI_BILLS_AUTH: 'clerk', DATABASE_URL: 'postgres://mocked', AI_BILLS_TENANT: 'oleg' });
    try { const { forbidden } = await requireTenant(); expect(forbidden?.status).toBe(401); expect(forbidden?.headers.get('www-authenticate')).toBe('Bearer'); }
    finally { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
  });
  it('serves one configured tenant when Clerk is off, whoever asks', async () => {
    requestHeaders = new Headers();
    expect(await resolveTenant({ AI_BILLS_TENANT: 'oleg', DATABASE_URL: 'postgres://mocked' })).toMatchObject({ slug: 'oleg', role: 'admin', userId: null });
  });
});

describe('ingest tokens decide the tenant', () => {
  const digest = (token: string) => createHash('sha256').update(token).digest('hex');
  it('adopts environment digests for the default tenant once and resolves a presented token to its tenant', async () => {
    const tenant = await ensureTenant(db, 'oleg');
    expect(await ensureIngestTokens(db, tenant.id, [digest('zk_one'), digest('zk_two')])).toBe(2);
    expect(await ensureIngestTokens(db, tenant.id, [digest('zk_one')])).toBe(0);
    expect(await tenantForIngestDigest(db, digest('zk_one'))).toEqual({ id: tenant.id, slug: 'oleg' });
    expect(await tenantForIngestDigest(db, digest('zk_unknown'))).toBeNull();
    const rows = await withTenant(db, tenant.id, tx => tx.select({ sha256: ingestTokens.sha256, used: ingestTokens.lastUsedAt, label: ingestTokens.label }).from(ingestTokens));
    const row = rows.find(candidate => candidate.sha256 === digest('zk_one'))!;
    expect(rows.find(candidate => candidate.sha256 === digest('zk_two'))?.used).toBeNull();
    expect(row.used).not.toBeNull(); expect(row.label).toBe('env');
  });
  it('ignores a revoked token', async () => {
    const tenant = await ensureTenant(db, 'oleg');
    await withTenant(db, tenant.id, tx => tx.insert(ingestTokens).values({ tenantId: tenant.id, sha256: digest('zk_old'), label: 'rotated', revokedAt: new Date() }));
    expect(await tenantForIngestDigest(db, digest('zk_old'))).toBeNull();
  });
  it('resolves a partner token to the partner tenant, never to the default one', async () => {
    const partner = await ensureTenant(db, 'partner');
    await ensureIngestTokens(db, partner.id, [digest('zk_partner')]);
    expect(await tenantForIngestDigest(db, digest('zk_partner'))).toEqual({ id: partner.id, slug: 'partner' });
  });
});

type RouteContext = { params: Promise<{ account?: string; id?: string; path?: string[] }> };
type Handler = (request: Request, context: RouteContext) => Promise<Response>;
const apiModules = import.meta.glob<Record<string, Handler>>('../src/app/api/**/route.ts');

describe('viewer access through the API handlers', () => {
  let tenantId: string;
  const generated = '2026-11-20T10:00:00.000Z';
  const email = 'viewer@example.test';
  const month = currentMonth('UTC');
  const financialRecord = (sourceRecordId: string, amount: number) => ({
    sourceId: 'manual', sourceRecordId, accountId: 'fixture', provider: 'claude', kind: 'payment', amount, currency: 'USD', date: `${month}-01`,
  });
  const login = 'https://secrets.invalid/api/v1/auth/universal-auth/login';
  const financialFetch = vi.fn();
  const tokenPost = vi.fn();

  function signIn(role: string, address = `${role}@example.test`) {
    requestHeaders = new Headers({ [IDENTITY_HEADERS.userId]: `api-${role}`, [IDENTITY_HEADERS.email]: address });
  }

  async function request(method: string, path: string, route = path.split('?')[0], params: Awaited<RouteContext['params']> = {}, body = '{}') {
    const load = apiModules[`../src/app${route}/route.ts`];
    const handler = (await load())[method];
    return handler(new Request(`https://dashboard.invalid${path}`, { method, headers: requestHeaders, ...(method !== 'GET' ? { body } : {}) }), { params: Promise.resolve(params) });
  }

  beforeAll(async () => {
    const tenant = await ensureTenant(db, 'viewer-test');
    const other = await ensureTenant(db, 'viewer-test-other');
    tenantId = tenant.id;
    await withTenant(db, tenantId, tx => tx.insert(memberships).values(
      (['viewer', 'member', 'admin', 'downgrade'] as const).map(role => ({
        tenantId, clerkUserId: `api-${role}`, email: `${role}@example.test`, role: role === 'downgrade' ? 'member' : role,
      })),
    ));
    const journal = validateRecord(financialRecord('stored', 7), generated);
    await dbJournalStore(db, tenantId).add([{ recordId: journal.id, record: journal, observedAt: new Date(generated) }]);
    const snapshot = (account: string, project: string) => JSON.stringify({
      generated, runpod: { clientBalance: 41 }, collector: { accounts: [{ type: 'claude', email: account }] },
      claude_usage: { [account]: { ok: true, fetched_at: generated, data: { rate_limits: [] } } },
      usage_ledger: { month: { by_project: [{ name: project }] } },
    });
    await storeSnapshot(db, tenantId, snapshot('own@example.test', 'own-project'), generated);
    await storeSnapshot(db, other.id, snapshot('other@example.test', 'other-project'), generated);
  });

  beforeEach(() => {
    vi.stubEnv('AI_BILLS_AUTH', 'clerk');
    vi.stubEnv('DATABASE_URL', 'postgres://fixture');
    vi.stubEnv('AI_BILLS_TENANT', 'viewer-test');
    vi.stubEnv('AI_BILLS_CONFIG', 'tests/fixtures/viewer-financial-sources.toml');
    vi.stubEnv('INFISICAL_CLIENT_ID', 'fixture-id');
    vi.stubEnv('INFISICAL_CLIENT_SECRET', 'fixture-secret');
    vi.stubEnv('AI_BILLS_PUBLIC_ORIGIN', 'https://dashboard.invalid');
    vi.stubEnv('AI_BILLS_ALLOWED_EMAILS', email);
    vi.stubEnv('AI_BILLS_OPERATOR_EMAILS', email);
    vi.stubEnv('AI_BILLS_ROUTING_URL', 'https://routing.invalid');
    vi.stubEnv('AI_BILLS_ROUTING_TOKEN', 'fixture');
    vi.stubEnv('AI_BILLS_INGEST_TOKEN_SHA256', createHash('sha256').update('fixture-collector').digest('hex'));
    vi.clearAllMocks();
    tokenPost.mockResolvedValue(Response.json({ accessToken: 'fixture-token', expiresIn: 600 }));
    financialFetch.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.href === login) return tokenPost(input, init);
      if (url.origin === 'https://secrets.invalid' && url.pathname === '/api/v3/secrets/raw/FINANCE_AUTH') {
        return Response.json({ secret: { secretValue: 'Bearer fixture-finance' } });
      }
      if (url.href === 'https://finance.invalid/records') {
        expect(init?.headers).toEqual({ authorization: 'Bearer fixture-finance' });
        return Response.json({ observedAt: new Date().toISOString(), records: [financialRecord('live', 25)] });
      }
      expect(url.href).toBe('https://routing.invalid/control/state');
      expect(init?.method ?? 'GET').toBe('GET');
      return Response.json({ policy: { version: 1, accounts: [] } });
    });
    vi.stubGlobal('fetch', financialFetch);
    fetchLiveBalances.mockResolvedValue({ runpod: null, vast: null, diagnostics: [] });
    resetInfisicalCache();
    resetTenantCache();
    signIn('viewer');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetConfigCache();
    resetInfisicalCache();
  });

  const devctl = '/api/devctl/[...path]';
  const routing = '/api/routing/[...path]';
  const blocked: [string, string, string?, Awaited<RouteContext['params']>?][] = [
    ['POST', '/api/account-browser'],
    ['POST', '/api/accounts/accounting'],
    ['POST', '/api/accounts/accounting/import'],
    ['POST', '/api/codex-auth/test/start', '/api/codex-auth/[account]/start', { account: 'test' }],
    ['POST', '/api/devctl/t3/switch', devctl, { path: ['t3', 'switch'] }],
    ['POST', '/api/devctl/t3/restore', devctl, { path: ['t3', 'restore'] }],
    ['POST', '/api/devctl/failover/mode', devctl, { path: ['failover', 'mode'] }],
    ['POST', '/api/device-tokens'],
    ['POST', '/api/proxy-reauth'],
    ['POST', '/api/routing/policy/apply', routing, { path: ['policy', 'apply'] }],
    ['POST', '/api/routing/policy/validate', routing, { path: ['policy', 'validate'] }],
    ['POST', '/api/routing/suggestions/test', routing, { path: ['suggestions', 'test'] }],
    ['PUT', '/api/snapshot'],
    ['POST', '/api/usage/ingest'],
    ['PUT', '/api/widget/preferences'],
    ['PATCH', '/api/overview'],
    ['POST', '/api/renewals'],
    ['POST', '/api/renewals/plan'],
    ['POST', '/api/renewals/events'],
    ['DELETE', '/api/device-tokens/test', '/api/device-tokens/[id]', { id: 'test' }],
    ['GET', '/api/usage?refresh=1'],
    ['GET', '/api/account-browser?accountKey=test'],
    ['GET', '/api/codex-auth/test/status', '/api/codex-auth/[account]/status', { account: 'test' }],
    ['GET', '/api/devctl/t3/state', devctl, { path: ['t3', 'state'] }],
    ['GET', '/api/device-tokens'],
    ['GET', '/api/operator'],
  ];
  it.each(blocked)('%s %s rejects a viewer before handling the request', async (method, path, route, params) => {
    const response = await request(method, path, route, params);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ reason: 'Viewer access is read-only' });
    expect(fetch).not.toHaveBeenCalled();
    expect(fetchUsageThroughCdp).not.toHaveBeenCalled();
  });

  const readable: [string, string?, Awaited<RouteContext['params']>?][] = [
    ['/api/accounts'], ['/api/accounts/accounting'], ['/api/alerts'], ['/api/billing'], ['/api/guards'],
    ['/api/health'], ['/api/overview'], ['/api/proxy-reauth?accountKey=test'],
    ['/api/renewals'], ['/api/renewals?subscription=pro-a'], ['/api/routing/state', routing, { path: ['state'] }], ['/api/usage'], ['/api/usage/export'], ['/api/widget'], ['/api/widget/preferences'],
  ];
  it.each(readable)('GET %s serves a viewer without collecting or storing measurements', async (path, route, params) => {
    const response = await request('GET', path, route, params);
    expect(response.status).toBe(path === '/api/routing/state' ? 503 : 200);
    expect(financialFetch).not.toHaveBeenCalled();
    expect(tokenPost).not.toHaveBeenCalled();
    expect(fetchUsageThroughCdp).not.toHaveBeenCalled();
    expect(fetchLiveBalances).not.toHaveBeenCalled();
    expect(recordHistory).not.toHaveBeenCalled();
  });

  it.each(['/api/accounts/accounting', '/api/billing'])('GET %s keeps stored records and never contacts Infisical or the provider for viewers', async path => {
    const response = await request('GET', path);
    expect(response.status).toBe(200);
    const body = await response.json();
    const accounting = path === '/api/billing' ? body.accounting : body;
    expect(accounting.paymentsUsd).toBe(7);
    expect(accounting.records).toMatchObject([{ sourceRecordId: 'stored' }]);
    expect(accounting.coverage).toContainEqual(expect.objectContaining({ id: 'remote-finance', status: 'missing' }));
    if (path === '/api/billing') expect(body.balances).toContainEqual(expect.objectContaining({ provider: 'RunPod', balanceUsd: 41 }));
    expect(financialFetch).not.toHaveBeenCalled();
    expect(tokenPost).not.toHaveBeenCalled();
  });

  it.each(['/api/accounts/accounting', '/api/billing'])('GET %s still collects live financial sources for members', async path => {
    signIn('member');
    const response = await request('GET', path);
    expect(response.status).toBe(200);
    const body = await response.json();
    const accounting = path === '/api/billing' ? body.accounting : body;
    expect(accounting.paymentsUsd).toBe(32);
    expect(accounting.records).toContainEqual(expect.objectContaining({ sourceId: 'remote-finance', sourceRecordId: 'live' }));
    expect(financialFetch).toHaveBeenCalledTimes(3);
    expect(tokenPost).toHaveBeenCalledExactlyOnceWith(login, expect.objectContaining({ method: 'POST' }));
  });

  it('serves cached routing state and enrollment to viewers from the same tenant only', async () => {
    const requestState = () => request('GET', '/api/routing/state', routing, { path: ['state'] });
    const other = await ensureTenant(db, 'viewer-test-other');
    await withTenant(db, other.id, tx => tx.insert(memberships).values({
      tenantId: other.id, clerkUserId: 'api-other-viewer', email: 'other-viewer@example.test', role: 'viewer',
    }));
    signIn('member');
    const live = await requestState();
    expect(live.status).toBe(200);
    expect(financialFetch).toHaveBeenCalledTimes(1);
    financialFetch.mockClear();

    signIn('other-viewer');
    expect((await requestState()).status).toBe(503);
    const otherAccounts = await (await request('GET', '/api/accounts')).json();
    expect(otherAccounts.sources).toContainEqual(expect.objectContaining({ id: 'routing-enrollment', status: 'missing' }));

    signIn('viewer');
    const cached = await requestState();
    expect(cached.status).toBe(200);
    expect(cached.headers.get('x-zecori-state-source')).toBe('cache');
    expect(await cached.json()).toEqual(await live.json());
    const accounts = await (await request('GET', '/api/accounts')).json();
    expect(accounts.sources).toContainEqual(expect.objectContaining({ id: 'routing-enrollment', status: 'fresh' }));
    expect(financialFetch).not.toHaveBeenCalled();
    expect(tokenPost).not.toHaveBeenCalled();
  });

  it('keeps the viewer on its own tenant even when the allow and operator lists name it', async () => {
    expect(await resolveTenant()).toMatchObject({ id: tenantId, role: 'viewer' });
    const usage = await (await request('GET', '/api/usage')).json();
    expect(usage.accounts).toMatchObject([{ account: { email: 'own@example.test' }, ok: true, fetchedAt: generated }]);
    const csv = await (await request('GET', '/api/usage/export')).text();
    expect(csv).toContain('own-project');
    expect(csv).not.toContain('other-project');
    const adopted = await membershipFor(db, 'unprovisioned-listed-user', email, process.env);
    expect(adopted).toMatchObject({ role: 'member' });
  });

  it('enforces the database role constraint', async () => {
    await expect(withTenant(db, tenantId, tx => tx.execute(sql`update memberships set role = 'unknown' where clerk_user_id = 'api-viewer'`)))
      .rejects.toThrow();
  });

  it('rechecks cached write access after a membership becomes a viewer', async () => {
    signIn('downgrade');
    expect(await resolveTenant()).toMatchObject({ role: 'member' });
    await withTenant(db, tenantId, tx => tx.update(memberships).set({ role: 'viewer' }).where(eq(memberships.clerkUserId, 'api-downgrade')));
    expect((await request('POST', '/api/accounts/accounting')).status).toBe(403);
  });

  it.each(['admin', 'member'])('keeps ordinary write handling for a %s', async role => {
    signIn(role);
    const record = { sourceId: 'manual', sourceRecordId: role, accountId: 'fixture', provider: 'claude', kind: 'payment', amount: 10, currency: 'USD', date: '2026-11-20' };
    const posted = await request('POST', '/api/accounts/accounting', undefined, {}, JSON.stringify({ records: [record] }));
    expect(posted.status).toBe(200);
    expect(await posted.json()).toMatchObject({ inserted: 1 });
    expect((await request('POST', '/api/account-browser')).status).toBe(400);
    expect((await request('PATCH', '/api/overview')).status).toBe(400);
    expect((await request('PUT', '/api/widget/preferences', undefined, {}, '{"providers":["claude"]}')).status).toBe(role === 'admin' ? 200 : 403);
  });

  it('keeps snapshot ingestion on its bearer credential', async () => {
    requestHeaders = new Headers();
    expect((await request('PUT', '/api/snapshot')).status).toBe(401);
    requestHeaders.set('authorization', 'Bearer fixture-collector');
    expect((await request('PUT', '/api/snapshot', undefined, {}, JSON.stringify({ generated }))).status).toBe(200);
  });

  it('covers every exported API method', async () => {
    const documented = new Set([
      ...blocked.map(([method, path, route]) => `${method} ${route ?? path.split('?')[0]}`),
      ...readable.map(([path, route]) => `GET ${route ?? path.split('?')[0]}`),
    ]);
    const actual = new Set<string>();
    for (const [file, load] of Object.entries(apiModules)) {
      const route = file.replace('../src/app', '').replace('/route.ts', '');
      for (const method of Object.keys(await load()).filter(key => /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(key))) {
        actual.add(`${method} ${route}`);
      }
    }
    expect(actual).toEqual(documented);
  });
});
