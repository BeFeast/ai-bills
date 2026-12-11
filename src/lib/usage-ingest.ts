import { usageObservationEvidence, usageObservations } from '@/db/schema';
import { withTenant, type Db } from './db';

export const MAX_USAGE_BATCH_ROWS = 250;
export const MAX_USAGE_BATCH_BYTES = 512 * 1024;

type Evidence = Omit<typeof usageObservationEvidence.$inferInsert, 'tenantId' | 'sourceId' | 'sourceEventId' | 'fingerprintHash'>;
type Observation = Omit<typeof usageObservations.$inferInsert, 'tenantId' | 'receivedAt'> & { evidence?: Evidence };
type Check<T> = (value: unknown) => value is T;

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
const evidenceFlags = ['tokenSubtotalKnown', 'rateLimited', 'accountPresent'] as const;
const fields = new Set(['sourceId', 'sourceEventId', ...Object.keys(optional), ...integers,
  'contentHash', 'authType', 'billingMode', ...evidenceFlags]);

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
    if (['contentHash', 'authType', 'billingMode', ...evidenceFlags].some(key => Object.hasOwn(row, key))) {
      const { contentHash, tokenSubtotalKnown, rateLimited, accountPresent, authType, billingMode } = row;
      if (!digest(contentHash) || !flag(tokenSubtotalKnown) || !flag(rateLimited) || !flag(accountPresent) ||
          (authType !== undefined && !code(authType)) || (billingMode !== undefined && !code(billingMode))) return null;
      observation.evidence = { contentHash, tokenSubtotalKnown, rateLimited, accountPresent, authType, billingMode };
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

export async function ingestUsageBatch(db: Db, tenantId: string, observations: Observation[]): Promise<number> {
  return withTenant(db, tenantId, async tx => {
    const inserted = await tx.insert(usageObservations).values(observations.map(({ evidence, ...row }) => ({ ...row, tenantId })))
      .onConflictDoNothing({ target: [usageObservations.tenantId, usageObservations.sourceId, usageObservations.sourceEventId] })
      .returning({ id: usageObservations.sourceEventId });
    const evidence = observations.flatMap(({ evidence, sourceId, sourceEventId, fingerprintHash }) =>
      evidence ? [{ ...evidence, tenantId, sourceId, sourceEventId, fingerprintHash }] : []);
    if (evidence.length) await tx.insert(usageObservationEvidence).values(evidence).onConflictDoNothing();
    return inserted.length;
  });
}
