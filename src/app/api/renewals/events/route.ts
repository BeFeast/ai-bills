import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { DecisionInputError, dbDecisionStore, decisionInForce, decisionLapse, reservationAllowed, sameVersions, validateCollectorEvent } from '@/lib/decisions';
import { defaultTenantSlug } from '@/lib/db';
import { loadConfig } from '@/lib/config';
import { productOverview } from '@/lib/overview';
import { readBounded } from '@/lib/snapshot-ingest';
import { requireTenant } from '@/lib/tenant';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'cache-control': 'no-store' };

/**
 * Collector report (ingest token only): a card or reminder reserved or sent, a card acknowledged, a decision's execution
 * step (`started`, `task_created`, `done`). Append-only.
 * Reservations and execution starts are checked against the current subscription in the same locked transaction as the
 * insert (409 when refused): a card planned before an edit is not sent, a resend of a message another pass already
 * delivered is not sent, and an execution starts only for the decision in force.
 */
export async function POST(request: Request) {
  const { tenant, forbidden } = await requireTenant(); if (forbidden) return forbidden;
  if (tenant.access !== 'ingest' || !tenant.id) return NextResponse.json({ error: 'Forbidden', reason: 'Collector token required' }, { status: 403, headers });
  const db = getDb();
  if (!db) return NextResponse.json({ error: 'Renewal decisions need the database' }, { status: 503, headers });
  try {
    const read = await readBounded(request, 16_000);
    if (!read.ok) throw new DecisionInputError('Event is too large');
    const event = validateCollectorEvent(JSON.parse(read.text));
    const store = dbDecisionStore(db, tenant.id);
    const reservation = event.kind === 'card_sent' || event.kind === 'reminder_sent' || event.kind === 'resend';
    const start = event.kind === 'execution' && event.detail.state === 'started';
    if (reservation || start) {
      // The overview is read first (outside the lock, so no second pool connection is held under it); inside the locked
      // transaction the versions it was built from are compared, and a change since then refuses the write.
      // Checked on every start, a retry included: a decision recorded meanwhile either lands before the check (and
      // refuses the start) or after the start.
      const seen = await store.versions(event.subscriptionId);
      const subscription = (await productOverview(loadConfig(), tenant)).subscriptions.find(value => value.id === event.subscriptionId);
      const owned = subscription?.origin !== 'config' || tenant.slug === defaultTenantSlug();
      const result = await store.addChecked(event, (events, now) => {
        // A saved edit, a new snapshot or a journal record since the overview was read: the schedule may have changed.
        if (!sameVersions(seen, now) || !owned) return false;
        if (reservation) return reservationAllowed(event, events, subscription);
        // The decision in force for the period, held for the current schedule (a Move also once the plan was cancelled).
        const decision = decisionInForce(events, subscription, event.subscriptionId, event.period);
        if (!decision || decision.id !== event.detail.decisionId) return false;
        // The executor names the schedule version it was given (the plan's): an edit since then refuses the start, so an
        // agent re-asking with it right before acting on the provider learns the decision is gone.
        if (event.detail.anchor !== decision.detail.anchor) return false;
        // Carried out once: a plan fetched before the `done` report must not run it again. `task_created` is not `done`:
        // it hands the decision to an agent, whose own `started` (this check) and `done` follow it.
        if (events.some(other => other.kind === 'execution' && other.detail.decisionId === decision.id && other.detail.state === 'done')) return false;
        // Charged before it was carried out (a Cancel or Downgrade), or replaced by a decision about a later charge: the
        // agent re-asking right before it acts learns it is no longer to be done.
        return !decisionLapse(events, subscription, decision);
      });
      if (!result.allowed) return NextResponse.json({ recorded: false, allowed: false, reason: reservation ? 'Card superseded, changed or already delivered' : 'Decision superseded or its date changed' }, { status: 409, headers });
      return NextResponse.json({ recorded: Boolean(result.event), allowed: true, id: result.event?.id ?? null }, { headers });
    }
    const stored = await store.add(event);
    return NextResponse.json({ recorded: Boolean(stored), id: stored?.id ?? null }, { headers });
  } catch (error) {
    const input = error instanceof DecisionInputError || error instanceof SyntaxError;
    return NextResponse.json({ error: input ? (error as Error).message : 'Event could not be recorded' }, { status: input ? 400 : 503, headers });
  }
}
