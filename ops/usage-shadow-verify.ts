import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { getDb, resetDb, type Db } from '../src/lib/db';
import { compareUsageShadow, parityReportJson, type LegacyRollup } from '../src/lib/usage-shadow-parity';
import { readUsageCalendarPeriod, readUsageLast24Hours, readUsageProjectionState, usagePriceVersion } from '../src/lib/usage-projection';
import { loadUsagePricing } from './usage-pricing';

const USAGE = 'Usage: bun ops/usage-shadow-verify.ts TENANT_UUID PRICING_YAML IANA_TIMEZONE ROLLING_END_ISO [ROLLUP_STATE_SQLITE]';

function reportDate(end: string, timezone: string) {
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(end);
  const instant = new Date(end);
  if (!match || !Number.isFinite(+instant) || !Number.isFinite(Date.parse(match[1]))
      || new Date(match[1]).toISOString().slice(0, 10) !== match[1] || match[1].startsWith('0000')) {
    throw new Error('ROLLING_END_ISO must be an ISO timestamp with a UTC offset and at most six fractional digits');
  }
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    throw new Error('IANA_TIMEZONE must be a valid IANA timezone');
  }
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
  return `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`;
}

async function runUsageShadowCli(args: string[]) {
  const [tenantUuid, pricingPath, timezone, end, rollupState, ...extra] = args;
  if (!tenantUuid || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(tenantUuid)
      || !pricingPath || !timezone || !end || rollupState === '' || extra.length) {
    throw new Error(USAGE);
  }
  const tenant = tenantUuid.toLowerCase();
  const today = reportDate(end, timezone);
  const pricing = JSON.stringify(await loadUsagePricing(pricingPath));
  const db = getDb({ DATABASE_URL: process.env.ZECORI_USAGE_PROJECTION_DATABASE_URL });
  if (!db) throw new Error('Set ZECORI_USAGE_PROJECTION_DATABASE_URL to the app-role database URL');
  if (!process.env.AI_USAGE_LEDGER_DIR) {
    throw new Error('Set AI_USAGE_LEDGER_DIR to the append-only JSONL directory for the legacy rollup');
  }

  const postgres = await db.transaction(async transaction => {
    const tx = transaction as Db;
    const state = await readUsageProjectionState(tx, tenant);
    if (!state) throw new Error('No usage projection found for the tenant');
    if (state.timezone !== timezone) throw new Error('IANA_TIMEZONE does not match the stored projection timezone');
    if (state.priceVersion !== usagePriceVersion(pricing)) throw new Error('Pricing YAML does not match the stored projection price version');
    return {
      today: await readUsageCalendarPeriod(tx, tenant, 'day', today, end),
      month: await readUsageCalendarPeriod(tx, tenant, 'month', today, end),
      last_24h: await readUsageLast24Hours(tx, tenant, end),
    };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

  const rollupArgs = ['collector/ai-usage-report', '--rollup', '--shadow-end', end];
  if (rollupState) rollupArgs.push('--rollup-state', rollupState);
  let legacy: LegacyRollup;
  try {
    legacy = JSON.parse(execFileSync('python3', rollupArgs, {
      encoding: 'utf8',
      input: pricing,
      env: { ...process.env, AI_USAGE_TIMEZONE: timezone },
      stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    }));
  } catch {
    throw new Error('Legacy shadow rollup failed. Verify ledger access, timezone and SQLite state.');
  }

  const report = compareUsageShadow(legacy, postgres);
  console.log(parityReportJson(report));
  return report.ok ? 0 : 1;
}

export async function main(args = process.argv.slice(2)) {
  try {
    return await runUsageShadowCli(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Usage shadow verification failed');
    return 1;
  } finally {
    await resetDb();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().then(code => { process.exitCode = code; });
}
