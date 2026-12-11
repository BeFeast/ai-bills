import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { getDb, resetDb } from '../src/lib/db';
import { compareUsageShadow, parityReportJson, type LegacyRollup } from '../src/lib/usage-shadow-parity';
import { readUsageCalendarPeriod, readUsageLast24Hours } from '../src/lib/usage-projection';

async function main() {
  const [tenant, pricingPath, timezone, end, rollupState, ...extra] = process.argv.slice(2);
  if (!tenant || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(tenant)
      || !pricingPath || !timezone || !end || extra.length) {
    throw new Error('Usage: bun ops/usage-shadow-verify.ts TENANT_UUID PRICING_YAML IANA_TIMEZONE ROLLING_END_ISO [ROLLUP_STATE_SQLITE]');
  }
  const db = getDb({ DATABASE_URL: process.env.ZECORI_USAGE_PROJECTION_DATABASE_URL });
  if (!db) throw new Error('Set ZECORI_USAGE_PROJECTION_DATABASE_URL to the app-role database URL');
  if (!process.env.AI_USAGE_LEDGER_DIR) {
    throw new Error('Set AI_USAGE_LEDGER_DIR to the append-only JSONL directory for the legacy rollup');
  }

  const source = await readFile(pricingPath, 'utf8').catch(() => { throw new Error('Cannot read the pricing file'); });
  let pricing;
  try { pricing = parse(source); } catch { throw new Error('Invalid pricing YAML'); }
  const models = pricing?.models;
  if (!models || typeof models !== 'object') throw new Error('Pricing YAML must contain a models map');

  const rollupArgs = ['collector/ai-usage-report', '--rollup'];
  if (rollupState) rollupArgs.push('--rollup-state', rollupState);
  const legacy = JSON.parse(execFileSync('python3', rollupArgs, {
    encoding: 'utf8',
    env: { ...process.env, AI_USAGE_PRICING_FILE: pricingPath },
  })) as LegacyRollup;

  void timezone;
  void models;
  const todayKey = end.slice(0, 10);
  const postgres = {
    today: await readUsageCalendarPeriod(db, tenant.toLowerCase(), 'day', todayKey),
    month: await readUsageCalendarPeriod(db, tenant.toLowerCase(), 'month', todayKey),
    last_24h: await readUsageLast24Hours(db, tenant.toLowerCase(), end),
  };
  const report = compareUsageShadow(legacy, postgres);
  console.log(parityReportJson(report));
  if (!report.ok) process.exitCode = 1;
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Usage shadow verification failed');
  process.exitCode = 1;
}).finally(async () => {
  await resetDb();
});