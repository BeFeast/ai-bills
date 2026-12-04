import { NextResponse } from 'next/server';
import { productOverview } from '@/lib/overview';
import { loadConfig } from '@/lib/config';
import { hasAllowedOrigin } from '@/lib/request-origin';
import { saveSubscriptionOverride, SubscriptionInputError, SubscriptionBusyError, SubscriptionStoreError } from '@/lib/subscription-overrides';
import { requireTenant } from '@/lib/tenant';
import { overridesStoreFor } from '@/lib/storage';
import { getDb } from '@/lib/db';
import { decisionSummaries } from '@/lib/decisions';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'cache-control': 'no-store' };
export async function GET() {
  const { tenant, forbidden } = await requireTenant({ viewer: 'stored' }); if (forbidden) return forbidden;
  const overview = await productOverview(undefined, tenant);
  overview.decisions = await decisionSummaries(getDb(), tenant.id, overview.subscriptions);
  if (tenant.role === 'viewer' && overview.links) overview.links.proxyManagementUrl = null;
  // A cancel page can be a signed provider link: account actions stay with members.
  if (tenant.role === 'viewer') for (const subscription of overview.subscriptions) subscription.cancelUrl = null;
  // Unmatched statement and receipt lines are the operator's to map; a viewer gets none of them.
  if (tenant.role === 'viewer') delete overview.unknownCharges;
  return NextResponse.json(overview, { headers });
}
export async function PATCH(request: Request) {
  const { tenant, forbidden } = await requireTenant(); if (forbidden) return forbidden;
  if (!hasAllowedOrigin(request)) return NextResponse.json({ error: 'Cross-origin subscription changes are not allowed' }, { status: 403, headers });
  try {
    const text = await request.text();
    if (text.length > 16_000) throw new SubscriptionInputError('Subscription update is too large');
    const config = loadConfig();
    await saveSubscriptionOverride(config, JSON.parse(text), await productOverview(config, tenant), overridesStoreFor(tenant));
    const updated = await productOverview(config, tenant);
    updated.decisions = await decisionSummaries(getDb(), tenant.id, updated.subscriptions);
    return NextResponse.json(updated, { headers });
  } catch (error) {
    const input = error instanceof SubscriptionInputError || error instanceof SyntaxError;
    const conflict = error instanceof SubscriptionBusyError;
    const unconfigured = error instanceof SubscriptionStoreError;
    return NextResponse.json({ error: input || conflict || unconfigured ? (error as Error).message : 'Subscription update could not be saved' }, { status: input ? 400 : conflict ? 409 : 503, headers });
  }
}
