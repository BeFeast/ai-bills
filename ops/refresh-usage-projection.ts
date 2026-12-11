import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { getDb, resetDb } from '../src/lib/db';
import { refreshUsageProjection } from '../src/lib/usage-projection';

async function main() {
  const [tenant, pricingPath, timezone, ...extra] = process.argv.slice(2);
  if (!tenant || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(tenant) || !pricingPath || !timezone || extra.length) {
    throw new Error('Usage: bun ops/refresh-usage-projection.ts TENANT_UUID PRICING_YAML IANA_TIMEZONE');
  }
  const db = getDb({ DATABASE_URL: process.env.ZECORI_USAGE_PROJECTION_DATABASE_URL });
  if (!db) throw new Error('Set ZECORI_USAGE_PROJECTION_DATABASE_URL to the app-role database URL');

  const source = await readFile(pricingPath, 'utf8').catch(() => { throw new Error('Cannot read the pricing file'); });
  let pricing;
  try { pricing = parse(source); } catch { throw new Error('Invalid pricing YAML'); }
  const record = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  if (!record(pricing) || !record(pricing.models) || (pricing.defaults !== undefined && !record(pricing.defaults))) {
    throw new Error('Pricing YAML must contain a models map and may contain a defaults map');
  }
  try {
    const state = await refreshUsageProjection(db, tenant.toLowerCase(), {
      pricing: { models: pricing.models, defaults: record(pricing.defaults) ? pricing.defaults : {} }, timezone,
    });
    console.log(JSON.stringify({ priceVersion: state.priceVersion, refreshedAt: state.refreshedAt }));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Usage observations are missing')) throw error;
    throw new Error('Usage refresh failed. Verify database access, migrations, timezone and pricing.');
  } finally {
    await resetDb();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
