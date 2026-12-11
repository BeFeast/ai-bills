import { and, eq, isNull } from 'drizzle-orm';
import { headers } from 'next/headers';
import { NextResponse } from 'next/server';
import { ingestTokens, memberships } from '@/db/schema';
import { defaultTenant, defaultTenantSlug, ensureTenant, getDb, withTenant, type Db } from './db';
import { IDENTITY_HEADERS, authMode, authorizeEmail, membershipMode, normalizeEmail, parseEmailList } from './hosted-auth';
import { bearerDigest } from './snapshot-ingest';
import { tenantForDeviceDigest } from './device-tokens';

/**
 * Who the request is for. `id` is the tenant row when a database is configured; `null` keeps the
 * file-backed instance working exactly as before (self-host, or hosted without DATABASE_URL).
 * `access` says what proved it: a signed-in person (or the configured single tenant), the tenant's
 * ingest token (the collector and its browser refresh), or a device token (read-only, widget only).
 */
export type TenantAccess = 'session' | 'ingest' | 'device';
export type TenantContext = { id: string | null; slug: string; role: typeof memberships.$inferSelect.role; userId: string | null; email: string | null; access: TenantAccess };
export type TenantDenied = { denied: true; reason: 'no-identity' | 'not-a-member'; email: string | null };

const MEMBERSHIP_TTL_MS = 60_000;
/** Above this many distinct users in one TTL window the oldest entries go first; the map never grows past it. */
export const MEMBERSHIP_CACHE_MAX = 1000;
const membershipCache = new Map<string, { at: number; value: TenantContext | TenantDenied }>();
/** Test hook. */
export const resetTenantCache = () => membershipCache.clear();
export const membershipCacheSize = () => membershipCache.size;
/**
 * Insert order is age order (a re-cached user is deleted first), so expiry and the size cap both walk from the front.
 * Exported so a test can fill the cache to its cap without one database lookup per entry; requests only reach it through resolveTenant().
 */
export function rememberMembership(userId: string, value: TenantContext | TenantDenied, now = Date.now()) {
  for (const [key, entry] of membershipCache) { if (now - entry.at >= MEMBERSHIP_TTL_MS) membershipCache.delete(key); else break; }
  membershipCache.delete(userId);
  membershipCache.set(userId, { at: now, value });
  while (membershipCache.size > MEMBERSHIP_CACHE_MAX) membershipCache.delete(membershipCache.keys().next().value!);
}

/**
 * Membership for a Clerk user: the row in `memberships`, or — for an address the instance's allow
 * list (or admin list) names — a membership created now in the default tenant. That is how the
 * allow list is adopted into the database without a manual step; an empty allow list stays open,
 * as it always did, so a deploy without the variable cannot lock the operator out.
 */
export async function membershipFor(db: Db, userId: string, email: string | null, env: Record<string, string | undefined> = process.env): Promise<TenantContext | TenantDenied> {
  const row = await findMembership(db, userId);
  const tenantOf = async (tenantId: string) => (await db.query.tenants.findFirst({ where: (t, { eq: equal }) => equal(t.id, tenantId), columns: { slug: true } }))?.slug ?? 'unknown';
  if (row) return { id: row.tenantId, slug: await tenantOf(row.tenantId), role: row.role, userId, email, access: 'session' };
  const verdict = authorizeEmail(email, parseEmailList(env.AI_BILLS_ALLOWED_EMAILS), parseEmailList(env.AI_BILLS_ADMIN_EMAILS));
  if (!verdict.allowed) return { denied: true, reason: email ? 'not-a-member' : 'no-identity', email };
  const tenant = await ensureTenant(db, defaultTenantSlug(env));
  const role = verdict.admin ? 'admin' : 'member';
  const inserted = await withTenant(db, tenant.id, tx => tx.insert(memberships).values({ tenantId: tenant.id, clerkUserId: userId, email: normalizeEmail(email ?? ''), role }).onConflictDoNothing().returning({ role: memberships.role }));
  if (!inserted.length) {
    const existing = await findMembership(db, userId);
    if (!existing) return { denied: true, reason: 'not-a-member', email };
    return { id: existing.tenantId, slug: await tenantOf(existing.tenantId), role: existing.role, userId, email, access: 'session' };
  }
  console.info(`[zecori] adopted ${email} from the allow list into tenant ${tenant.slug} as ${role}`);
  return { id: tenant.id, slug: tenant.slug, role, userId, email, access: 'session' };
}

async function findMembership(db: Db, userId: string) {
  const [row] = await db.select({ tenantId: memberships.tenantId, role: memberships.role }).from(memberships).where(eq(memberships.clerkUserId, userId)).limit(1);
  return row;
}

/** The tenant of the current request (Node side). Public paths never call this; the middleware has already required a session. */
export async function resolveTenant(env: Record<string, string | undefined> = process.env, { fresh = false } = {}): Promise<TenantContext | TenantDenied> {
  const db = getDb(env);
  if (authMode(env) !== 'clerk' || !membershipMode(env) || !db) {
    // File-backed or allow-list mode: one tenant, decided by configuration, not by the person.
    const slug = defaultTenantSlug(env);
    const tenant = db ? await defaultTenant(db, env) : null;
    return { id: tenant?.id ?? null, slug, role: 'admin', userId: null, email: null, access: 'session' };
  }
  const incoming = await headers();
  const bearer = bearerDigest(incoming.get('authorization'));
  if (bearer) {
    // Machine access with the tenant's ingest token: same credential the collector already holds, same tenant it feeds.
    const ingest = await tenantForIngestDigest(db, bearer).catch(() => null);
    if (ingest) return { id: ingest.id, slug: ingest.slug, role: 'member', userId: null, email: null, access: 'ingest' };
    // A device token names its tenant the same way but may only read the widget answer; requireTenant enforces that.
    const device = await tenantForDeviceDigest(db, bearer).catch(() => null);
    if (device) return { id: device.id, slug: device.slug, role: 'member', userId: null, email: null, access: 'device' };
    return { denied: true, reason: 'no-identity', email: null };
  }
  const userId = incoming.get(IDENTITY_HEADERS.userId);
  const email = incoming.get(IDENTITY_HEADERS.email);
  if (!userId) return { denied: true, reason: 'no-identity', email };
  const cached = membershipCache.get(userId);
  if (!fresh && cached && Date.now() - cached.at < MEMBERSHIP_TTL_MS) return cached.value;
  const value = await membershipFor(db, userId, email, env);
  rememberMembership(userId, value);
  return value;
}

export const isDenied = (value: TenantContext | TenantDenied): value is TenantDenied => 'denied' in value;

/**
 * For API routes: the tenant, or the 401/403 to return. Every non-public route calls this first
 * (tests/tenancy-routes.test.ts enforces it). A device token is refused everywhere except the one
 * route that opts in with `{ device: true }`. Viewers are denied unless the handler opts in to
 * a pure read or serves a stored-data variant without collection or writes. Recheck membership
 * before any path where a cached writer role could still grant access after a downgrade.
 */
export async function requireTenant(options: { device?: boolean; viewer?: 'read' | 'stored' } = {}): Promise<{ tenant: TenantContext; forbidden: null } | { tenant: null; forbidden: NextResponse }> {
  const resolved = await resolveTenant(process.env, { fresh: options.viewer !== 'read' });
  if (isDenied(resolved)) return { tenant: null, forbidden: NextResponse.json({ error: resolved.reason === 'no-identity' ? 'Unauthorized' : 'Forbidden', account: resolved.email ?? undefined }, { status: resolved.reason === 'no-identity' ? 401 : 403, headers: { 'cache-control': 'no-store', ...(resolved.reason === 'no-identity' ? { 'www-authenticate': 'Bearer' } : {}) } }) };
  if (resolved.access === 'device' && !options.device) return { tenant: null, forbidden: NextResponse.json({ error: 'Forbidden', reason: 'A device token can only read the widget' }, { status: 403, headers: { 'cache-control': 'no-store' } }) };
  if (!options.viewer && resolved.role === 'viewer') return { tenant: null, forbidden: viewerForbidden() };
  return { tenant: resolved, forbidden: null };
}

const viewerForbidden = () => NextResponse.json({ error: 'Forbidden', reason: 'Viewer access is read-only' }, { status: 403, headers: { 'cache-control': 'no-store' } });

/** Collector endpoints keep their own bearer authorization. Check any forwarded Clerk session
 * against explicit memberships only, so a call to the collector endpoint cannot adopt a user. */
export async function collectorViewerForbidden(): Promise<NextResponse | null> {
  if (!membershipMode()) return null;
  const userId = (await headers()).get(IDENTITY_HEADERS.userId);
  const db = getDb();
  if (userId && db && (await findMembership(db, userId))?.role === 'viewer') return viewerForbidden();
  return null;
}

/**
 * The tenant an ingest token belongs to: a live row in `ingest_tokens` by digest. Tokens configured
 * in the environment are adopted into that table at boot for the default tenant (ensureIngestTokens),
 * so the collector keeps working through the migration without a manual step.
 */
export async function tenantForIngestDigest(db: Db, digest: string): Promise<{ id: string; slug: string } | null> {
  const [row] = await db.select({ tenantId: ingestTokens.tenantId, id: ingestTokens.id }).from(ingestTokens).where(and(eq(ingestTokens.sha256, digest), isNull(ingestTokens.revokedAt))).limit(1);
  if (!row) return null;
  const tenant = await db.query.tenants.findFirst({ where: (t, { eq: equal }) => equal(t.id, row.tenantId), columns: { id: true, slug: true } });
  if (!tenant) return null;
  await withTenant(db, tenant.id, tx => tx.update(ingestTokens).set({ lastUsedAt: new Date() }).where(eq(ingestTokens.id, row.id)));
  return tenant;
}

export async function ensureIngestTokens(db: Db, tenantId: string, digests: string[]): Promise<number> {
  if (!digests.length) return 0;
  const inserted = await withTenant(db, tenantId, tx => tx.insert(ingestTokens).values(digests.map(sha256 => ({ tenantId, sha256, label: 'env' }))).onConflictDoNothing().returning({ id: ingestTokens.id }));
  return inserted.length;
}
