import { NextResponse } from 'next/server';
import { sourceHealth } from '@/lib/source-health';
import { loadConfig } from '@/lib/config';
import { defaultTenantSlug, getDb } from '@/lib/db';
import { readSnapshot } from '@/lib/storage';

export const dynamic = 'force-dynamic';

/** Public liveness: health of the instance's default tenant, from the database when that is the source. */
export async function GET() {
  let snapshot: unknown = {};
  const db = getDb();
  if (db) {
    try {
      const tenant = await db.query.tenants.findFirst({ where: (table, { eq }) => eq(table.slug, defaultTenantSlug()), columns: { id: true } });
      if (tenant) snapshot = (await readSnapshot(loadConfig(), tenant)).body;
    } catch { snapshot = {}; }
  }
  return NextResponse.json(sourceHealth(Date.now(), snapshot), { headers: { 'cache-control': 'no-store' } });
}
