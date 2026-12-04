import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolveSecret } from './infisical';
import type { SecretRef } from './config';

export type Freshness = { id: string; status: 'fresh' | 'stale' | 'missing' | 'error' | 'unsupported'; observedAt: string | null; maxAgeSeconds: number; message: string };
export type FinancialKind = 'payment' | 'accrual' | 'api-equivalent' | 'balance' | 'subscription' | 'charge';
/** Where a charge was seen. A reset window or a scheduled renewal date is never charge evidence. */
export type ChargeEvidence = 'receipt' | 'statement' | 'billing_page';
/**
 * A `charge` is an actual payment linked to one subscription (`subscriptionId`). The journal is append-only:
 * a correction is a new charge whose `supersedes` names the charge it replaces; the replaced record stays stored.
 */
export type FinancialRecord = { id: string; sourceId: string; sourceRecordId: string; accountId: string; provider: string; kind: FinancialKind; amount: number; currency: string; date: string; observedAt: string; note?: string;
  subscriptionId?: string; paymentMethod?: string; evidence?: ChargeEvidence; supersedes?: string;
  /** Collector evidence only (never stored): the dated parts of a charge billed in parts. */
  parts?: { date: string; amount: number }[] };
export type FinancialInput = Omit<FinancialRecord, 'id' | 'observedAt'>;
export type DeclaredAccount = { id: string; provider: string; label: string; website_url?: string; operator_note?: string; billing_mode?: 'included' | 'metered' | 'unknown'; origin?: 'external' | 'declared'; source_ids?: string[] };
export type FinancialSource = {
  id: string; kind: 'json-file' | 'json-http' | 'manual' | 'unsupported'; path?: string; url?: string;
  authorization?: SecretRef; max_age_seconds?: number; account_id?: string; provider?: string;
  // Dot paths allow configured read-only provider JSON adapters without copying credentials.
  records_path?: string; observed_at_path?: string; record_kind?: FinancialKind;
  fields?: Partial<Record<keyof FinancialInput, string>>; currency?: string;
};
export type AccountBinding = { id: string; label?: string; members: string[]; quota_account_key?: string; billing_mode?: 'included' | 'metered' | 'unknown' };
export type FxRate = { currency: string; rate_to_usd: number; as_of: string };
export type AccountingConfig = { fx_rates?: FxRate[]; openrouter_account_id?: string; account_bindings?: AccountBinding[]; declared_inventory_complete?: boolean; journal_path?: string; registry_snapshot_path?: string; proxy_auth_dir?: string; proxy_config_path?: string; declared_accounts?: DeclaredAccount[]; sources?: FinancialSource[] };
/** `chargesUsd` are subscription charges, kept apart from `paymentsUsd`: the same money may also be imported as a payment. */
export type AccountingOverview = { month: string; currency: 'USD'; paymentsUsd: number | null; chargesUsd: number | null; accruedUsd: number | null; apiEquivalentUsd: number | null; records: FinancialRecord[]; coverage: Freshness[]; complete: boolean; diagnostics: string[] };

const KINDS = new Set<FinancialKind>(['payment', 'accrual', 'api-equivalent', 'balance', 'subscription', 'charge']);
export const CHARGE_EVIDENCE = new Set<ChargeEvidence>(['receipt', 'statement', 'billing_page']);
const CHARGE_FIELDS = ['subscriptionId', 'paymentMethod', 'evidence', 'supersedes'] as const;
/**
 * A payment method is a label with the last four card digits at most (`Visa 1234`, `PayPal ← Visa 5678`).
 * More than four digits anywhere in the value could be a card or account number in any punctuation, so such
 * a value is refused, never stored.
 */
export function safePaymentMethod(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  // Any Unicode decimal digit counts; an address is never a payment method label.
  return trimmed && trimmed.length <= 80 && !trimmed.includes('@') && (trimmed.match(/\p{Nd}/gu) ?? []).length <= 4 ? trimmed : null;
}
export class AccountingInputError extends Error {}
export class AccountingConflictError extends Error {}
export const opaqueId = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);
export function validateRecord(input: unknown, observedAt = new Date().toISOString()): FinancialRecord {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AccountingInputError('Record must be an object');
  const r = input as Record<string, unknown>;
  for (const key of ['sourceId', 'sourceRecordId', 'accountId', 'provider', 'date', 'currency']) {
    if (typeof r[key] !== 'string' || !r[key].trim() || (r[key] as string).length > 200) throw new AccountingInputError(`Invalid ${key}`);
  }
  if (!KINDS.has(r.kind as FinancialKind)) throw new AccountingInputError('Invalid financial kind');
  if (typeof r.amount !== 'number' || !Number.isFinite(r.amount) || Math.abs(r.amount) > 1e12) throw new AccountingInputError('Amount must be a finite number');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date as string) || !Number.isFinite(Date.parse(`${r.date}T12:00:00Z`)) || new Date(`${r.date}T12:00:00Z`).toISOString().slice(0, 10) !== r.date) throw new AccountingInputError('Invalid calendar date');
  if (!/^[A-Z]{3}$/.test(r.currency as string)) throw new AccountingInputError('Currency must be an ISO currency code');
  if (r.note !== undefined && (typeof r.note !== 'string' || r.note.length > 1000)) throw new AccountingInputError('Invalid note');
  if (r.kind !== 'charge') {
    if (CHARGE_FIELDS.some(key => r[key] !== undefined)) throw new AccountingInputError('Subscription, payment method, evidence and supersedes belong to charge records only');
  } else {
    if (typeof r.subscriptionId !== 'string' || !r.subscriptionId.trim() || r.subscriptionId.length > 200) throw new AccountingInputError('A charge needs the subscription it pays for');
    if (!CHARGE_EVIDENCE.has(r.evidence as ChargeEvidence)) throw new AccountingInputError('Charge evidence must be receipt, statement or billing_page');
    if (r.paymentMethod !== undefined && safePaymentMethod(r.paymentMethod) === null) throw new AccountingInputError('Payment method must be a short label with at most the last four card digits');
    if (r.supersedes !== undefined && (typeof r.supersedes !== 'string' || !r.supersedes.trim() || r.supersedes.length > 200)) throw new AccountingInputError('Invalid supersedes record id');
  }
  // Charges have their own id space: a charge recorded from the same source row as a payment is a second record, not a conflict.
  const record: FinancialRecord = { id: opaqueId(r.kind === 'charge' ? `charge\0${r.sourceId}\0${r.sourceRecordId}` : `${r.sourceId}\0${r.sourceRecordId}`), sourceId: r.sourceId as string, sourceRecordId: r.sourceRecordId as string, accountId: r.accountId as string, provider: r.provider as string, kind: r.kind as FinancialKind, amount: r.amount, currency: r.currency as string, date: r.date as string, observedAt };
  if (typeof r.note === 'string') record.note = r.note;
  if (r.kind === 'charge') {
    record.subscriptionId = r.subscriptionId as string; record.evidence = r.evidence as ChargeEvidence;
    if (r.paymentMethod !== undefined) record.paymentMethod = safePaymentMethod(r.paymentMethod)!;
    if (r.supersedes !== undefined) record.supersedes = r.supersedes as string;
    if (record.supersedes === record.id) throw new AccountingInputError('A charge cannot supersede itself');
  }
  return record;
}

function sameRecord(a: FinancialRecord, b: FinancialRecord): boolean {
  const { observedAt: _a, ...left } = a; const { observedAt: _b, ...right } = b;
  return JSON.stringify(left) === JSON.stringify(right);
}
export function deduplicateRecords(rows: FinancialRecord[]): FinancialRecord[] {
  const records = new Map<string, FinancialRecord>();
  for (const row of rows) {
    const previous = records.get(row.id);
    if (previous && !sameRecord(previous, row)) throw new AccountingConflictError(`Conflicting source record ${row.id}`);
    if (!previous) records.set(row.id, row);
  }
  return [...records.values()];
}

/**
 * Charges in force, resolved in journal (insertion) order. A charge with `supersedes` replaces the charge of the same
 * subscription that is in force at that point; the replaced record stays stored and drops out of totals. A correction
 * that names anything else (an unknown record, a replaced one, another subscription's charge, a later record, a cycle)
 * changes nothing and is not counted itself: it is listed in `invalid`. Append refuses such corrections; this keeps
 * totals single-counted whatever the stored data holds. Records of other kinds pass through unchanged.
 */
export function resolveCharges(rows: FinancialRecord[]): { effective: FinancialRecord[]; invalid: FinancialRecord[] } {
  const current = new Map<string, FinancialRecord>(); const invalid: FinancialRecord[] = [];
  for (const row of rows) {
    if (row.kind !== 'charge') continue;
    if (!row.supersedes) { current.set(row.id, row); continue; }
    const target = current.get(row.supersedes);
    if (!target || target.subscriptionId !== row.subscriptionId) { invalid.push(row); continue; }
    current.delete(target.id); current.set(row.id, row);
  }
  return { effective: rows.filter(row => row.kind !== 'charge' || current.has(row.id)), invalid };
}
export const effectiveRecords = (rows: FinancialRecord[]): FinancialRecord[] => resolveCharges(rows).effective;
/** A correction must replace the stored charge of the same subscription that is in force now; a charge is never dated ahead. */
function checkCharges(existing: FinancialRecord[], added: FinancialRecord[], today: string): void {
  const inForce = new Map(resolveCharges(existing).effective.filter(row => row.kind === 'charge').map(row => [row.id, row]));
  const latestDate = today;
  const taken = new Set<string>();
  for (const row of added) {
    if (row.kind !== 'charge') continue;
    if (row.date > latestDate) throw new AccountingInputError('A charge cannot be dated in the future');
    if (!row.supersedes) continue;
    const target = inForce.get(row.supersedes);
    if (!target || target.subscriptionId !== row.subscriptionId) throw new AccountingInputError('supersedes must name the stored charge of the same subscription that is in force (correct the latest correction)');
    if (taken.has(row.supersedes)) throw new AccountingInputError('Two corrections of the same charge in one import');
    taken.add(row.supersedes);
  }
}

export async function readFinancialJournal(path: string): Promise<FinancialRecord[]> {
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  return deduplicateRecords(text.split('\n').filter(Boolean).map(line => {
    const raw = JSON.parse(line); return validateRecord(storedReadable(raw), typeof raw.observedAt === 'string' ? raw.observedAt : new Date(0).toISOString());
  }));
}

export function freshness(id: string, observedAt: string | null, maxAgeSeconds = 300, now = Date.now()): Freshness {
  const ms = observedAt === null ? NaN : Date.parse(observedAt);
  const valid = Number.isFinite(ms) && ms <= now + 60_000;
  return { id, observedAt: valid ? observedAt : null, maxAgeSeconds, status: !valid ? 'missing' : now - ms > maxAgeSeconds * 1000 ? 'stale' : 'fresh', message: !valid ? 'No valid source observation time' : now - ms > maxAgeSeconds * 1000 ? 'Source observation is stale' : 'Source observation is current' };
}
function at(value: unknown, path: string | undefined): unknown {
  if (!path) return value;
  return path.split('.').reduce<unknown>((v, key) => v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined, value);
}
export async function readFinancialSource(source: FinancialSource, { storedOnly = false } = {}): Promise<{ records: FinancialRecord[]; freshness: Freshness }> {
  const maxAge = source.max_age_seconds ?? 300;
  const unavailable = (status: Freshness['status'], message: string) => ({ records: [], freshness: { id: source.id, status, observedAt: null, maxAgeSeconds: maxAge, message } });
  if (source.kind === 'unsupported') return unavailable('unsupported', 'No supported financial adapter; manual records may be added');
  if (source.kind === 'manual') return unavailable('missing', 'Manual source: completeness requires operator reconciliation');
  try {
    let payload: unknown;
    if (source.kind === 'json-file' && source.path) payload = JSON.parse(await readFile(source.path, 'utf8'));
    else if (source.kind === 'json-http' && source.url) {
      if (storedOnly) return unavailable('missing', 'No stored observation for this financial source');
      const authorization = await resolveSecret(source.authorization);
      const response = await fetch(source.url, { method: 'GET', headers: authorization ? { authorization } : {}, signal: AbortSignal.timeout(5000), redirect: 'error', cache: 'no-store' });
      if (!response.ok) return unavailable('error', `Provider read failed (HTTP ${response.status})`);
      payload = await response.json();
    } else return unavailable('unsupported', 'Adapter configuration is incomplete');
    const observed = at(payload, source.observed_at_path ?? 'observedAt');
    // File mtime/HTTP success is not a substitute for provider data freshness.
    const observedAt = typeof observed === 'string' ? observed : null;
    const rows = at(payload, source.records_path ?? 'records');
    if (!Array.isArray(rows)) return unavailable('error', 'Expected provider record array');
    const records = rows.map(raw => {
      if (!raw || typeof raw !== 'object') throw new AccountingInputError('Malformed provider record');
      const row = raw as Record<string, unknown>;
      const value = (key: keyof FinancialInput) => source.fields?.[key] ? at(row, source.fields[key]) : row[key];
      return validateRecord({ sourceId: source.id, sourceRecordId: value('sourceRecordId'), accountId: value('accountId') ?? source.account_id, provider: value('provider') ?? source.provider, kind: value('kind') ?? source.record_kind, amount: value('amount'), currency: value('currency') ?? source.currency, date: value('date'), note: value('note') }, observedAt ?? new Date(0).toISOString());
    });
    return { records: deduplicateRecords(records), freshness: freshness(source.id, observedAt, maxAge) };
  } catch { return unavailable('error', 'Source could not be read or validated; no records imported'); }
}

/** Declared conversion rates by currency code; malformed entries are ignored rather than applied. */
export function fxRates(rows: FxRate[] | undefined): Map<string, FxRate> {
  const rates = new Map<string, FxRate>();
  for (const row of rows ?? []) {
    if (!row || typeof row.currency !== 'string' || !/^[A-Z]{3}$/.test(row.currency) || row.currency === 'USD') continue;
    if (typeof row.rate_to_usd !== 'number' || !(row.rate_to_usd > 0) || !Number.isFinite(row.rate_to_usd)) continue;
    if (typeof row.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.as_of)) continue;
    rates.set(row.currency, row);
  }
  return rates;
}
export function currentDay(timezone = 'Asia/Jerusalem', date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
export function currentMonth(timezone = 'Asia/Jerusalem', date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit' }).formatToParts(date);
  return `${parts.find(p => p.type === 'year')!.value}-${parts.find(p => p.type === 'month')!.value}`;
}
/** A journal already read from the database (tenancy phase 3); `null` means read the configured file. */
export type JournalInput = { records: FinancialRecord[]; observedAt: string | null } | null;

/** Journal rows as stored in the database → validated records, in insertion order. */
export function journalRecordsFromRows(rows: { record: unknown; observedAt: Date }[]): FinancialRecord[] {
  // A stored record is read with today's rules, except a payment method an earlier version accepted: it is dropped from
  // the record rather than making the whole journal unreadable.
  return deduplicateRecords(rows.map(row => validateRecord(storedReadable(row.record), row.observedAt.toISOString())));
}
/** A stored record (database or the journal file the boot import reads) without a payment method an earlier version accepted. */
function storedReadable(stored: unknown): unknown {
  const record = stored as Record<string, unknown> | null;
  return record && typeof record === 'object' && record.paymentMethod !== undefined && safePaymentMethod(record.paymentMethod) === null
    ? Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'paymentMethod')) : stored;
}

/** Database counterpart of appendFinancialRecords: same validation and conflict rules, rows keyed by the record id. */
/** `today` is the tenant-local date: a charge dated after it is refused, so no stored correction waits for its date. */
export async function appendFinancialRecordsTo(store: { read(): Promise<{ rows: { recordId: string; record: unknown; observedAt: Date }[] }>; add(rows: { recordId: string; record: unknown; observedAt: Date }[]): Promise<number> }, inputs: unknown[], { today = currentDay() }: { today?: string } = {}): Promise<{ inserted: number; duplicates: number }> {
  if (!inputs.length || inputs.length > 1000) throw new AccountingInputError('Import must contain 1–1000 records');
  const now = new Date().toISOString();
  const requested = inputs.map(row => validateRecord(row, now));
  const unique = deduplicateRecords(requested);
  const existing = journalRecordsFromRows((await store.read()).rows);
  const combined = deduplicateRecords([...existing, ...unique]);
  const known = new Set(existing.map(row => row.id));
  const added = combined.filter(row => !known.has(row.id));
  checkCharges(existing, added, today);
  const inserted = await store.add(added.map(row => ({ recordId: row.id, record: row, observedAt: new Date(row.observedAt) })));
  // The database keeps one correction per charge (journal_records_supersedes_idx). Fewer rows than sent can also be a
  // concurrent import of the same records, so check that each correction itself was stored before reporting a conflict.
  if (inserted < added.length && added.some(row => row.supersedes)) {
    // Same id is not enough: a concurrent correction with the same source row id but another amount is a conflict.
    const stored = new Map(journalRecordsFromRows((await store.read()).rows).map(row => [row.id, row]));
    if (added.some(row => row.supersedes && (!stored.has(row.id) || !sameRecord(stored.get(row.id)!, row)))) throw new AccountingConflictError('Another correction of this charge was saved at the same time; reload and correct the latest one');
  }
  return { inserted, duplicates: requested.length - inserted };
}

/** `today` (tenant-local YYYY-MM-DD) hides charges dated later, as the overview does: a correction dated tomorrow applies tomorrow. */
export async function accountingOverview(config: AccountingConfig = {}, month = currentMonth(), journalInput: JournalInput = null, { storedOnly = false, today = currentDay() }: { storedOnly?: boolean; today?: string } = {}): Promise<AccountingOverview> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new AccountingInputError('Invalid month');
  const results = await Promise.all((config.sources ?? []).map(source => readFinancialSource(source, { storedOnly })));
  const coverage = results.map(result => result.freshness);
  const diagnostics: string[] = [];
  let journal: FinancialRecord[] = [];
  if (journalInput) {
    journal = journalInput.records;
    coverage.push({ id: 'manual-journal', status: 'fresh', observedAt: journalInput.observedAt, maxAgeSeconds: 0, message: 'Journal readable; entries are not proof of complete provider history' });
  } else if (config.journal_path) {
    coverage.push({ id: 'manual-journal', status: 'missing', observedAt: null, maxAgeSeconds: 0, message: 'Journal is kept in the database; none was read for this tenant' });
  }
  const collected = [...journal, ...results.flatMap(result => result.records)];
  let records: FinancialRecord[];
  // Corrections are resolved over the whole journal: a correction may land in a later month than the charge it replaces.
  let resolved: ReturnType<typeof resolveCharges>;
  const due = (rows: FinancialRecord[]) => rows.filter(row => row.kind !== 'charge' || row.date <= today);
  try { resolved = resolveCharges(due(deduplicateRecords(collected))); }
  catch { resolved = resolveCharges(due(journal)); diagnostics.push('Conflicting source records: provider records excluded until reconciliation'); }
  records = resolved.effective.filter(row => row.date.startsWith(`${month}-`));
  if (resolved.invalid.length) diagnostics.push(`${resolved.invalid.length} charge correction(s) name no charge in force and are not counted`);
  // Operator-declared rates convert foreign records into the USD totals; the record keeps its own currency.
  const rates = fxRates(config.fx_rates);
  const currencies = new Set(records.filter(row => row.currency !== 'USD').map(row => row.currency));
  const converted = [...currencies].filter(code => rates.has(code)); const unconverted = [...currencies].filter(code => !rates.has(code));
  if (converted.length) diagnostics.push(`Converted at declared rates: ${converted.map(code => `${code} ${rates.get(code)!.rate_to_usd} (as of ${rates.get(code)!.as_of})`).join(', ')}`);
  if (unconverted.length) diagnostics.push(`Not included in USD totals: ${unconverted.join(', ')}; no verified conversion supplied`);
  if (!coverage.length) coverage.push({ id: 'financial-coverage', status: 'missing', observedAt: null, maxAgeSeconds: 0, message: 'No financial sources configured' });
  const usd = (row: FinancialRecord): number | null => row.currency === 'USD' ? row.amount : rates.has(row.currency) ? row.amount * rates.get(row.currency)!.rate_to_usd : null;
  const sum = (kind: FinancialKind) => { const rows = records.filter(row => row.kind === kind).map(usd).filter((v): v is number => v !== null); return rows.length ? rows.reduce((total, v) => total + v, 0) : null; };
  // Readable sources cannot prove declared-account and full-period coverage.
  return { month, currency: 'USD', paymentsUsd: sum('payment'), chargesUsd: sum('charge'), accruedUsd: sum('accrual'), apiEquivalentUsd: sum('api-equivalent'), records, coverage, complete: false, diagnostics };
}
