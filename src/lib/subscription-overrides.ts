import { dirname, join } from 'node:path';
import type { AppConfig } from './config';
import type { ProductOverview, ProductSubscription } from './overview';
import { safePaymentMethod } from './accounting';
import { BILLABLE_STATUSES, SUBSCRIPTION_BILLING_FIELDS, SUBSCRIPTION_CATEGORIES, SUBSCRIPTION_KINDS, SUBSCRIPTION_STATUSES } from './renewals';
type Editable = 'amount' | 'currency' | 'period' | 'renewsAt' | 'endsAt' | 'status' | 'category' | 'kind' | 'paymentMethod' | 'billingAccount' | 'lastChargeAt' | 'lastChargeAmount' | 'lastChargeCurrency' | 'cancelUrl';
export type SubscriptionOverride = Partial<Pick<ProductSubscription, Editable>> & { updatedAt: string; costEvidence?: ProductSubscription['costEvidence']; scheduleEditedAt?: string | null };
const SCHEDULE_FIELDS = ['renewsAt', 'endsAt', 'period', 'amount', 'currency'] as const;

export function overrideScheduleVersion(override: SubscriptionOverride): string | null {
  if (override.scheduleEditedAt !== undefined) return override.scheduleEditedAt;
  return SCHEDULE_FIELDS.some(field => field in override) ? override.updatedAt : '';
}
export class SubscriptionInputError extends Error {}
export class SubscriptionBusyError extends Error {}
/** No store for this tenant (no database): a configuration state, not something to retry. */
export class SubscriptionStoreError extends Error {}
/** Where the pre-database file lived; read once by the boot import, never written. */
export function subscriptionOverridesPath(config: AppConfig): string {
  return join(dirname(config.accounting?.journal_path || '/data/accounting.jsonl'), 'subscription-overrides.json');
}
/** Where overrides live when the database is the source (tenancy phase 3); null keeps the file. */
export type OverridesStoreLike = { read(): Promise<Record<string, unknown>>; write(subscriptionId: string, override: unknown): Promise<void> } | null;

export async function readSubscriptionOverrides(_config: AppConfig, store: OverridesStoreLike = null): Promise<Record<string, SubscriptionOverride>> {
  // No store (no database or no tenant): nothing was ever saved for this scope.
  return store ? (await store.read()) as Record<string, SubscriptionOverride> : {};
}
const fields: Editable[] = ['amount', 'currency', 'period', 'renewsAt', 'endsAt', 'status', 'category', 'kind', 'paymentMethod', 'billingAccount', 'lastChargeAt', 'lastChargeAmount', 'lastChargeCurrency', 'cancelUrl'];
const isCurrency = (value: unknown) => typeof value === 'string' && /^[A-Z]{3}$/.test(value) && Intl.supportedValuesOf('currency').includes(value);
export function validateSubscriptionPatch(input: unknown): { id: string; changes: Omit<SubscriptionOverride, 'updatedAt'> } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new SubscriptionInputError('Expected a subscription object');
  // A copy: blank text is normalised to null below, and the caller's object stays as it was.
  const body = { ...(input as Record<string, unknown>) };
  if (typeof body.id !== 'string' || !body.id || body.id.length > 200) throw new SubscriptionInputError('Existing subscription ID is required');
  if (Object.keys(body).some(key => key !== 'id' && !fields.includes(key as Editable)) || !fields.some(key => key in body)) throw new SubscriptionInputError('Unsupported or empty subscription update');
  for (const field of ['amount', 'lastChargeAmount']) if (field in body && body[field] !== null && (typeof body[field] !== 'number' || !Number.isFinite(body[field]) || (body[field] as number) < 0 || (body[field] as number) > 1_000_000)) throw new SubscriptionInputError('Amounts must be non-negative numbers or null');
  if ('currency' in body && !isCurrency(body.currency)) throw new SubscriptionInputError('Currency must be an ISO currency code');
  if ('lastChargeCurrency' in body && body.lastChargeCurrency !== null && !isCurrency(body.lastChargeCurrency)) throw new SubscriptionInputError('Currency must be an ISO currency code');
  if ('period' in body && (typeof body.period !== 'string' || !['month', 'year', 'unknown'].includes(body.period))) throw new SubscriptionInputError('Invalid billing period');
  if ('status' in body && (typeof body.status !== 'string' || !(SUBSCRIPTION_STATUSES as readonly string[]).includes(body.status))) throw new SubscriptionInputError('Invalid subscription status');
  if ('category' in body && (typeof body.category !== 'string' || !(SUBSCRIPTION_CATEGORIES as readonly string[]).includes(body.category))) throw new SubscriptionInputError('Category must be ai or infrastructure');
  if ('kind' in body && (typeof body.kind !== 'string' || !(SUBSCRIPTION_KINDS as readonly string[]).includes(body.kind))) throw new SubscriptionInputError('Kind must be subscription, payg or prepaid');
  // Empty text clears a field; a payment method keeps at most the last four card digits.
  for (const field of ['paymentMethod', 'billingAccount', 'cancelUrl']) if (body[field] === '') body[field] = null;
  if ('paymentMethod' in body && body.paymentMethod !== null && safePaymentMethod(body.paymentMethod) === null) throw new SubscriptionInputError('Payment method must be a short label with at most the last four card digits');
  if ('billingAccount' in body && body.billingAccount !== null && (typeof body.billingAccount !== 'string' || !body.billingAccount.trim() || body.billingAccount.length > 200)) throw new SubscriptionInputError('Billing account must be a short label or email');
  if ('cancelUrl' in body && body.cancelUrl !== null && !httpsUrl(body.cancelUrl)) throw new SubscriptionInputError('Cancel URL must be an https address');
  for (const field of ['paymentMethod', 'billingAccount']) if (typeof body[field] === 'string') body[field] = (body[field] as string).trim();
  for (const field of ['renewsAt', 'endsAt', 'lastChargeAt']) if (field in body && body[field] !== null) {
    const value = body[field];
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) !== value) throw new SubscriptionInputError('Dates must be valid YYYY-MM-DD values or null');
  }
  return { id: body.id, changes: Object.fromEntries(fields.filter(field => field in body).map(field => [field, body[field]])) as Omit<SubscriptionOverride, 'updatedAt'> };
}
function httpsUrl(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 500 || /\s/.test(value)) return false;
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
}
/** Durable local edits survive snapshots; source/config records remain unchanged. */
export async function saveSubscriptionOverride(config: AppConfig, input: unknown, current: ProductOverview, store: OverridesStoreLike = null): Promise<void> {
  const { id, changes } = validateSubscriptionPatch(input);
  const existing = current.subscriptions.find(value => value.id === id);
  if (!existing) throw new SubscriptionInputError('Subscription no longer exists in the current inventory');
  if (!existing.stableId && (changes.status === 'past_due' || Object.keys(changes).some(field => (SUBSCRIPTION_BILLING_FIELDS as readonly string[]).includes(field)))) throw new SubscriptionInputError('Give this subscription an id in the inventory before recording billing details');
  if (!store) throw new SubscriptionStoreError('Subscription edits need the database; none is configured for this tenant');
  const previous = (await store.read())[id] as SubscriptionOverride | undefined;
  const priceChanged = (['amount', 'currency', 'period'] as const).some(field => field in changes && changes[field] !== existing[field]);
  const cancellationOnly = changes.status === 'cancelled' && BILLABLE_STATUSES.has(existing.status)
    && Object.entries(changes).every(([field, value]) => field === 'status' || field === 'endsAt'
      || value === (field === 'renewsAt' ? existing.renewsAt?.slice(0, 10) ?? null : existing[field as Editable]));
  const updatedAt = new Date().toISOString();
  const merged = { ...previous, ...changes, updatedAt };
  // Keep the prior schedule version when recording cancellation so the accepted Move can still match it.
  const scheduleEditedAt = cancellationOnly ? (previous ? overrideScheduleVersion(previous) : null)
    : existing.status === 'cancelled' && changes.status && BILLABLE_STATUSES.has(changes.status) ? updatedAt
    : overrideScheduleVersion({ ...merged, scheduleEditedAt: undefined });
  await store.write(id, { ...merged, scheduleEditedAt, ...(priceChanged ? { costEvidence: 'declared' as const } : {}) });
}
