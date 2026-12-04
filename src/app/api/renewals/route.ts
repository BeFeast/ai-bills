import { NextResponse } from 'next/server';
import { defaultTenantSlug, getDb } from '@/lib/db';
import { CHOICES, DecisionInputError, anchorOf, dbDecisionStore, decisionTargets, renewalHistory, sameVersions, type Choice } from '@/lib/decisions';
import { productOverview } from '@/lib/overview';
import { loadConfig } from '@/lib/config';
import { hasAllowedOrigin } from '@/lib/request-origin';
import { requireTenant } from '@/lib/tenant';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'cache-control': 'no-store' };

/**
 * Decision history per subscription (viewers may read it). With `?subscription=<id>`, the full renewal history of that
 * subscription, newest first: cards, deliveries, decisions, defaults and executions (`renewalHistory`).
 */
export async function GET(request: Request) {
  const { tenant, forbidden } = await requireTenant({ viewer: 'stored' }); if (forbidden) return forbidden;
  const subscriptionId = new URL(request.url).searchParams.get('subscription');
  if (subscriptionId !== null && (!subscriptionId || subscriptionId.length > 200)) return NextResponse.json({ error: 'Invalid subscription' }, { status: 400, headers });
  const db = getDb();
  if (subscriptionId !== null) {
    if (!db || !tenant.id) return NextResponse.json({ subscriptionId, history: [], available: false }, { headers });
    return NextResponse.json({ subscriptionId, history: renewalHistory(await dbDecisionStore(db, tenant.id).read(), subscriptionId), available: true }, { headers });
  }
  if (!db || !tenant.id) return NextResponse.json({ decisions: {} }, { headers });
  const events = (await dbDecisionStore(db, tenant.id).read()).filter(event => event.kind === 'decision' || event.kind === 'execution');
  const decisions: Record<string, { period: string; kind: string; choice: Choice | null; source: string; at: string }[]> = {};
  for (const event of events) (decisions[event.subscriptionId] ??= []).push({ period: event.period, kind: event.kind, choice: event.choice, source: event.source, at: event.createdAt });
  return NextResponse.json({ decisions }, { headers });
}

/**
 * A decision from the dashboard (owners and members; viewers get 403). It is appended; the latest one of a period wins.
 * It names the schedule version the page showed (`anchor`): a decision for a schedule edited since (in another tab, by a
 * new snapshot) is refused with 409, and the versions are compared again under the per-subscription lock. A Downgrade may
 * name its `targetPlan`; a Move records the Launch pools mapped to the subscription in the operator configuration (for the
 * tenant that owns it only).
 */
export async function POST(request: Request) {
  const { tenant, forbidden } = await requireTenant(); if (forbidden) return forbidden;
  if (tenant.access !== 'session' || !tenant.id) return NextResponse.json({ error: 'Forbidden', reason: 'Decisions are made by a signed-in person' }, { status: 403, headers });
  if (!hasAllowedOrigin(request)) return NextResponse.json({ error: 'Cross-origin decisions are not allowed' }, { status: 403, headers });
  const db = getDb();
  if (!db) return NextResponse.json({ error: 'Renewal decisions need the database' }, { status: 503, headers });
  try {
    const text = await request.text();
    if (text.length > 4000) throw new DecisionInputError('Decision is too large');
    const body = JSON.parse(text) as Record<string, unknown>;
    if (!body || typeof body !== 'object') throw new DecisionInputError('Expected a decision');
    if (typeof body.subscriptionId !== 'string' || !CHOICES.includes(body.choice as Choice)) throw new DecisionInputError('Subscription and choice are required');
    if (typeof body.period !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.period)) throw new DecisionInputError('Invalid period');
    if (typeof body.anchor !== 'string' || !body.anchor || body.anchor.length > 100) throw new DecisionInputError('Reload the page: the decision does not name the schedule it was made on');
    if (body.targetPlan !== undefined && body.targetPlan !== null && (typeof body.targetPlan !== 'string' || body.targetPlan.length > 100)) throw new DecisionInputError('Invalid target plan');
    const store = dbDecisionStore(db, tenant.id);
    // Read before the overview, compared again under the lock: an edit or a snapshot in between refuses the write.
    const seen = await store.versions(body.subscriptionId);
    const config = loadConfig();
    const overview = await productOverview(config, tenant);
    const subscription = overview.subscriptions.find(value => value.id === body.subscriptionId);
    if (!subscription?.stableId) throw new DecisionInputError('Subscription not found or has no stable id');
    if (subscription.origin === 'config' && tenant.slug !== defaultTenantSlug()) throw new DecisionInputError('Subscription not found or has no stable id');
    const changed = NextResponse.json({ error: 'The subscription changed since this page was loaded. Reload it and decide again.', reason: 'schedule_changed' }, { status: 409, headers });
    // The page named a schedule version: one that is no longer current (another tab, a snapshot, a charge) is a stale page,
    // answered 409 so the page reloads, before the date itself is judged.
    if (anchorOf(subscription) !== body.anchor) return changed;
    // Only the charge ahead can be decided: its date is the next scheduled renewal. A past or invented date would let
    // Move disable a pool while the paid period still runs. A charge confirming the date moves it without a new anchor,
    // so this too is a page that went stale.
    if (subscription.renewal?.state !== 'scheduled' || subscription.renewal.nextRenewsAt !== body.period) return changed;
    const choice = body.choice as Choice;
    const result = await store.addChecked({ subscriptionId: subscription.id, period: body.period, kind: 'decision', choice, source: 'dashboard', actor: tenant.email ?? 'member', nonce: null,
      detail: { anchor: body.anchor, ...decisionTargets(config, subscription.id, choice, { ownsConfig: tenant.slug === defaultTenantSlug(), requestedPlan: body.targetPlan }) } },
      (_events, now) => sameVersions(seen, now));
    if (!result.allowed) return changed;
    return NextResponse.json({ recorded: Boolean(result.event) }, { headers });
  } catch (error) {
    const input = error instanceof DecisionInputError || error instanceof SyntaxError;
    return NextResponse.json({ error: input ? (error as Error).message : 'Decision could not be recorded' }, { status: input ? 400 : 503, headers });
  }
}
