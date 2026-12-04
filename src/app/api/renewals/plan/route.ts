import { NextResponse } from 'next/server';
import { loadConfig } from '@/lib/config';
import { defaultTenantSlug, getDb } from '@/lib/db';
import { DEFAULT_DECISION_DAYS, cardLines, dbDecisionStore, decisionSecret, linkExpiry, plan, signLink } from '@/lib/decisions';
import { productOverview } from '@/lib/overview';
import { readQuotaUse } from '@/lib/renewal-quota';
import { localDate } from '@/lib/renewals';
import { requireTenant } from '@/lib/tenant';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'cache-control': 'no-store' };

/**
 * Collector call (ingest token only): records the default Keep for periods that passed unanswered, then answers the
 * cards and reminders to send, the cards to acknowledge and the decisions to execute. Sending and executing are the
 * collector's; it reports back through /api/renewals/events. Calling it twice sends nothing twice: a card counts as
 * sent only once the collector reports it.
 *
 * Link exposure: the ingest token receives the signed links of the cards due in this pass only (a card not yet reserved,
 * a resend, the reminder), never of a delivered card, and a dry run gets none. A link works only once its card was
 * reserved (`card_sent` with its nonce), and until the end of the charge date. What remains: whoever holds the ingest
 * token can reserve a due card and use its links, as the collector does; it cannot decide outside the card window.
 */
export async function POST(request: Request) {
  const { tenant, forbidden } = await requireTenant(); if (forbidden) return forbidden;
  if (tenant.access !== 'ingest' || !tenant.id) return NextResponse.json({ error: 'Forbidden', reason: 'Collector token required' }, { status: 403, headers });
  const db = getDb(); const secret = decisionSecret();
  if (!db) return NextResponse.json({ error: 'Renewal decisions need the database' }, { status: 503, headers });
  if (!secret) return NextResponse.json({ error: 'Decision links are not configured (AI_BILLS_DECISION_SECRET)' }, { status: 503, headers });
  const config = loadConfig();
  const days = Number(config.renewal?.decision_days ?? DEFAULT_DECISION_DAYS);
  const today = localDate(config.server.timezone);
  const store = dbDecisionStore(db, tenant.id);
  // `?dry_run=1` answers the plan without recording anything (the collector's --dry-run).
  const dryRun = new URL(request.url).searchParams.get('dry_run') === '1';
  const timezone = config.server.timezone;
  // Instance-level subscriptions belong to the default tenant only; another tenant gets cards for its own snapshot rows.
  const options = { decisionDays: Number.isFinite(days) && days >= 1 && days <= 30 ? days : DEFAULT_DECISION_DAYS, includeConfigured: tenant.slug === defaultTenantSlug() };
  const origin = (process.env.AI_BILLS_PUBLIC_ORIGIN || new URL(request.url).origin).replace(/\/$/, '');
  const tenantId = tenant.id;
  const overview = await productOverview(config, tenant);
  const link = (claims: { s: string; p: string; c: 'keep' | 'downgrade' | 'cancel' | 'move'; n: string }) => `${origin}/r/${signLink({ v: 1, t: tenantId, e: linkExpiry(claims.p, timezone), ...claims }, secret)}`;
  const first = plan(overview, await store.read(), today, link, options);
  if (!dryRun) for (const event of first.defaults) await store.add(event);
  // Plan again so the defaults just recorded are acknowledged and visible to the executor in this same answer.
  const result = first.defaults.length && !dryRun ? plan(overview, await store.read(), today, link, options) : first;
  // Quota use over the billing period comes from the stored quota history, read only for the cards of this pass. The
  // instance configuration's accounts name the stored keys for its owner only, as in the overview.
  const accounts = options.includeConfigured ? config.accounts ?? [] : [];
  const withQuota = await Promise.all(result.cards.map(async card => {
    const subscription = overview.subscriptions.find(value => value.id === card.subscriptionId);
    if (!subscription) return card;
    // A failed read leaves the quota line «unknown» on the card, and is logged so a broken query does not go unnoticed.
    const quota = await readQuotaUse(db, tenantId, subscription, card.period, accounts).catch(error => {
      console.error('renewal plan: quota history read failed', card.subscriptionId, error instanceof Error ? error.message : error);
      return null;
    });
    return { ...card, lines: cardLines(subscription, overview, card.period, quota) };
  }));
  // A dry run sends nothing, so it gets no links.
  const cards = dryRun ? withQuota.map(card => ({ ...card, buttons: card.buttons.map(button => ({ choice: button.choice, url: '' })) })) : withQuota;
  return NextResponse.json({ today, cards, acknowledgements: result.acknowledgements, actions: result.actions, lapsed: result.lapsed, defaults: first.defaults.length }, { headers });
}
