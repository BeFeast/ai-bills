import { sql } from 'drizzle-orm';
import { bigint, boolean, check, doublePrecision, foreignKey, index, integer, jsonb, numeric, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

/**
 * Tenancy schema (spec: Dev/Areas/ai-bills/specs/2026-09-21-multi-tenancy.md). Every table that
 * holds tenant data carries `tenant_id`; the RLS policies in drizzle/*_rls.sql restrict each
 * connection to the tenant named by `app.tenant_id` (set per transaction by withTenant()).
 *
 * `clerk_org_id` stays null until a tenant needs a team; membership is our own table so the
 * identity provider's plan never decides who a tenant is.
 */
export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  clerkOrgId: text('clerk_org_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('tenants_slug_idx').on(table.slug)]);

function usageColumns() {
  return {
    observedAt: timestamp('observed_at', { withTimezone: true, mode: 'string' }),
    // An opaque identifier assigned by the producer; never the client credential.
    clientKeyId: text('client_key_id'),
    provider: text('provider'),
    accountId: text('account_id'),
    model: text('model'),
    transport: text('transport'),
    failed: boolean('failed'),
    tokenUsageKnown: boolean('token_usage_known').notNull().default(false),
    inputUncached: bigint('input_uncached', { mode: 'bigint' }),
    cacheRead: bigint('cache_read', { mode: 'bigint' }),
    cacheWrite: bigint('cache_write', { mode: 'bigint' }),
    outputTotal: bigint('output_total', { mode: 'bigint' }),
  };
}

/**
 * A producer assigns a stable event ID within its source. Retries and backfill reuse
 * (tenantId, sourceId, sourceEventId) with ON CONFLICT DO NOTHING. Different observations
 * can share attempt identity hashes. Missing token buckets stay null.
 */
export const usageObservations = pgTable('usage_observations', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'restrict' }),
  ...usageColumns(),
  sourceId: text('source_id').notNull(),
  sourceEventId: text('source_event_id').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  partitionId: text('partition_id'),
  sourceOffset: bigint('source_offset', { mode: 'bigint' }),
  ledgerSchemaVersion: integer('ledger_schema_version'),
  nativeKind: text('native_kind'),
  // Terminal summaries stay in the ledger and are excluded from canonical attempts.
  isTerminal: boolean('is_terminal').notNull().default(false),
  // Hash the complete reconciliation key, including attempt number for correlation
  // identity and normalized event time for legacy request identity.
  upstreamIdentityHash: text('upstream_identity_hash'),
  correlationIdentityHash: text('correlation_identity_hash'),
  attemptIdentityHash: text('attempt_identity_hash'),
  requestIdentityHash: text('request_identity_hash'),
  nativeIdentityHash: text('native_identity_hash'),
  fingerprintHash: text('fingerprint_hash'),
}, table => [
  primaryKey({ columns: [table.tenantId, table.sourceId, table.sourceEventId] }),
  index('usage_observations_tenant_time_idx').on(table.tenantId, table.observedAt),
  index('usage_observations_tenant_key_time_idx').on(table.tenantId, table.clientKeyId, table.observedAt),
  index('usage_observations_tenant_model_time_idx').on(table.tenantId, table.model, table.observedAt),
  check('usage_observations_source_key_check', sql`length(btrim(${table.sourceId})) > 0 AND length(btrim(${table.sourceEventId})) > 0`),
  check('usage_observations_offset_check', sql`${table.sourceOffset} >= 0`),
  check('usage_observations_tokens_check', sql`${table.inputUncached} >= 0 AND ${table.cacheRead} >= 0 AND ${table.cacheWrite} >= 0 AND ${table.outputTotal} >= 0`),
]);

/** Reconciled attempts are a rebuildable projection of observations, including late arrivals. */
export const usageAttempts = pgTable('usage_attempts', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  ...usageColumns(),
  attemptId: text('attempt_id').notNull(),
  reconciliationStatus: text('reconciliation_status'),
  sourceId: text('source_id'),
  rateLimited: boolean('rate_limited').notNull().default(false),
  apiEquivalentMicros: numeric('api_equivalent_micros'),
  estimatedApiMicros: numeric('estimated_api_micros'),
  proxyAttribution: jsonb('proxy_attribution').$type<{
    clientKeyId: string | null; provider: string | null; accountId: string | null;
    authType: string | null; billingMode: string | null;
  }>(),
}, table => [
  primaryKey({ columns: [table.tenantId, table.attemptId] }),
  index('usage_attempts_tenant_time_idx').on(table.tenantId, table.observedAt),
  index('usage_attempts_tenant_key_time_idx').on(table.tenantId, table.clientKeyId, table.observedAt),
  index('usage_attempts_tenant_model_time_idx').on(table.tenantId, table.model, table.observedAt),
  check('usage_attempts_tokens_check', sql`${table.inputUncached} >= 0 AND ${table.cacheRead} >= 0 AND ${table.cacheWrite} >= 0 AND ${table.outputTotal} >= 0`),
]);

/** Append-only evidence can arrive on replay of a delivery originally sent by Stage 2. */
export const usageObservationEvidence = pgTable('usage_observation_evidence', {
  tenantId: uuid('tenant_id').notNull(),
  sourceId: text('source_id').notNull(),
  sourceEventId: text('source_event_id').notNull(),
  contentHash: text('content_hash').notNull(),
  tokenSubtotalKnown: boolean('token_subtotal_known').notNull(),
  rateLimited: boolean('rate_limited').notNull(),
  fingerprintHash: text('fingerprint_hash'),
  // The legacy native-account predicate uses the presence of an account label.
  accountPresent: boolean('account_present').notNull(),
  authType: text('auth_type'),
  billingMode: text('billing_mode'),
}, table => [
  primaryKey({ columns: [table.tenantId, table.sourceId, table.sourceEventId] }),
  foreignKey({ name: 'usage_observation_evidence_event_fk',
    columns: [table.tenantId, table.sourceId, table.sourceEventId],
    foreignColumns: [usageObservations.tenantId, usageObservations.sourceId, usageObservations.sourceEventId],
  }).onDelete('restrict'),
]);

export const usageProjectionState = pgTable('usage_projection_state', {
  tenantId: uuid('tenant_id').primaryKey().references(() => tenants.id, { onDelete: 'cascade' }),
  priceVersion: text('price_version').notNull(),
  timezone: text('timezone').notNull(),
  refreshedAt: timestamp('refreshed_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
});

export type UsageDimensions = {
  clientKeyId: string | null; provider: string | null; accountId: string | null;
  model: string | null; sourceId: string | null; status: string | null;
};

/** One row per distinct accounting group and UTC hour or local calendar day. */
export const usageAggregates = pgTable('usage_aggregates', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  grain: text('grain', { enum: ['hour', 'day'] }).notNull(),
  bucketStart: timestamp('bucket_start', { withTimezone: true, mode: 'string' }).notNull(),
  dimensions: jsonb('dimensions').$type<UsageDimensions>().notNull(),
  requests: bigint('requests', { mode: 'bigint' }).notNull(),
  failed: bigint('failed', { mode: 'bigint' }).notNull(),
  rateLimited: bigint('rate_limited', { mode: 'bigint' }).notNull(),
  tokenUsageUnknown: bigint('token_usage_unknown', { mode: 'bigint' }).notNull(),
  apiUnknown: bigint('api_unknown', { mode: 'bigint' }).notNull(),
  inputUncached: numeric('input_uncached').notNull(),
  cacheRead: numeric('cache_read').notNull(),
  cacheWrite: numeric('cache_write').notNull(),
  outputTotal: numeric('output_total').notNull(),
  pricedApiMicros: numeric('priced_api_micros'),
  estimatedApiMicros: numeric('estimated_api_micros'),
}, table => [
  primaryKey({ columns: [table.tenantId, table.grain, table.bucketStart, table.dimensions] }),
  check('usage_aggregates_grain_check', sql`${table.grain} IN ('hour', 'day')`),
]);

/** Committed progress for one immutable source partition. Source rollover gets a new partition ID. */
export const usageSourceCheckpoints = pgTable('usage_source_checkpoints', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  sourceId: text('source_id').notNull(),
  partitionId: text('partition_id').notNull(),
  committedOffset: bigint('committed_offset', { mode: 'bigint' }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, table => [
  primaryKey({ columns: [table.tenantId, table.sourceId, table.partitionId] }),
  check('usage_source_checkpoints_offset_check', sql`${table.committedOffset} >= 0`),
]);

export const memberships = pgTable('memberships', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  clerkUserId: text('clerk_user_id').notNull(),
  email: text('email').notNull(),
  role: text('role', { enum: ['admin', 'member', 'viewer'] }).notNull().default('member'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('memberships_tenant_user_idx').on(table.tenantId, table.clerkUserId),
  index('memberships_user_idx').on(table.clerkUserId),
  check('memberships_role_check', sql`${table.role} IN ('admin', 'member', 'viewer')`),
]);

/** Only the SHA-256 of a token is stored; the collector holds the plaintext. */
export const ingestTokens = pgTable('ingest_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  sha256: text('sha256').notNull(),
  label: text('label').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, table => [uniqueIndex('ingest_tokens_sha256_idx').on(table.sha256), index('ingest_tokens_tenant_idx').on(table.tenantId)]);

/**
 * Read-only tokens for devices (a desktop widget, a status bar): they may call `GET /api/widget` and
 * nothing else — never ingest, never a browser mutation. Same storage rule as ingest tokens: only the
 * SHA-256 is kept, the device holds the plaintext; a revoked row stops working at once.
 */
export const deviceTokens = pgTable('device_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  sha256: text('sha256').notNull(),
  label: text('label').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, table => [uniqueIndex('device_tokens_sha256_idx').on(table.sha256), index('device_tokens_tenant_idx').on(table.tenantId)]);

/** Whole collector snapshots as received; retention is the last SNAPSHOT_RETENTION per tenant (see snapshot-store). */
export const snapshots = pgTable('snapshots', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  generatedAt: timestamp('generated_at', { withTimezone: true }).notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  bytes: integer('bytes').notNull(),
  body: jsonb('body').notNull(),
}, table => [index('snapshots_tenant_received_idx').on(table.tenantId, table.receivedAt)]);

/**
 * One row per quota observation the collector reported (claude_usage / codex_usage entries),
 * kept indefinitely: the first quota history the product has. `source` and `direct` carry the
 * fallback provenance introduced in PR #55; `windows` is the provider payload as observed.
 */
export const quotaObservations = pgTable('quota_observations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  snapshotId: uuid('snapshot_id').references(() => snapshots.id, { onDelete: 'set null' }),
  provider: text('provider', { enum: ['claude', 'codex', 'antigravity', 'meta', 'xai'] }).notNull(),
  accountKey: text('account_key').notNull(),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  ok: boolean('ok').notNull(),
  status: integer('status'),
  source: text('source', { enum: ['direct', 'proxy_headers', 'retained'] }).notNull().default('direct'),
  error: text('error'),
  direct: jsonb('direct'),
  windows: jsonb('windows'),
}, table => [
  index('quota_observations_tenant_account_idx').on(table.tenantId, table.provider, table.accountKey, table.observedAt),
  // The same observation arrives with every snapshot until the collector observes again; store it once.
  uniqueIndex('quota_observations_unique_idx').on(table.tenantId, table.provider, table.accountKey, table.observedAt, table.source),
]);

/** Operator-entered financial records (formerly journal.jsonl); `record_id` is the record's own deduplication id. */
export const journalRecords = pgTable('journal_records', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  recordId: text('record_id').notNull(),
  record: jsonb('record').notNull(),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex('journal_records_tenant_record_idx').on(table.tenantId, table.recordId),
  // A charge can be corrected once; a further correction names the latest correction (drizzle/0007).
  uniqueIndex('journal_records_supersedes_idx').on(table.tenantId, sql`(${table.record}->>'supersedes')`).where(sql`${table.record}->>'kind' = 'charge' AND ${table.record}->>'supersedes' IS NOT NULL`),
]);

/** Operator edits to subscriptions (formerly subscription-overrides.json), one row per subscription. */
export const subscriptionOverrides = pgTable('subscription_overrides', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  subscriptionId: text('subscription_id').notNull(),
  override: jsonb('override').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, table => [uniqueIndex('subscription_overrides_tenant_subscription_idx').on(table.tenantId, table.subscriptionId)]);

/** Balance/spend samples for the sparklines (formerly history.jsonl). */
export const historyPoints = pgTable('history_points', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  at: timestamp('at', { withTimezone: true }).notNull(),
  runpod: doublePrecision('runpod'),
  vast: doublePrecision('vast'),
  estUsdToday: doublePrecision('est_usd_today'),
}, table => [index('history_points_tenant_at_idx').on(table.tenantId, table.at)]);

/**
 * Renewal decision loop (Renewals PR 3), append-only: the app role may only SELECT and INSERT (drizzle/0008).
 * - `card_sent` / `reminder_sent`: a Telegram card is reserved for (subscription, period) before it is sent (its link nonce in
 *   `detail`); `card_delivered` / `reminder_delivered`: Telegram accepted it (`detail` holds the message ref).
 * - `resend`: attempt n of sending an undelivered card or reminder again (`nonce` = `resend:<of>:<card nonce>:<n>`, drizzle/0009),
 *   reserved before sending so two collector passes never both send it.
 * - `decision`: keep / downgrade / cancel / move, from a one-tap link (`nonce` = the card's single-use nonce), the
 *   dashboard, or the default Keep when the charge date passed without an answer. The latest decision of a period wins.
 * - `acknowledged`: one message (card or reminder) was edited to show one decision. `execution`: `started` is the check
 *   before acting (collector and agent), `task_created` hands the decision to an agent, `done` after it was carried out
 *   (pools disabled by the collector, the provider change by the agent).
 * Ordered by `seq` (insertion), drizzle/0010.
 */
export const renewalEvents = pgTable('renewal_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  subscriptionId: text('subscription_id').notNull(),
  period: text('period').notNull(),
  kind: text('kind', { enum: ['card_sent', 'card_delivered', 'reminder_sent', 'reminder_delivered', 'resend', 'decision', 'acknowledged', 'execution'] }).notNull(),
  choice: text('choice', { enum: ['keep', 'downgrade', 'cancel', 'move'] }),
  source: text('source', { enum: ['link', 'dashboard', 'default', 'collector', 'executor'] }).notNull(),
  actor: text('actor').notNull().default(''),
  nonce: text('nonce'),
  detail: jsonb('detail').notNull().default({}),
  // Wall-clock time of the insert (drizzle/0010), not the transaction start.
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
  // Insertion order (drizzle/0010). Writes about one subscription are serialised by its lock, so this is the order they
  // happened in; `created_at` of an earlier-started transaction can be older than the row inserted before it.
  seq: bigint('seq', { mode: 'number' }).notNull().generatedAlwaysAsIdentity(),
}, table => [
  index('renewal_events_tenant_subscription_idx').on(table.tenantId, table.subscriptionId, table.period),
  // A card's link works once: whichever button is pressed first uses the card's nonce.
  uniqueIndex('renewal_events_nonce_idx').on(table.tenantId, table.nonce).where(sql`${table.nonce} IS NOT NULL`),
  // One card and one reminder per period (reserved before sending, then marked delivered). Acknowledgements are once per
  // decision and message, executions once per decision and state, both through their nonce (`ack:`, `exec:`, `done:`).
  // Per schedule version (`detail->>'anchor'`): after a date change the new card is a new reservation.
  uniqueIndex('renewal_events_once_idx').on(table.tenantId, table.subscriptionId, table.period, table.kind, sql`coalesce(${table.detail}->>'anchor', '')`).where(sql`${table.kind} IN ('card_sent', 'card_delivered', 'reminder_sent', 'reminder_delivered')`),
  check('renewal_events_kind_check', sql`${table.kind} IN ('card_sent', 'card_delivered', 'reminder_sent', 'reminder_delivered', 'resend', 'decision', 'acknowledged', 'execution')`),
  check('renewal_events_choice_check', sql`${table.choice} IS NULL OR ${table.choice} IN ('keep', 'downgrade', 'cancel', 'move')`),
  check('renewal_events_decision_choice_check', sql`${table.kind} <> 'decision' OR ${table.choice} IS NOT NULL`),
]);

/** Shared desktop-bar selection; null means automatic, [] means the glyph only. */
export const widgetPreferences = pgTable('widget_preferences', {
  tenantId: uuid('tenant_id').primaryKey().references(() => tenants.id, { onDelete: 'cascade' }),
  providers: jsonb('providers').$type<string[] | null>(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const schema = {
  renewalEvents, widgetPreferences, tenants, memberships, ingestTokens, deviceTokens, snapshots, quotaObservations,
  journalRecords, subscriptionOverrides, historyPoints, usageObservations, usageAttempts, usageSourceCheckpoints,
  usageObservationEvidence, usageProjectionState, usageAggregates,
};
