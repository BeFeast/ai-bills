import { NextResponse } from 'next/server';
import { defaultTenantSlug } from '@/lib/db';
import { authMode } from '@/lib/hosted-auth';
import { hasAllowedOrigin } from '@/lib/request-origin';
import { readSnapshot } from '@/lib/storage';
import { requireTenant } from '@/lib/tenant';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = { 'cache-control': 'no-store' };
const routes = {
  GET: ['t3/state'],
  POST: ['t3/switch', 't3/restore', 'failover/mode'],
};

function error(message: string, status: number) {
  return NextResponse.json({ error: message }, { status, headers });
}

async function forward(request: Request, context: { params: Promise<{ path: string[] }> }) {
  const { tenant, forbidden } = await requireTenant(); if (forbidden) return forbidden;
  const segments = (await context.params).path;
  const path = segments.join('/');
  const method = request.method as keyof typeof routes;
  if (segments.length !== 2 || !routes[method]?.includes(path)) return error('Unknown devctl operation', 404);
  // The configured upstream is shared infrastructure, scoped to its operator tenant.
  if (tenant.access !== 'session' || tenant.slug !== defaultTenantSlug() || tenant.role !== 'admin') return error('Forbidden', 403);
  if (method === 'POST' && !hasAllowedOrigin(request)) return error('Cross-origin control changes are not allowed', 403);

  const base = process.env.DEVCTL_CONTROL_URL;
  if (!base) return error('Devctl control is not configured', 503);
  if (authMode() !== 'clerk') return error('Devctl control requires dashboard authentication', 503);

  let body: string | undefined;
  if (method === 'POST') {
    try {
      body = await request.text();
      if (body.length > 256_000) return error('Control request is too large', 413);
      const parsed: unknown = JSON.parse(body);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return error('Expected a JSON object', 400);
    } catch {
      return error('Expected a JSON object', 400);
    }
  }

  try {
    const url = new URL(base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('Invalid control URL');
    }
    url.pathname = `${url.pathname.replace(/\/$/, '')}/control/${path}`;
    const token = process.env.DEVCTL_CONTROL_TOKEN;
    // Force can cancel a queued run and stop a thread before switching its provider.
    const timeout = method === 'POST' && segments[0] === 't3' ? 45_000 : 8_000;
    const response = await fetch(url, {
      method, body, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    if (method === 'GET' && response.status >= 500) throw new Error('Control state unavailable');
    if (response.status === 204) return new NextResponse(null, { status: 204, headers });
    return NextResponse.json(await response.json(), { status: response.status, headers });
  } catch {
    if (method === 'GET') {
      try {
        const snapshot = await readSnapshot(undefined, tenant);
        const state = (snapshot.body as { t3_orchestration?: unknown } | null)?.t3_orchestration;
        if (state && typeof state === 'object' && !Array.isArray(state)) {
          return NextResponse.json(state, { headers: { ...headers, 'x-zecori-state-source': 'snapshot' } });
        }
      } catch {
        // The snapshot is best-effort when the live control service is unavailable.
      }
    }
    return error('Devctl control service unavailable', 502);
  }
}

export const GET = forward;
export const POST = forward;
