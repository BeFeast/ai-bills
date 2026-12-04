import { NextResponse } from 'next/server';
import { defaultTenantSlug, getDb, type Db } from '@/lib/db';
import { decisionHolds, dbDecisionStore, decisionSecret, decisionTargets, sameVersions, verifyLink, type Choice, type LinkClaims, type RenewalEvent } from '@/lib/decisions';
import { loadConfig } from '@/lib/config';
import { productOverview, type ProductSubscription } from '@/lib/overview';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Decision link from a Telegram card (spec: Zecori Renewals, decided 02.12; decided 04.12: two taps). The link itself is
 * the authority: HMAC-signed, bound to tenant + subscription + period + choice, valid until the charge date, single use
 * (the card's nonce is unique in renewal_events). Two taps: GET answers a page naming the choice with a Confirm button
 * (or «already answered» for a used card) and never submits by itself; only the POST that button sends records the decision, so a link preview or a scanner (one
 * that runs scripts too) records nothing and does not use up the card. A used, expired or invalid link goes to the dashboard, where a signed-in owner can still decide.
 * A link works only for a card the collector reserved (its nonce in a `card_sent` of the same schedule version), so the
 * links in a plan answer that was never sent are dead.
 */
const LABELS: Record<Choice, string> = { keep: 'Keep', downgrade: 'Downgrade', cancel: 'Cancel', move: 'Move workload' };
const headers = { 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' };
const escape = (value: string) => value.replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);
const page = (title: string, body: string, status = 200) => new NextResponse(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)} · Zecori</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:32px 16px;background:#f6f5f2;color:#1d1b18}main{max-width:420px;margin:0 auto;background:#fff;border-radius:12px;padding:24px;box-shadow:0 1px 3px #0002}button{font:inherit;padding:10px 18px;border-radius:8px;border:0;background:#1d1b18;color:#fff}a{color:inherit}</style></head><body><main>${body}</main></body></html>`, { status, headers });
/**
 * What the card is about, so two charges on one day are told apart: provider, plan and price. No account email: the
 * link holder is not signed in, and the label can be an email address.
 */
const about = (subscription: ProductSubscription) => {
  let price = '';
  try { if (subscription.amount !== null) price = ` · ${new Intl.NumberFormat('en', { style: 'currency', currency: subscription.currency }).format(subscription.amount)}${subscription.period === 'month' ? ' per month' : subscription.period === 'year' ? ' per year' : ''}`; } catch { price = ''; }
  return `${subscription.provider} · ${subscription.plan}${price}`;
};
const dashboard = (request: Request) => new URL('/?view=subscriptions', process.env.AI_BILLS_PUBLIC_ORIGIN || request.url).toString();

/** The card this link belongs to was reserved for sending: a `card_sent` with its nonce and schedule version. */
const reservationIndex = (events: RenewalEvent[], claims: LinkClaims) => events.findIndex(event => event.kind === 'card_sent' && event.subscriptionId === claims.s
  && event.period === claims.p && event.detail.nonce === claims.n && (event.detail.anchor ?? null) === (claims.a ?? null));
// The store reads events in insertion order. A dashboard decision can close a card without using its nonce.
const answered = (events: RenewalEvent[], claims: LinkClaims, cardIndex: number) =>
  events.slice(cardIndex + 1).filter(event => event.kind === 'decision' && event.subscriptionId === claims.s && event.period === claims.p).at(-1);
/** Still before the end of the charge date: checked when the link is opened and again under the lock, right before the insert. */
const unexpired = (claims: LinkClaims) => claims.e * 1000 > Date.now();

/**
 * What a valid link can do now. `dead`: the card was never reserved, the subscription changed since it was sent, or the
 * row is not this tenant's; the dashboard takes over. `used`: one of the card's buttons was already confirmed.
 */
async function linkState(db: Db, claims: LinkClaims) {
  const tenant = await db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.id, claims.t), columns: { id: true, slug: true } });
  if (!tenant) return { state: 'dead' as const };
  const store = dbDecisionStore(db, claims.t);
  // The versions are read before the overview and compared again under the per-subscription lock (POST), so an edit of
  // the date that lands between the read and the insert refuses the tap instead of recording it.
  const seen = await store.versions(claims.s);
  const subscription = (await productOverview(loadConfig(), { id: tenant.id, slug: tenant.slug })).subscriptions.find(value => value.id === claims.s);
  const events = await store.read();
  const cardIndex = reservationIndex(events, claims);
  if (cardIndex < 0) return { state: 'dead' as const };
  const used = answered(events, claims, cardIndex);
  if (used) return { state: 'used' as const, choice: used.choice };
  // A link for a date that is no longer the subscription's (corrected since the card went out), for a row this tenant does
  // not own, or of a card that was never sent records nothing.
  const ownsConfig = tenant.slug === defaultTenantSlug();
  if (!subscription?.stableId || !decisionHolds(subscription, claims.p, claims.a, claims.c) || (subscription.origin === 'config' && !ownsConfig))
    return { state: 'dead' as const };
  return { state: 'open' as const, store, seen, subscription, ownsConfig };
}
const alreadyAnswered = (request: Request, claims: LinkClaims, choice: Choice | null) => page('Already answered', `<h1>Already answered</h1><p>This card for the charge on ${escape(claims.p)} was answered${choice ? ` (${escape(LABELS[choice])})` : ''}. Nothing new was recorded.</p>
<p>To change it, open <a href="${escape(dashboard(request))}">Zecori</a>.</p>`);

export async function GET(request: Request, { params }: { params: Promise<{ link: string }> }) {
  const { link: token } = await params;
  const secret = decisionSecret(); const db = getDb();
  const verdict = secret ? verifyLink(token, secret) : { ok: false as const, reason: 'invalid' as const };
  if (!verdict.ok || !db) return NextResponse.redirect(dashboard(request), { status: 303 });
  const { claims } = verdict;
  // The page offers Confirm only when the POST could record: never for a used, unsent or outdated card.
  let state: Awaited<ReturnType<typeof linkState>>;
  try { state = await linkState(db, claims); } catch { return NextResponse.redirect(dashboard(request), { status: 303 }); }
  if (state.state === 'used') return alreadyAnswered(request, claims, state.choice);
  if (state.state === 'dead') return NextResponse.redirect(dashboard(request), { status: 303 });
  return page(`${LABELS[claims.c]}?`, `<h1>${escape(LABELS[claims.c])}?</h1><p><strong>${escape(about(state.subscription))}</strong></p><p>Your choice for the charge on ${escape(claims.p)}. Nothing is recorded until you confirm.</p>
<form method="post"><button type="submit">Confirm ${escape(LABELS[claims.c])}</button></form>`);
}

export async function POST(request: Request, { params }: { params: Promise<{ link: string }> }) {
  const { link: token } = await params;
  const secret = decisionSecret(); const db = getDb();
  const verdict = secret ? verifyLink(token, secret) : { ok: false as const, reason: 'invalid' as const };
  if (!verdict.ok || !db) return NextResponse.redirect(dashboard(request), { status: 303 });
  const { claims } = verdict;
  let recorded = null; let subscription: ProductSubscription | null = null;
  try {
    const state = await linkState(db, claims);
    // A used card's second tap goes to the dashboard, as before (the GET page already said it was answered).
    if (state.state !== 'open') return NextResponse.redirect(dashboard(request), { status: 303 });
    subscription = state.subscription;
    const config = loadConfig();
    const result = await state.store.addChecked(
      { subscriptionId: claims.s, period: claims.p, kind: 'decision', choice: claims.c, source: 'link', actor: 'telegram', nonce: claims.n,
        detail: { anchor: claims.a ?? null, ...decisionTargets(config, claims.s, claims.c, { ownsConfig: state.ownsConfig }) } },
      // Expiry again under the lock: a tap that arrived before the end of the charge date but waited for the lock past
      // it records nothing (the default Keep may already stand for that date).
      (events, now) => {
        const cardIndex = reservationIndex(events, claims);
        return cardIndex >= 0 && !answered(events, claims, cardIndex) && unexpired(claims) && sameVersions(state.seen, now);
      });
    recorded = result.event;
  } catch { recorded = null; }
  // A null insert is a used nonce: the card was already answered (from this button or another one).
  if (!recorded || !subscription) return NextResponse.redirect(dashboard(request), { status: 303 });
  return page('Decision recorded', `<h1>${escape(LABELS[claims.c])}: recorded</h1><p><strong>${escape(about(subscription))}</strong></p><p>For the charge on ${escape(claims.p)}. ${claims.c === 'keep' ? 'Nothing else happens.' : claims.c === 'move' ? 'The workload moves off this plan at the end of the paid period.' : 'An agent will do this on the provider site and report back.'}</p>
<p>To change it, open <a href="${escape(dashboard(request))}">Zecori</a>.</p>`);
}
