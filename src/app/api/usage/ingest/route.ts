import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { bearerDigest, readBounded } from '@/lib/snapshot-ingest';
import { collectorViewerForbidden, tenantForIngestDigest } from '@/lib/tenant';
import { ingestUsageBatch, MAX_USAGE_BATCH_BYTES, parseUsageBatch, UsageObservationConflict } from '@/lib/usage-ingest';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'cache-control': 'no-store' };

export async function POST(request: Request) {
  try {
    const forbidden = await collectorViewerForbidden();
    if (forbidden) return forbidden;
    const digest = bearerDigest(request.headers.get('authorization'));
    if (!digest) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
    const db = getDb();
    if (!db) return NextResponse.json({ error: 'Usage ingest unavailable' }, { status: 503, headers });

    const tenant = await tenantForIngestDigest(db, digest);
    if (!tenant) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
    // This header is an assertion from the outbox. Only the bearer grants tenant access.
    if (request.headers.get('x-zecori-tenant') !== tenant.id) {
      return NextResponse.json({ error: 'Tenant mismatch' }, { status: 403, headers });
    }
    const body = await readBounded(request, MAX_USAGE_BATCH_BYTES);
    if (!body.ok) return NextResponse.json({ error: 'Batch too large' }, { status: 413, headers });
    const observations = parseUsageBatch(body.text);
    if (!observations) return NextResponse.json({ error: 'Invalid usage batch' }, { status: 400, headers });

    const inserted = await ingestUsageBatch(db, tenant.id, observations);
    // withTenant has committed before issuing a receipt. Retries get a receipt
    // for the same payload even when every observation already exists.
    const batchSha256 = createHash('sha256').update(body.text).digest('hex');
    return NextResponse.json({ committed: true, batchSha256, inserted }, { headers });
  } catch (error) {
    if (error instanceof UsageObservationConflict) {
      return NextResponse.json({ error: error.message }, { status: 409, headers });
    }
    // DB/driver errors can contain query parameters. Keep them out of logs and responses.
    return NextResponse.json({ error: 'Usage ingest unavailable' }, { status: 503, headers });
  }
}
