import { and, eq, getTableColumns, sql } from 'drizzle-orm';
import { usageObservationEvidence, usageObservations } from '@/db/schema';
import { withTenant, type Db } from './db';

export const MAX_USAGE_BATCH_ROWS = 250;
export const MAX_USAGE_BATCH_BYTES = 512 * 1024;

type Evidence = Omit<typeof usageObservationEvidence.$inferInsert, 'tenantId' | 'sourceId' | 'sourceEventId'>;
type Observation = Omit<typeof usageObservations.$inferInsert, 'tenantId' | 'receivedAt'> & { evidence?: Evidence };
type Check<T> = (value: unknown) => value is T;

export class UsageObservationConflict extends Error {
  constructor() { super('Usage evidence does not match the stored observation'); }
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const matches = (pattern: RegExp): Check<string> =>
  (value): value is string => typeof value === 'string' && pattern.test(value);
const digest = matches(/^[0-9a-f]{64}$/);
const source = (value: unknown): value is string => value === 'proxy' || value === 'direct';
const flag = (value: unknown): value is boolean => typeof value === 'boolean';
const version = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647;
const timestamp = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?Z$/.test(value) &&
  !value.startsWith('0000') &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 19) === value.slice(0, 19);

// Match the collector's typed accounting codes and model names. All opaque
// identities travel as digests; arbitrary strings and nested payloads are excluded.
const credentialShape = /(?:^|[._:/@+\[\]-])(?:sk|pk|rk|ak)[-_]|[A-Za-z0-9]{24}/i;
const code = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9_.-]{0,63}$/.test(value) && !credentialShape.test(value);
const model = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@+\[\]-]{0,127}$/.test(value) &&
  /[A-Za-z]/.test(value) && !credentialShape.test(value);
const int64 = (value: unknown): value is string =>
  typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;

const optional = {
  observedAt: timestamp, clientKeyId: digest, accountId: digest, provider: code,
  model, transport: code, failed: flag, tokenUsageKnown: flag, partitionId: digest,
  ledgerSchemaVersion: version, nativeKind: code, isTerminal: flag,
  upstreamIdentityHash: digest, correlationIdentityHash: digest, attemptIdentityHash: digest,
  requestIdentityHash: digest, nativeIdentityHash: digest, fingerprintHash: digest,
};
const integers = ['sourceOffset', 'inputUncached', 'cacheRead', 'cacheWrite', 'outputTotal'] as const;
const typedFields = [...Object.keys(optional) as (keyof typeof optional)[], ...integers];
const evidenceFlags = ['tokenSubtotalKnown', 'rateLimited', 'accountPresent'] as const;
const evidenceFields = ['contentHash', 'authType', 'billingMode', 'projectionFingerprintHash', ...evidenceFlags];
const fields = new Set(['sourceId', 'sourceEventId', ...Object.keys(optional), ...integers,
  ...evidenceFields]);

export function parseUsageBatch(raw: string): Observation[] | null {
  let batch: unknown;
  try { batch = JSON.parse(raw); } catch { return null; }
  if (!object(batch) || Object.keys(batch).length !== 1 || !Array.isArray(batch.observations) ||
    batch.observations.length < 1 || batch.observations.length > MAX_USAGE_BATCH_ROWS) return null;

  const observations: Observation[] = [];
  for (const row of batch.observations as unknown[]) {
    if (!object(row) || Object.keys(row).some(key => !fields.has(key)) ||
      !source(row.sourceId) || !digest(row.sourceEventId)) return null;

    const observation: Observation = { sourceId: row.sourceId, sourceEventId: row.sourceEventId };
    if (evidenceFields.some(key => Object.hasOwn(row, key))) {
      const { contentHash, tokenSubtotalKnown, rateLimited, accountPresent, authType, billingMode,
        projectionFingerprintHash } = row;
      if (!digest(contentHash) || !flag(tokenSubtotalKnown) || !flag(rateLimited) || !flag(accountPresent) ||
          (authType !== undefined && !code(authType)) || (billingMode !== undefined && !code(billingMode)) ||
          (projectionFingerprintHash !== undefined && !digest(projectionFingerprintHash))) return null;
      observation.evidence = { contentHash, tokenSubtotalKnown, rateLimited, accountPresent, authType, billingMode,
        fingerprintHash: projectionFingerprintHash ?? (digest(row.fingerprintHash) ? row.fingerprintHash : undefined) };
    }
    for (const [key, check] of Object.entries(optional)) {
      if (!Object.hasOwn(row, key)) continue;
      if (!check(row[key])) return null;
      Object.assign(observation, { [key]: row[key] });
    }
    for (const key of integers) {
      if (!Object.hasOwn(row, key)) continue;
      if (!int64(row[key])) return null;
      observation[key] = BigInt(row[key]);
    }
    observations.push(observation);
  }
  return observations;
}

async function verifyEvidenceReplay(tx: Db, tenantId: string, observations: Observation[]) {
  const { sourceId, sourceEventId, observedAt } = usageObservations;
  const keys = sql.join(observations.map(row => sql`(${row.sourceId}, ${row.sourceEventId})`), sql`, `);
  const stored = await tx.select({
    ...getTableColumns(usageObservations),
    observedAt: sql<string | null>`to_char(${observedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  }).from(usageObservations).where(and(eq(usageObservations.tenantId, tenantId),
    sql`(${sourceId}, ${sourceEventId}) in (${keys})`));
  const byKey = new Map(stored.map(row => [`${row.sourceId}:${row.sourceEventId}`, row]));
  for (const row of observations) {
    const previous = byKey.get(`${row.sourceId}:${row.sourceEventId}`);
    const expected: Observation = { tokenUsageKnown: false, isTerminal: false, ...row };
    // PostgreSQL preserves all six fractional digits, including sub-millisecond values.
    expected.observedAt = row.observedAt?.replace(/(?:\.(\d{1,6}))?Z$/, (_, fraction = '') => `.${fraction.padEnd(6, '0')}Z`);
    if (!previous || typedFields.some(key => previous[key] !== (expected[key] ?? null))) {
      throw new UsageObservationConflict();
    }
  }
}

export async function ingestUsageBatch(db: Db, tenantId: string, observations: Observation[]): Promise<number> {
  return withTenant(db, tenantId, async tx => {
    const inserted = await tx.insert(usageObservations).values(observations.map(({ evidence, ...row }) => ({ ...row, tenantId })))
      .onConflictDoNothing({ target: [usageObservations.tenantId, usageObservations.sourceId, usageObservations.sourceEventId] })
      .returning({ id: usageObservations.sourceEventId });
    const withEvidence = observations.filter(row => row.evidence);
    if (withEvidence.length) {
      // Read after INSERT so concurrent conflicts and duplicate keys in this batch resolve to the stored row.
      if (inserted.length !== observations.length) await verifyEvidenceReplay(tx, tenantId, withEvidence);
      const evidence = withEvidence.map(({ evidence, sourceId, sourceEventId }) => ({ ...evidence!, tenantId, sourceId, sourceEventId }));
      await tx.insert(usageObservationEvidence).values(evidence).onConflictDoNothing();
    }
    return inserted.length;
  });
}
