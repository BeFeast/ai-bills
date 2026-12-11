import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { eq, sql, type SQL } from 'drizzle-orm';
import { usageProjectionState, type UsageDimensions } from '@/db/schema';
import { withTenant, type Db } from './db';

type Pricing = { defaults?: Record<string, unknown>; models?: Record<string, unknown> };
type SnapshotRow = { source_id: string; source_event_id: string; content_hash: string | null };
type RefreshOptions = { timezone: string; pricing: Pricing };
const BATCH_SIZE = 1000;

async function rows<T extends Record<string, unknown>>(db: Db, query: SQL): Promise<T[]> {
  const result = await db.execute<T>(query) as unknown as T[] | { rows: T[] };
  return Array.isArray(result) ? result : result.rows;
}

async function writeSnapshot(tx: Db, path: string, pricing: string) {
  const file = await open(path, 'wx', 0o600);
  try {
    await file.writeFile(pricing + '\n');
    let after = sql`true`;
    while (true) {
      const batch = await rows<SnapshotRow>(tx, sql`
        select * from pg_temp.usage_projection_input
        where ${after} order by source_id, source_event_id limit ${BATCH_SIZE}
      `);
      if (!batch.length) break;
      if (batch.some(row => !row.content_hash)) {
        throw new Error('Usage observations are missing reconciliation evidence. Replay the source JSONL with the updated collector.');
      }
      await file.writeFile(batch.map(row => JSON.stringify(row)).join('\n') + '\n');
      const last = batch[batch.length - 1];
      after = sql`(source_id, source_event_id) > (${last.source_id}, ${last.source_event_id})`;
    }
  } finally {
    await file.close();
  }
}

async function projectSnapshot(input: string, output: string, scratch: string) {
  const file = await open(output, 'wx', 0o600);
  try {
    await new Promise<void>((resolve, reject) => {
      const worker = spawn('python3', [join(process.cwd(), 'collector/usage-postgres-project.py'), input], {
        env: { NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, TMPDIR: scratch },
        stdio: ['ignore', file.fd, 'ignore'],
      });
      worker.once('error', reject);
      worker.once('close', code => code === 0 ? resolve() : reject(new Error('Usage reconciliation worker failed')));
    });
  } finally {
    await file.close();
  }
}

async function loadAttempts(tx: Db, path: string, tenantId: string) {
  const reader = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  async function insert(batch: string[]) {
    await tx.execute(sql`
      insert into pg_temp.usage_projection_next
      select * from jsonb_populate_recordset(null::pg_temp.usage_projection_next, ${'[' + batch.join(',') + ']'}::jsonb)
    `);
  }
  let batch: string[] = [];
  for await (const line of reader) {
    batch.push(JSON.stringify({ ...JSON.parse(line), tenant_id: tenantId }));
    if (batch.length === BATCH_SIZE) {
      await insert(batch);
      batch = [];
    }
  }
  if (batch.length) await insert(batch);
}

const dimensions = sql`jsonb_build_object(
  'clientKeyId', client_key_id, 'provider', provider, 'accountId', account_id,
  'model', model, 'sourceId', source_id, 'status', reconciliation_status
)`;
const attemptMetrics = sql`
  count(*) as requests, count(*) filter (where failed) as failed,
  count(*) filter (where rate_limited) as rate_limited,
  count(*) filter (where not token_usage_known) as token_usage_unknown,
  count(*) filter (where api_equivalent_micros is null) as api_unknown,
  coalesce(sum(input_uncached), 0) as input_uncached, coalesce(sum(cache_read), 0) as cache_read,
  coalesce(sum(cache_write), 0) as cache_write, coalesce(sum(output_total), 0) as output_total,
  sum(api_equivalent_micros) as priced_api_micros, sum(estimated_api_micros) as estimated_api_micros
`;

async function replaceChangedAttempts(tx: Db, tenantId: string) {
  await tx.execute(sql`
    create temporary table usage_projection_delta on commit drop as
    select coalesce(old.attempt_id, next.attempt_id) as attempt_id,
           old.observed_at as old_time, next.observed_at as next_time
    from (select * from usage_attempts where tenant_id = ${tenantId}) old
    full join pg_temp.usage_projection_next next using (attempt_id)
    where row(old.*) is distinct from row(next.*)
  `);
  await tx.execute(sql`
    delete from usage_attempts old using pg_temp.usage_projection_delta delta
    where old.tenant_id = ${tenantId} and old.attempt_id = delta.attempt_id
  `);
  await tx.execute(sql`
    insert into usage_attempts select next.* from pg_temp.usage_projection_next next
    join pg_temp.usage_projection_delta delta using (attempt_id)
  `);
}

async function rebuildBuckets(tx: Db, tenantId: string, timezone: string, full: boolean) {
  for (const grain of ['hour', 'day'] as const) {
    const zone = grain === 'hour' ? 'UTC' : timezone;
    await tx.execute(sql`
      create temporary table usage_dirty_buckets on commit drop as
      select distinct date_trunc(${grain}, time, ${zone}) as bucket_start
      from (${full ? sql`select observed_at as time from usage_attempts where tenant_id = ${tenantId}`
        : sql`select old_time as time from pg_temp.usage_projection_delta
               union all select next_time from pg_temp.usage_projection_delta`}) times
      where time is not null
    `);
    await tx.execute(sql`
      delete from usage_aggregates
      where tenant_id = ${tenantId} and grain = ${grain}
        and (${full} or bucket_start in (select bucket_start from pg_temp.usage_dirty_buckets))
    `);
    const membership = grain === 'hour'
      ? sql`observed_at >= bucket_start and observed_at < bucket_start + interval '1 hour'`
      : sql`
          observed_at >= bucket_start - interval '1 day' and observed_at < bucket_start + interval '2 days'
          and date_trunc('day', observed_at, ${zone}) = bucket_start
        `;
    await tx.execute(sql`
      insert into usage_aggregates (tenant_id, grain, bucket_start, dimensions, requests, failed, rate_limited,
        token_usage_unknown, api_unknown, input_uncached, cache_read, cache_write, output_total,
        priced_api_micros, estimated_api_micros)
      select attempts.tenant_id, ${grain}, bucket_start, ${dimensions}, ${attemptMetrics}
      from pg_temp.usage_dirty_buckets
      join usage_attempts attempts on ${membership}
      where attempts.tenant_id = ${tenantId}
      group by attempts.tenant_id, bucket_start, 4
    `);
    await tx.execute(sql`drop table pg_temp.usage_dirty_buckets`);
  }
}

/** Refresh one tenant from one committed observation snapshot. The ingest writer can continue appending. */
export async function refreshUsageProjection(db: Db, tenantId: string, { pricing, timezone }: RefreshOptions) {
  const serializedPrices = JSON.stringify(pricing);
  const priceVersion = usagePriceVersion(serializedPrices);
  const scratch = await mkdtemp(join(tmpdir(), 'usage-projection-'));
  try {
    return await withTenant(db, tenantId, async tx => {
      // Take the lock before selecting current state or snapshotting ledger rows.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${tenantId}::uuid::text, 174))`);
      await tx.execute(sql`select timezone(${timezone}, now())`);
      const [previous] = await tx.select().from(usageProjectionState).where(eq(usageProjectionState.tenantId, tenantId));
      await tx.execute(sql`
        create temporary table usage_projection_input on commit drop as
        select o.source_id, o.source_event_id, o.client_key_id, o.provider, o.account_id,
          o.model, o.transport, o.failed, o.token_usage_known, o.observed_at::text,
          o.input_uncached::text, o.cache_read::text, o.cache_write::text, o.output_total::text,
          o.ledger_schema_version, o.native_kind,
          o.correlation_identity_hash, o.attempt_identity_hash, o.upstream_identity_hash,
          o.request_identity_hash, o.native_identity_hash, e.fingerprint_hash as projection_fingerprint,
          e.content_hash, e.token_subtotal_known, e.rate_limited, e.account_present, e.auth_type, e.billing_mode
        from usage_observations o
        left join usage_observation_evidence e using (tenant_id, source_id, source_event_id)
        where o.tenant_id = ${tenantId} and not o.is_terminal
      `);
      await tx.execute(sql`alter table pg_temp.usage_projection_input add primary key (source_id, source_event_id)`);
      await tx.execute(sql`create temporary table usage_projection_next (like usage_attempts) on commit drop`);
      await tx.execute(sql`alter table pg_temp.usage_projection_next add primary key (attempt_id)`);

      const input = join(scratch, 'observations.ndjson');
      const output = join(scratch, 'attempts.ndjson');
      await writeSnapshot(tx, input, serializedPrices);
      await projectSnapshot(input, output, scratch);
      await loadAttempts(tx, output, tenantId);
      await replaceChangedAttempts(tx, tenantId);
      await rebuildBuckets(tx, tenantId, timezone, previous?.timezone !== timezone);

      const state = { priceVersion, timezone, refreshedAt: sql`clock_timestamp()` };
      const [refreshed] = await tx.insert(usageProjectionState).values({ tenantId, ...state })
        .onConflictDoUpdate({ target: usageProjectionState.tenantId, set: state }).returning();
      return refreshed;
    });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function usagePriceVersion(serializedPricing: string) {
  return createHash('sha256').update(serializedPricing).digest('hex');
}

export async function readUsageProjectionState(db: Db, tenantId: string) {
  return withTenant(db, tenantId, async tx => {
    const [state] = await tx.select().from(usageProjectionState).where(eq(usageProjectionState.tenantId, tenantId));
    return state;
  });
}

export type UsageWindowGroup = {
  dimensions: UsageDimensions;
  requests: string; failed: string; rate_limited: string; token_usage_unknown: string; api_unknown: string;
  input_uncached: string; cache_read: string; cache_write: string; output_total: string;
  priced_api_micros: string | null; estimated_api_micros: string | null; api_equivalent_micros: string | null;
  untimed_requests?: string;
};

const bucketMetrics = sql`requests, failed, rate_limited, token_usage_unknown, api_unknown,
  input_uncached, cache_read, cache_write, output_total, priced_api_micros, estimated_api_micros`;
const windowTotals = sql`dimensions, sum(requests)::text as requests, sum(failed)::text as failed,
  sum(rate_limited)::text as rate_limited, sum(token_usage_unknown)::text as token_usage_unknown,
  sum(api_unknown)::text as api_unknown, sum(input_uncached)::text as input_uncached,
  sum(cache_read)::text as cache_read, sum(cache_write)::text as cache_write,
  sum(output_total)::text as output_total, sum(priced_api_micros)::text as priced_api_micros,
  sum(estimated_api_micros)::text as estimated_api_micros,
  case when sum(api_unknown) = 0 and dimensions ->> 'status' is null
    then sum(priced_api_micros)::text end as api_equivalent_micros`;

/** Read the local day or month through the report date, optionally stopping at an exclusive end on that date. */
export async function readUsageCalendarPeriod(db: Db, tenantId: string, period: 'day' | 'month', today: string, end?: string) {
  return withTenant(db, tenantId, tx => rows<UsageWindowGroup & { untimed_requests: string }>(tx, sql`
    with bounds as (
      select date_trunc(${period}, ${today}::date::timestamp) at time zone timezone as lo,
        ${today}::date::timestamp at time zone timezone as today_start,
        (${today}::date + 1)::timestamp at time zone timezone as tomorrow_start
      from usage_projection_state where tenant_id = ${tenantId}
    ), pieces as (
      select dimensions, ${bucketMetrics}, 0 as untimed_requests
      from usage_aggregates cross join bounds
      where tenant_id = ${tenantId} and grain = 'day' and bucket_start >= lo
        and bucket_start < ${end === undefined ? sql`tomorrow_start` : sql`today_start`}
      union all
      select ${dimensions}, ${attemptMetrics}, count(*) filter (where observed_at is null) as untimed_requests
      from usage_attempts cross join bounds
      where tenant_id = ${tenantId} and (observed_at is null ${end === undefined ? sql`` : sql`
        or (observed_at >= today_start and observed_at < least(${end}::timestamptz, tomorrow_start))`})
      group by 1
    )
    select ${windowTotals}, sum(untimed_requests)::text as untimed_requests
    from pieces group by dimensions order by dimensions
  `));
}

/** Read [end - 24 hours, end) from full UTC buckets plus attempts in both partial hours. */
export async function readUsageLast24Hours(db: Db, tenantId: string, end: string): Promise<UsageWindowGroup[]> {
  return withTenant(db, tenantId, tx => rows<UsageWindowGroup>(tx, sql`
    with window_end as (select ${end}::timestamptz as hi),
    bounds as (
      select hi - interval '24 hours' as lo, hi from window_end
    ), full_hours as (
      select lo, hi, date_trunc('hour', lo, 'UTC') +
        case when lo = date_trunc('hour', lo, 'UTC') then interval '0' else interval '1 hour' end as first,
        date_trunc('hour', hi, 'UTC') as last
      from bounds
    ), pieces as (
      select dimensions, ${bucketMetrics}
      from usage_aggregates cross join full_hours
      where tenant_id = ${tenantId} and grain = 'hour' and bucket_start >= first and bucket_start < last
      union all
      select ${dimensions}, ${attemptMetrics}
      from usage_attempts cross join full_hours
      where tenant_id = ${tenantId} and ((observed_at >= lo and observed_at < first)
        or (observed_at >= last and observed_at < hi))
      group by 1
    )
    select ${windowTotals} from pieces group by dimensions order by dimensions
  `));
}
