import WebSocket from 'ws';
import { readCodexAccessToken, refreshCodexAuth } from './codex-auth';
import { acquireBrowserLease, releaseBrowserLease, type BrowserLease } from './browser-lease';
import {
  CdpStartupBudget,
  CdpStartupCancelledError,
  cdpAccountName,
  cdpStartupCancellationError,
  connectCdpBrowser,
  throwIfCdpStartupCancelled,
  validateCdpEndpoint,
  waitForCdpStartup,
} from './cdp-startup';
import { parseCursorUsagePayload, parseKimiPlan, parseKimiUsagePayload, type AntigravityUsagePayload, type AnyUsagePayload, type ClaudeUsagePayload, type CodexUsagePayload, type CursorUsagePayload, type KimiUsagePayload, type MetaUsagePayload, type ProviderConfig, type ProviderUsage, type ProxyAuthEvidence, type XaiUsagePayload, usageUrl } from './usage';
import { checkDue, compareReadings, proxyClaudeReading, proxyCodexReading, recordCheck, webClaudeReading, webCodexReading, type QuotaReading } from './quota-consistency';
import { CLAUDE_LAST_KNOWN_MS, FRESH_MS } from './usage-evidence';
import { quotaEntry } from './snapshot-keys';

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void };

type CdpSession = {
  account: ProviderConfig;
  endpoint: string;
  browserWs: WebSocket;
  targetId?: string;
  sessionId?: string;
  nextId: number;
  pending: Map<number, Pending>;
  lastUsed: number;
};

type SessionStart = {
  accountSignature: string;
  controller: AbortController;
  promise: Promise<CdpSession>;
  waiters: number;
  settled: boolean;
};

export type CdpFetchOptions = {
  signal?: AbortSignal;
  /** The collector snapshot already read by the caller (tenancy phase 3); without it the file is read. */
  snapshot?: unknown;
  /** Tenant the observation belongs to; keys the consistency checker's memory. */
  scope?: string | null;
  /** The tenant's configured accounts, so a snapshot lookup can tell whether an e-mail key is unambiguous. */
  accounts?: readonly ProviderConfig[];
};

const sessions = new Map<string, CdpSession>();
const sessionStarts = new Map<string, SessionStart>();
/** Callers currently using an account's tab. The last one out closes it, so neither an idle instance nor a
 * restart leaves provider tabs behind in a shared browser profile. Counted per account before the session
 * exists, so concurrent callers that join one startup keep the tab open for each other. */
const holds = new Map<string, number>();
/** Every tab this process created: an orphan sweep must never close one of them. */
const ownTargets = new Set<string>();
/** When each endpoint was last swept for tabs a previous process left behind. */
const sweptEndpoints = new Map<string, number>();
/** Set as `window.name` on each quota tab (`<mark>:<boot>:<ms>`); survives same-site navigation and identifies the
 * tab after a restart. A tab from another boot is closed only once it is older than any fetch could take, so a second
 * instance on the same profile (a rolling deploy) never loses a tab mid-read. */
const TAB_MARK = 'zecori-quota';
const BOOT = Math.random().toString(36).slice(2, 10);
// Well past the longest a fetch may hold its tab (startup, two Kimi evaluations and a reload), with overlap to spare.
const ORPHAN_AFTER_MS = 10 * 60_000;
export function isOrphanMark(value: unknown, now = Date.now()): boolean {
  if (typeof value !== 'string' || !value.startsWith(TAB_MARK)) return false;
  const [, boot, at] = value.split(':');
  if (boot === BOOT) return false;
  const stamped = Number(at);
  return !Number.isFinite(stamped) || now - stamped > ORPHAN_AFTER_MS;
}
const EVALUATE_TIMEOUT_MS = 30_000;
const CONNECT_TIMEOUT_MS = 20_000;
const CLEANUP_TIMEOUT_MS = 2_000;
const REUSE_PROBE_TIMEOUT_MS = 2_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cdpName(account: ProviderConfig): string {
  return cdpAccountName(account);
}

export async function fetchUsageThroughCdp(account: ProviderConfig, options: CdpFetchOptions = {}): Promise<ProviderUsage> {
  const fetchedAt = new Date().toISOString();
  const sourceUrl = usageUrl(account);
  let lease: BrowserLease | null = null;
  let held = false;
  try {
    if (account.provider === 'codex') return await fetchCodex(account, options);
    if (account.provider === 'claude') return await fetchClaude(account, options);
    if (account.provider === 'antigravity') return fetchAntigravityFromSnapshot(account, options.snapshot, options.accounts);
    if (account.provider === 'meta') return fetchMetaFromSnapshot(account, options.snapshot, options.accounts);
    if (account.provider === 'xai') return fetchXaiFromSnapshot(account, options.snapshot, options.accounts);
    lease = await acquireBrowserLease(account.cdp_profile_id, 'quota');
    held = hold(account.key);
    const session = await getSession(account, options.signal);
    throwIfCdpStartupCancelled(options.signal, cdpName(account));

    // This is the provider action boundary. Startup transport may retry before this
    // point; provider fetch/evaluation is deliberately dispatched exactly once.
    let result = account.provider === 'cursor'
      ? await evaluateCursorFetch(session)
      : await evaluateKimiFetch(session, sourceUrl);
    // The page did not renew its token in time: reload once instead of ever sending an expired one.
    if (result?.expiredToken) {
      await reloadPage(session, options.signal);
      result = await evaluateKimiFetch(session, sourceUrl);
    }
    if (result?.expiredToken) throw new Error('Kimi access token stayed expired after a page reload; the browser profile may be signed out of kimi.ai');
    return {
      account,
      ok: Boolean(result.ok),
      status: result.status,
      statusText: result.statusText,
      // A provider error body is kept as it came, so the message reaches the card instead of a parse failure.
      data: result.ok ? normalizePayload(account, result.data, result.subscription) : result.data,
      error: result.ok ? undefined : extractError(result.data) ?? `HTTP ${result.status}`,
      fetchedAt,
      sourceUrl,
    };
  } catch (error) {
    if (!(error instanceof CdpStartupCancelledError)) {
      await closeSession(account.key).catch(() => undefined);
    }
    return {
      account,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      fetchedAt,
      sourceUrl,
    };
  } finally {
    if (held) await unhold(account.key);
    await releaseBrowserLease(lease);
  }
}

function hold(key: string): true {
  holds.set(key, (holds.get(key) ?? 0) + 1);
  return true;
}

async function unhold(key: string): Promise<void> {
  const left = (holds.get(key) ?? 1) - 1;
  if (left > 0) { holds.set(key, left); return; }
  holds.delete(key);
  await closeSession(key).catch(() => undefined);
}

function normalizePayload(account: ProviderConfig, data: unknown, subscription?: unknown): ClaudeUsagePayload | KimiUsagePayload | CodexUsagePayload | CursorUsagePayload | undefined {
  if (account.provider === 'kimi') {
    const usage = parseKimiUsagePayload(data);
    const plan = parseKimiPlan(subscription);
    if (!plan) return usage;
    // A total-only answer has no reset of its own; the plan period is when that allowance renews.
    return { ...usage, plan, usages: usage.usages.map((entry) => entry.detail.resetTime || !plan.endsAt ? entry : { ...entry, detail: { ...entry.detail, resetTime: plan.endsAt } }) };
  }
  if (account.provider === 'codex') return data as CodexUsagePayload;
  if (account.provider === 'cursor') {
    if (data && typeof data === 'object') return parseCursorUsagePayload(data as { stripe: unknown; usage: unknown; currentPeriod?: unknown; usageSummary?: unknown });
    return undefined;
  }
  return (data ?? undefined) as ClaudeUsagePayload | undefined;
}

const WHAM_URL = 'https://chatgpt.com/backend-api/wham/usage';
const WHAM_TIMEOUT_MS = 15_000;
const WHAM_RETRY_DELAY_MS = 1_500;

async function fetchCodexStatus(
  account: ProviderConfig,
  fetchedAt: string,
  sourceUrl: string,
  attempt = 0,
): Promise<ProviderUsage> {
  try {
    let token = await readCodexAccessToken(account);
    if (!token && await refreshCodexAuth(account)) token = await readCodexAccessToken(account);
    if (!token) {
      return {
        account,
        ok: false,
        status: 401,
        statusText: 'Not connected',
        error: 'Codex is not connected for this identity. Use Connect on this card to start built-in device sign-in.',
        fetchedAt,
        sourceUrl,
      };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WHAM_TIMEOUT_MS);
    try {
      const response = await fetch(WHAM_URL, {
        signal: controller.signal,
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json',
        },
      });
      // 401/403 = access token went stale; refresh through the CLI and retry once.
      if ((response.status === 401 || response.status === 403) && attempt === 0 && await refreshCodexAuth(account)) {
        const refreshedToken = await readCodexAccessToken(account);
        if (refreshedToken && refreshedToken !== token) return fetchCodexStatus(account, fetchedAt, sourceUrl, attempt + 1);
      }
      // 5xx = upstream hiccup (WHAM 503s regularly); one retry beats a red card.
      if (response.status >= 500 && attempt === 0) {
        await sleep(WHAM_RETRY_DELAY_MS);
        return fetchCodexStatus(account, fetchedAt, sourceUrl, attempt + 1);
      }
      const data = await response.json().catch(() => null);
      return {
        account,
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        data: response.ok ? (data as CodexUsagePayload) : undefined,
        error: response.ok ? undefined : `WHAM HTTP ${response.status}`,
        fetchedAt,
        sourceUrl,
      };
    } catch (error) {
      if (attempt === 0 && error instanceof Error && error.name !== 'AbortError' && await refreshCodexAuth(account)) {
        const refreshedToken = await readCodexAccessToken(account);
        if (refreshedToken && refreshedToken !== token) return fetchCodexStatus(account, fetchedAt, sourceUrl, attempt + 1);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    return {
      account,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      fetchedAt,
      sourceUrl,
    };
  }
}

async function getSession(account: ProviderConfig, signal?: AbortSignal): Promise<CdpSession> {
  const endpoint = validateCdpEndpoint(account);
  const accountSignature = `${account.provider}\u0000${endpoint}`;
  throwIfCdpStartupCancelled(signal, cdpName(account));

  const existing = sessions.get(account.key);
  if (
    existing
    && existing.endpoint === endpoint
    && existing.account.provider === account.provider
    && existing.browserWs.readyState === WebSocket.OPEN
    && existing.sessionId
  ) {
    try {
      const version = await send(existing, 'Browser.getVersion', {}, undefined, {
        signal,
        timeoutMs: REUSE_PROBE_TIMEOUT_MS,
      });
      if (typeof version?.product !== 'string' || !version.product) {
        throw new Error(`${cdpName(account)}: Browser.getVersion returned no product`);
      }
      return existing;
    } catch (error) {
      if (error instanceof CdpStartupCancelledError) throw error;
      if (sessions.get(account.key) === existing) {
        sessions.delete(account.key);
        await disposeSession(existing).catch(() => undefined);
      }
      return await getSession(account, signal);
    }
  }
  if (existing) {
    if (sessions.get(account.key) === existing) {
      sessions.delete(account.key);
      await disposeSession(existing).catch(() => undefined);
    }
  }

  const current = sessionStarts.get(account.key);
  if (current) {
    if (current.accountSignature !== accountSignature) {
      throw new Error(`${cdpName(account)}: account CDP configuration changed during session startup`);
    }
    return await joinSessionStart(current, signal, cdpName(account));
  }

  const controller = new AbortController();
  const flight: SessionStart = {
    accountSignature,
    controller,
    promise: undefined as unknown as Promise<CdpSession>,
    waiters: 0,
    settled: false,
  };
  flight.promise = (async () => {
    const session = await establishSession(account, endpoint, controller.signal);
    if (controller.signal.aborted) {
      await disposeSession(session).catch(() => undefined);
      throw cdpStartupCancellationError(cdpName(account), controller.signal);
    }
    sessions.set(account.key, session);
    return session;
  })().finally(() => {
    flight.settled = true;
    if (sessionStarts.get(account.key) === flight) sessionStarts.delete(account.key);
  });
  sessionStarts.set(account.key, flight);
  return await joinSessionStart(flight, signal, cdpName(account));
}

async function establishSession(account: ProviderConfig, endpoint: string, signal: AbortSignal): Promise<CdpSession> {
  const budget = new CdpStartupBudget(cdpName(account), signal);
  const browserWs = await connectCdpBrowser(endpoint, budget);
  const session: CdpSession = { account, endpoint, browserWs, nextId: 1, pending: new Map(), lastUsed: Date.now() };
  browserWs.addEventListener('message', (event) => handleMessage(session, String(event.data)));
  browserWs.addEventListener('close', () => rejectAll(session, `${cdpName(account)}: CDP socket closed`));
  browserWs.addEventListener('error', () => rejectAll(session, `${cdpName(account)}: CDP socket error`));

  try {
    const startupSend = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => send(
      session,
      method,
      params,
      sessionId,
      { signal, timeoutMs: budget.remaining() },
    );
    await sweepOrphanTabs(session, budget);
    const target = await startupSend('Target.createTarget', { url: 'about:blank', background: true });
    if (typeof target?.targetId !== 'string' || !target.targetId) {
      throw new Error(`${cdpName(account)}: Target.createTarget returned no targetId`);
    }
    session.targetId = target.targetId;
    ownTargets.add(target.targetId);
    const attached = await startupSend('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    if (typeof attached?.sessionId !== 'string' || !attached.sessionId) {
      throw new Error(`${cdpName(account)}: Target.attachToTarget returned no sessionId`);
    }
    session.sessionId = attached.sessionId;
    await startupSend('Page.enable', {}, session.sessionId);
    await startupSend('Runtime.enable', {}, session.sessionId);
    // Kimi moved its international site to kimi.ai (2026-09); the token lives in the page's localStorage there.
    // Claude only needs a same-origin document for its usage request; robots.txt loads without the app.
    // Codex likewise: chatgpt.com's robots.txt is a same-origin document for the session and usage requests.
    const navUrl = account.provider === 'kimi' ? 'https://www.kimi.ai/' : account.provider === 'claude' ? CLAUDE_WEB_PAGE : account.provider === 'codex' ? CODEX_WEB_PAGE : 'https://cursor.com';
    await startupSend('Page.navigate', { url: navUrl }, session.sessionId);
    await waitForReady(session, budget);
    await waitForExecutionContext(session, budget);
    await startupSend('Runtime.evaluate', { expression: `window.name = ${JSON.stringify(`${TAB_MARK}:${BOOT}:${Date.now()}`)}`, returnByValue: true }, session.sessionId);
    return session;
  } catch (error) {
    await disposeSession(session).catch(() => undefined);
    throw error;
  }
}

async function joinSessionStart(flight: SessionStart, signal: AbortSignal | undefined, name: string): Promise<CdpSession> {
  flight.waiters += 1;
  try {
    return await waitForCdpStartup(flight.promise, signal, name);
  } finally {
    flight.waiters -= 1;
    if (flight.waiters === 0 && !flight.settled) {
      flight.controller.abort(new CdpStartupCancelledError(name));
    }
  }
}

async function evaluateKimiFetch(session: CdpSession, url: string) {
  return evaluateInPage(session, `
    (async () => {
      // kimi.ai keeps the session token in localStorage (access_token, a short-lived JWT the page renews a few
      // seconds after it loads); the older kimi.com cookie is the fallback. Reading the token straight after
      // navigation returns the previous, often expired one, so wait for a token that is still valid.
      const expiresAt = (token) => { try { return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).exp * 1000; } catch (_) { return null; } };
      const stored = async () => {
        const deadline = Date.now() + 12000;
        let token = null;
        while (Date.now() < deadline) {
          try { token = localStorage.getItem('access_token'); } catch (_) { token = null; }
          const exp = token ? expiresAt(token) : null;
          if (token && (exp === null || exp > Date.now() + 30000)) return token;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        return token;
      };
      const authCookie = document.cookie
        .split('; ')
        .find((part) => part.startsWith('kimi-auth='));
      const token = await stored();
      const tokenExpiry = token ? expiresAt(token) : null;
      if (token && tokenExpiry !== null && tokenExpiry <= Date.now() + 30000) return { ok: false, status: null, expiredToken: true, data: null };
      const authValue = token || (authCookie ? decodeURIComponent(authCookie.slice('kimi-auth='.length)) : '');
      if (!authValue) throw new Error('Missing Kimi access token: the browser profile is not signed in to kimi.ai');
      const response = await fetch(${JSON.stringify(url)}, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: {
          accept: 'application/json',
          authorization: 'Bearer ' + authValue,
          'content-type': 'application/json',
          'connect-protocol-version': '1',
        },
        body: JSON.stringify({ scope: ['FEATURE_CODING'] }),
      });
      const text = await response.text();
      let data = text;
      try { data = text ? JSON.parse(text) : null; } catch (_) {}
      // The plan the quota belongs to: a free plan answers GetUsages with its plan-wide total only. Best effort, read-only.
      let subscription = null;
      try {
        const planResponse = await fetch(new URL('/apiv2/kimi.gateway.membership.v2.MembershipService/GetSubscription', ${JSON.stringify(url)}).href, {
          method: 'POST', credentials: 'include', cache: 'no-store',
          headers: { accept: 'application/json', authorization: 'Bearer ' + authValue, 'content-type': 'application/json', 'connect-protocol-version': '1' },
          body: '{}',
        });
        if (planResponse.ok) subscription = await planResponse.json();
      } catch (_) {}
      return { ok: response.ok, status: response.status, statusText: response.statusText, data, subscription };
    })()
  `);
}

async function evaluateCursorFetch(session: CdpSession) {
  return evaluateInPage(session, `
    (async () => {
      // Parallel fetch: stripe + usage-summary (primary) + legacy usage (fallback)
      const [stripeRes, summaryRes, meRes] = await Promise.all([
        fetch('/api/auth/stripe', {
          credentials: 'include',
          headers: { accept: 'application/json' },
          cache: 'no-store',
        }),
        fetch('/api/usage-summary', {
          credentials: 'include',
          headers: { accept: 'application/json' },
          cache: 'no-store',
        }),
        fetch('/api/auth/me', {
          credentials: 'include',
          headers: { accept: 'application/json' },
          cache: 'no-store',
        }),
      ]);

      let stripe = null, usageSummary = null, usage = null;
      try { stripe = await stripeRes.json(); } catch (_) {}
      try { usageSummary = await summaryRes.json(); } catch (_) {}

      // Get userId from /api/auth/me for legacy usage endpoint
      let userId = null;
      try {
        const me = await meRes.json();
        userId = me.sub || me.id || null;
      } catch (_) {}

      // Legacy usage fallback (for request-count billing model)
      if (userId) {
        try {
          const usageRes = await fetch('/api/usage?user=' + encodeURIComponent(userId), {
            credentials: 'include',
            headers: { accept: 'application/json' },
            cache: 'no-store',
          });
          usage = await usageRes.json();
        } catch (_) {}
      }

      const anyOk = stripeRes.ok || summaryRes.ok;
      if (!anyOk && !userId) {
        return { ok: false, status: 401, statusText: 'Not authenticated', data: null };
      }

      return {
        ok: anyOk,
        status: summaryRes.ok ? summaryRes.status : stripeRes.status,
        statusText: summaryRes.ok ? summaryRes.statusText : stripeRes.statusText,
        data: { stripe, usage, usageSummary },
      };
    })()
  `);
}

async function evaluateInPage(session: CdpSession, expression: string) {
  if (!session.sessionId) throw new Error(`${cdpName(session.account)}: no page session`);
  session.lastUsed = Date.now();
  const evaluated = await send(session, 'Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    timeout: EVALUATE_TIMEOUT_MS,
  }, session.sessionId);
  if (evaluated.exceptionDetails) throw new Error(`${cdpName(session.account)}: ${evaluated.exceptionDetails.text ?? 'Runtime.evaluate failed'}`);
  return evaluated.result?.value;
}

async function reloadPage(session: CdpSession, signal?: AbortSignal) {
  if (!session.sessionId) throw new Error(`${cdpName(session.account)}: no page session`);
  const budget = new CdpStartupBudget(cdpName(session.account), signal ?? new AbortController().signal);
  await send(session, 'Page.reload', { ignoreCache: false }, session.sessionId, { signal, timeoutMs: budget.remaining() });
  await sleep(500);
  await waitForReady(session, budget);
  await waitForExecutionContext(session, budget);
}

/**
 * Closes quota tabs a previous process left behind on this endpoint (a crash or kill before its `finally`): page
 * targets whose `window.name` carries TAB_MARK and that this process did not create. Best effort, once per endpoint.
 */
async function sweepOrphanTabs(session: CdpSession, budget: CdpStartupBudget) {
  // Tabs of a process that crashed moments ago are not orphans yet; sweeping again once they could be catches them.
  const last = sweptEndpoints.get(session.endpoint);
  if (last !== undefined && Date.now() - last < ORPHAN_AFTER_MS) return;
  sweptEndpoints.set(session.endpoint, Date.now());
  const call = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => send(session, method, params, sessionId, { signal: budget.signal, timeoutMs: Math.min(CLEANUP_TIMEOUT_MS, budget.remaining()) });
  try {
    const listed = await call('Target.getTargets');
    const pages = (Array.isArray(listed?.targetInfos) ? listed.targetInfos : []).filter((target: { type?: string; targetId?: string }) => target.type === 'page' && typeof target.targetId === 'string' && !ownTargets.has(target.targetId));
    for (const page of pages) {
      const attached = await call('Target.attachToTarget', { targetId: page.targetId, flatten: true }).catch(() => null);
      if (typeof attached?.sessionId !== 'string') continue;
      const named = await call('Runtime.evaluate', { expression: 'window.name', returnByValue: true }, attached.sessionId).catch(() => null);
      await call('Target.detachFromTarget', { sessionId: attached.sessionId }).catch(() => undefined);
      if (isOrphanMark(named?.result?.value)) await call('Target.closeTarget', { targetId: page.targetId }).catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof CdpStartupCancelledError) throw error;
  }
}

async function waitForReady(session: CdpSession, budget: CdpStartupBudget) {
  if (!session.sessionId) throw new Error(`${cdpName(session.account)}: no page session`);
  let lastError: unknown;
  while (Date.now() < budget.deadline) {
    budget.throwIfCancelled();
    try {
      const result = await send(session, 'Runtime.evaluate', {
        expression: 'document.readyState',
        returnByValue: true,
      }, session.sessionId, { signal: budget.signal, timeoutMs: budget.remaining(lastError) });
      const state = result.result?.value;
      if (state === 'interactive' || state === 'complete') return;
    } catch (error) {
      if (error instanceof CdpStartupCancelledError) throw error;
      lastError = error;
    }
    await budget.sleep(Math.min(300, Math.max(1, budget.deadline - Date.now())));
  }
  budget.remaining(lastError ?? new Error('page did not become ready'));
}

async function waitForExecutionContext(session: CdpSession, budget: CdpStartupBudget) {
  if (!session.sessionId) throw new Error(`${cdpName(session.account)}: no page session`);
  let lastError: unknown;
  while (Date.now() < budget.deadline) {
    budget.throwIfCancelled();
    try {
      await send(
        session,
        'Runtime.evaluate',
        { expression: 'location.origin', returnByValue: true },
        session.sessionId,
        { signal: budget.signal, timeoutMs: budget.remaining(lastError) },
      );
      return;
    } catch (error) {
      if (error instanceof CdpStartupCancelledError) throw error;
      lastError = error;
      await budget.sleep(Math.min(300, Math.max(1, budget.deadline - Date.now())));
    }
  }
  budget.remaining(lastError ?? new Error('execution context did not become ready'));
}

type SendOptions = { signal?: AbortSignal; timeoutMs?: number };

async function send(
  session: CdpSession,
  method: string,
  params: Record<string, unknown> = {},
  sessionId?: string,
  options: SendOptions = {},
): Promise<any> {
  if (session.browserWs.readyState !== WebSocket.OPEN) throw new Error(`${cdpName(session.account)}: CDP socket is not open`);
  throwIfCdpStartupCancelled(options.signal, cdpName(session.account));
  const id = session.nextId++;
  const message = sessionId ? { id, method, params, sessionId } : { id, method, params };
  return await new Promise((resolve, reject) => {
    let settled = false;
    const timeoutMs = Math.max(1, options.timeoutMs ?? (method === 'Runtime.evaluate' ? EVALUATE_TIMEOUT_MS + 5_000 : CONNECT_TIMEOUT_MS));
    const cleanup = () => {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', onAbort);
      session.pending.delete(id);
    };
    const settleResolve = (value: any) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const settleReject = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onAbort = () => settleReject(cdpStartupCancellationError(cdpName(session.account), options.signal));
    const timeout = setTimeout(() => settleReject(new Error(`${cdpName(session.account)}: ${method} timed out`)), timeoutMs);
    session.pending.set(id, { resolve: settleResolve, reject: settleReject });
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      session.browserWs.send(JSON.stringify(message));
    } catch (error) {
      settleReject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function handleMessage(session: CdpSession, raw: string) {
  let message: any;
  try { message = JSON.parse(raw); } catch { return; }
  if (typeof message.id !== 'number') return;
  const pending = session.pending.get(message.id);
  if (!pending) return;
  if (message.error) pending.reject(new Error(`${cdpName(session.account)}: ${message.error.message ?? JSON.stringify(message.error)}`));
  else pending.resolve(message.result);
}

function rejectAll(session: CdpSession, reason: string) {
  for (const pending of [...session.pending.values()]) {
    pending.reject(new Error(reason));
  }
}

async function disposeSession(session: CdpSession): Promise<void> {
  try {
    if (session.targetId && session.browserWs.readyState === WebSocket.OPEN) {
      await send(
        session,
        'Target.closeTarget',
        { targetId: session.targetId },
        undefined,
        { timeoutMs: CLEANUP_TIMEOUT_MS },
      ).catch(() => undefined);
    } else if (session.targetId) {
      // The socket is gone but the tab is not: close it through the endpoint's HTTP interface instead.
      await fetch(`${session.endpoint}/json/close/${encodeURIComponent(session.targetId)}`, { signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS), redirect: 'error' }).catch(() => undefined);
    }
  } finally {
    if (session.targetId) ownTargets.delete(session.targetId);
    rejectAll(session, `${cdpName(session.account)}: CDP session closed`);
    try { session.browserWs.close(); } catch {}
  }
}

export async function closeSession(key: string) {
  const flight = sessionStarts.get(key);
  if (flight) {
    flight.controller.abort(new CdpStartupCancelledError('CDP session'));
    await flight.promise.catch(() => undefined);
  }
  const session = sessions.get(key);
  if (!session) return;
  sessions.delete(key);
  await disposeSession(session);
}

export async function closeAllSessions() {
  const keys = new Set([...sessions.keys(), ...sessionStarts.keys()]);
  await Promise.all([...keys].map(closeSession));
}

function extractError(data: unknown) {
  if (data && typeof data === 'object') {
    const record = data as Record<string, any>;
    return record.error?.message ?? record.message ?? record.type;
  }
  return typeof data === 'string' ? data.slice(0, 200) : undefined;
}

const CLAUDE_SNAPSHOT_SOURCE = 'https://api.anthropic.com/api/oauth/usage (maestro collector, cliproxy OAuth token)';
const CLAUDE_WEB_SOURCE = 'claude.ai usage (account browser)';
const CLAUDE_WEB_PAGE = 'https://claude.ai/robots.txt';
const CODEX_WEB_SOURCE = 'chatgpt.com usage (account browser)';
const CODEX_WEB_PAGE = 'https://chatgpt.com/robots.txt';
/** While the proxy's observation fails, the website is read at most this often. */
const WEB_FALLBACK_INTERVAL_MS = 5 * 60_000;

/** Claude usage comes from snapshot.json, fetched on the collector host by ai-bill-collect.sh with
 *  cliproxy-refreshed OAuth tokens. The browser/CDP transport died with the example-host
 *  workstation (2026-08-20); the endpoint returns the same shape as the old claude.ai one. */
type SnapshotQuotaEntry<T> = { ok?: boolean; status?: number | null; fetched_at?: string; error?: string; data?: T;
  source?: string; direct?: { status?: number | null; error?: string; attempted_at?: string };
  proxy_auth?: { state?: string; message?: string; observed_at?: string };
  /** The collector's record of the last usable quota when this run's own observation is not usable. */
  last_usable_at?: string };

/** A collector entry whose data came from the proxy's header-observed quota or the last success says so; its status is then null. */
function snapshotObservationFields(entry: SnapshotQuotaEntry<unknown>): Pick<ProviderUsage, 'status' | 'source' | 'direct'> {
  const status = typeof entry.status === 'number' ? entry.status : undefined;
  if (entry.source !== 'proxy_headers' && entry.source !== 'retained') return { status };
  return { status, source: entry.source, direct: { status: typeof entry.direct?.status === 'number' ? entry.direct.status : null,
    error: entry.direct?.error || 'The direct quota request failed', attemptedAt: entry.direct?.attempted_at || null } };
}

/** The collector's proxy credential evidence, passed through only in its one recognised state. */
function snapshotProxyAuth(entry: SnapshotQuotaEntry<unknown>): { proxyAuth?: ProxyAuthEvidence } {
  const auth = entry.proxy_auth;
  if (auth?.state !== 'expired') return {};
  return { proxyAuth: { state: 'expired', message: typeof auth.message === 'string' && auth.message ? auth.message.slice(0, 300) : 'The proxy credential needs a re-login',
    observedAt: typeof auth.observed_at === 'string' ? auth.observed_at : null } };
}

/** The snapshot handed in by the caller (the tenant's newest stored one); nothing else is read here. */
const snapshotBody = (provided: unknown): unknown => provided ?? {};

export function fetchClaudeFromSnapshot(account: ProviderConfig, provided?: unknown, siblings: readonly ProviderConfig[] = []): ProviderUsage {
  const fetchedAt = ""; // Missing observation time is unknown, never a fresh fetch.
  const sourceUrl = CLAUDE_SNAPSHOT_SOURCE;
  try {
    const snapshot = snapshotBody(provided) as { claude_usage?: Record<string, SnapshotQuotaEntry<ClaudeUsagePayload>> };
    const { entry } = quotaEntry(snapshot.claude_usage, account, siblings);
    if (!entry) return { account, ok: false, error: 'no claude_usage entry in snapshot', fetchedAt, sourceUrl };
    if (!entry.ok || !entry.data) {
      return { account, ok: false, status: typeof entry.status === 'number' ? entry.status : undefined, error: entry.error ?? 'collector fetch failed', fetchedAt: entry.fetched_at ?? fetchedAt, sourceUrl, ...snapshotProxyAuth(entry) };
    }
    return { account, ok: true, ...snapshotObservationFields(entry), data: entry.data, fetchedAt: entry.fetched_at ?? fetchedAt, sourceUrl, ...snapshotProxyAuth(entry) };
  } catch (error) {
    return { account, ok: false, error: error instanceof Error ? error.message : String(error), fetchedAt, sourceUrl };
  }
}

const webReads = new Map<string, { result: ProviderUsage; at: number }>();
/** Checker website reads still running in the background, so a slow one is not started again on the next refresh. */
const webChecks = new Map<string, Promise<unknown>>();
const age = (result: ProviderUsage, now: number) => now - (Date.parse(result.fetchedAt) || 0);
const isDirect = (result: ProviderUsage) => result.source === undefined || result.source === 'direct';

/** How one provider's proxy and website observations project onto the consistency checker. */
type WebReadings = { proxy: (proxy: ProviderUsage, now: number) => QuotaReading; web: (web: ProviderUsage) => QuotaReading };
type WebReader = (account: ProviderConfig, signal?: AbortSignal) => Promise<ProviderUsage>;

/**
 * The proxy's observation (the collector snapshot) is the primary Claude source. With `claude_web_quota` the signed-in
 * claude.ai session is the second one: read when the primary has no current answer, and every CHECK_INTERVAL for the
 * consistency checker. Whichever usable observation is newest is shown; how the proxy failed and its credential state
 * stay attached, so a website number never hides a dead proxy credential.
 */
export async function fetchClaude(account: ProviderConfig, options: CdpFetchOptions, readWeb: WebReader = fetchClaudeWebUsage, now = Date.now()): Promise<ProviderUsage> {
  const proxy = fetchClaudeFromSnapshot(account, options.snapshot, options.accounts);
  if (!account.claude_web_quota) return proxy;
  return withWebQuota(account, proxy, options, readWeb, { proxy: proxyClaudeReading, web: webClaudeReading }, now);
}

/**
 * Codex: the proxy's observation (direct WHAM read with the proxy token, or its quota headers) is the primary source;
 * without one the local CLI token is read as before. With `codex_web_quota` the signed-in chatgpt.com session is the
 * second source, on the same terms as claude.ai for Claude.
 */
export async function fetchCodex(account: ProviderConfig, options: CdpFetchOptions, readWeb: WebReader = fetchCodexWebUsage, now = Date.now()): Promise<ProviderUsage> {
  const proxy = fetchCodexFromSnapshot(account, options.snapshot, options.accounts);
  if (!account.codex_web_quota) return proxy ?? await fetchCodexStatus(account, new Date(now).toISOString(), usageUrl(account));
  const missing: ProviderUsage = { account, ok: false, error: 'No proxy quota observation for this account', fetchedAt: '', sourceUrl: 'proxy-collector:codex-quota' };
  return withWebQuota(account, proxy ?? missing, options, readWeb, { proxy: proxyCodexReading, web: webCodexReading }, now);
}

async function withWebQuota(account: ProviderConfig, proxy: ProviderUsage, options: CdpFetchOptions, readWeb: WebReader, readings: WebReadings, now: number): Promise<ProviderUsage> {
  const scope = options.scope ?? null;
  const proxyCurrent = proxy.ok && isDirect(proxy) && age(proxy, now) <= FRESH_MS && !proxy.proxyAuth;
  const cached = webReads.get(account.key);
  const due = checkDue(scope, account.key, now) && !webChecks.has(account.key);
  const readWebNow = async (): Promise<ProviderUsage> => {
    const read = await readWeb(account, options.signal);
    // A transient failure must not discard a good recent read; only an answer that says this is not (or no longer)
    // the right account's session — signed out, or someone else's — replaces it.
    const notThisAccount = read.status === 401 || read.status === 403 || read.identityMismatch === true;
    const kept = read.ok || notThisAccount || !cached?.result.ok ? read : cached.result;
    webReads.set(account.key, { result: kept, at: now });
    // Fallback reads in between only feed the card; the checker counts one run per interval.
    if (due) recordCheck(scope, account.key, account.provider, compareReadings(readings.proxy(proxy, now), readings.web(read)), now);
    return kept;
  };
  if (proxyCurrent) {
    // The proxy already answers: the checker's website read must not hold the card. It can wait up to a minute and a
    // half for the shared profile (another read, a person's sign-in session), so it finishes in the background.
    if (due) {
      const check = readWebNow().catch(() => undefined).finally(() => { if (webChecks.get(account.key) === check) webChecks.delete(account.key); });
      webChecks.set(account.key, check);
    }
    return proxy;
  }
  let web = cached?.result;
  if (due || !cached || now - cached.at >= WEB_FALLBACK_INTERVAL_MS) web = await readWebNow();
  if (!web?.ok || age(web, now) > CLAUDE_LAST_KNOWN_MS) return proxy;
  if (proxy.ok && age(proxy, now) <= age(web, now)) return proxy;
  const failure = proxy.ok ? proxy.direct : undefined;
  return { ...web, source: 'web',
    direct: { status: failure ? failure.status : proxy.status ?? null, error: failure ? failure.error : proxy.proxyAuth ? 'Proxy OAuth expired — re-login proxy' : proxy.error ?? 'The proxy quota observation is not current',
      attemptedAt: failure ? failure.attemptedAt : proxy.fetchedAt || null },
    ...(proxy.proxyAuth ? { proxyAuth: proxy.proxyAuth } : {}) };
}

/** claude.ai's own usage answer for the organisation, read in a background tab of the account's profile that is closed afterwards. */
export async function fetchClaudeWebUsage(account: ProviderConfig, signal?: AbortSignal): Promise<ProviderUsage> {
  const fetchedAt = new Date().toISOString();
  const sourceUrl = CLAUDE_WEB_SOURCE;
  let lease: BrowserLease | null = null;
  let held = false;
  try {
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(account.claude_org_id ?? '')) throw new Error(`${cdpName(account)}: claude_org_id is required for claude_web_quota`);
    lease = await acquireBrowserLease(account.cdp_profile_id, 'quota');
    held = hold(account.key);
    const session = await getSession(account, signal);
    throwIfCdpStartupCancelled(signal, cdpName(account));
    const result = await evaluateClaudeFetch(session, new URL(usageUrl(account)).pathname);
    const signedOut = result?.status === 401 || result?.status === 403;
    const data = result?.ok ? result.data as ClaudeUsagePayload : undefined;
    const valid = Boolean(data && (data.five_hour || data.seven_day || data.limits?.length));
    return { account, ok: valid, status: result?.status, data: valid ? data : undefined,
      error: valid ? undefined : signedOut ? 'claude.ai is signed out in the account browser' : `claude.ai usage request failed (HTTP ${result?.status ?? 'unknown'})`,
      fetchedAt, sourceUrl, source: 'web' };
  } catch (error) {
    // The tab closes when its last holder leaves (unhold); closing here would cut another caller's read.
    return { account, ok: false, error: error instanceof Error ? error.message : String(error), fetchedAt, sourceUrl, source: 'web' };
  } finally {
    if (held) await unhold(account.key);
    await releaseBrowserLease(lease);
  }
}

/** Same-origin request with the page's own session; only the usage numbers come back over CDP. */
async function evaluateClaudeFetch(session: CdpSession, path: string) {
  return evaluateInPage(session, `
    (async () => {
      if (location.origin !== 'https://claude.ai') return { ok: false, status: null, data: null };
      const response = await fetch(${JSON.stringify(path)}, { credentials: 'include', cache: 'no-store', redirect: 'error', headers: { accept: 'application/json' } });
      let data = null;
      try { data = response.ok ? await response.json() : null; } catch (_) {}
      return { ok: response.ok, status: response.status, data };
    })()
  `);
}

/** The configured account's e-mail must match the page's own signed-in session, case-insensitively, before
 * anything is read; a missing or mismatching identity is never treated as this account's quota. Embedded
 * verbatim (by source, not by copy) into the page script below, so this exact check runs in the browser. */
export function codexSessionEmailMatches(sessionBody: unknown, expectedEmail: string | undefined): boolean {
  const expected = (expectedEmail ?? '').trim().toLowerCase();
  if (!expected) return false;
  const body = sessionBody as { user?: { email?: unknown } } | null;
  const seen = body && body.user && typeof body.user.email === 'string' ? body.user.email.trim().toLowerCase() : '';
  return Boolean(seen) && seen === expected;
}

/** `/api/auth/session` answers 200 with `{}` (no `user`) when nobody is signed in — the same "not signed in" fact
 * a 401 used to carry. That must stay a sign-out, never an identity mismatch: the latter only applies once a
 * *different* account's session is actually present. Embedded verbatim (by source, not by copy) below. */
export function codexSessionHasUser(sessionBody: unknown): boolean {
  const body = sessionBody as { user?: { email?: unknown } } | null;
  return Boolean(body && body.user && typeof body.user.email === 'string' && body.user.email.trim());
}

/** The HTTP status to report for `/api/auth/session`'s body, once the fetch itself answered 200: a body that
 * failed to parse (an HTML error page under a 200, for instance) says nothing about who is signed in and must
 * read as transient, exactly like a real 401/403 on this same endpoint — only a body that parsed cleanly and
 * carries no `user` is a genuine sign-out. Embedded verbatim (by source, not by copy) below. */
export function codexSessionStatus(sessionBody: unknown, parsed: boolean): number | null {
  if (!parsed) return null;
  return codexSessionHasUser(sessionBody) ? null : 401;
}

/** Only these fields of chatgpt.com's `wham/usage` answer ever leave the page: the rate-limit windows and the
 * plan name. A credential, an account id or a credit balance never crosses back out, whatever WHAM returns.
 * Embedded verbatim (by source, not by copy) into the page script below, so this exact filter runs in the browser. */
export function pickCodexWebQuotaFields(raw: unknown): CodexUsagePayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  const rateLimitRaw = data.rate_limit;
  if (!rateLimitRaw || typeof rateLimitRaw !== 'object') return null;
  const rateLimit = rateLimitRaw as Record<string, unknown>;
  const pickWindow = (value: unknown) => {
    if (!value || typeof value !== 'object') return null;
    const window = value as Record<string, unknown>;
    if (typeof window.used_percent !== 'number' || typeof window.limit_window_seconds !== 'number') return null;
    return {
      used_percent: window.used_percent,
      limit_window_seconds: window.limit_window_seconds,
      reset_after_seconds: typeof window.reset_after_seconds === 'number' ? window.reset_after_seconds : 0,
      reset_at: typeof window.reset_at === 'number' ? window.reset_at : 0,
    };
  };
  const primary_window = pickWindow(rateLimit.primary_window);
  const secondary_window = pickWindow(rateLimit.secondary_window);
  if (!primary_window && !secondary_window) return null;
  const picked: Record<string, unknown> = {
    rate_limit: { allowed: rateLimit.allowed === true, limit_reached: rateLimit.limit_reached === true, primary_window, secondary_window },
  };
  if (typeof data.plan_type === 'string') picked.plan_type = data.plan_type;
  return picked as unknown as CodexUsagePayload;
}

/** chatgpt.com's own usage answer, read in a background tab of the account's profile that is closed afterwards. The page's
 * session token stays in the page; only the allow-listed quota fields come back. A session of another account is never
 * read as this account's: the page checks its own signed-in e-mail against the configured one before fetching anything. */
export async function fetchCodexWebUsage(account: ProviderConfig, signal?: AbortSignal): Promise<ProviderUsage> {
  const fetchedAt = new Date().toISOString();
  const sourceUrl = CODEX_WEB_SOURCE;
  let lease: BrowserLease | null = null;
  let held = false;
  try {
    lease = await acquireBrowserLease(account.cdp_profile_id, 'quota');
    held = hold(account.key);
    const session = await getSession(account, signal);
    throwIfCdpStartupCancelled(signal, cdpName(account));
    const result = await evaluateCodexFetch(session, account.email);
    const signedOut = result?.status === 401 || result?.status === 403;
    const identityMismatch = result?.identity === 'mismatch';
    const data = result?.ok ? result.data as CodexUsagePayload : undefined;
    const valid = Boolean(data?.rate_limit && typeof data.rate_limit === 'object');
    return { account, ok: valid, status: identityMismatch ? undefined : result?.status, data: valid ? data : undefined,
      error: valid ? undefined : identityMismatch ? 'chatgpt.com session does not match the configured account e-mail in the account browser'
        : signedOut ? 'chatgpt.com is signed out in the account browser' : `chatgpt.com usage request failed (HTTP ${result?.status ?? 'unknown'})`,
      fetchedAt, sourceUrl, source: 'web', ...(identityMismatch ? { identityMismatch: true } : {}) };
  } catch (error) {
    return { account, ok: false, error: error instanceof Error ? error.message : String(error), fetchedAt, sourceUrl, source: 'web' };
  } finally {
    if (held) await unhold(account.key);
    await releaseBrowserLease(lease);
  }
}

/** Same-origin requests with the page's own session: the session endpoint names who is signed in before it yields the
 * bearer the usage endpoint needs. A session that does not match the configured account, or has no token, is never
 * read further; only the allow-listed quota fields of the usage answer ever leave the page. */
async function evaluateCodexFetch(session: CdpSession, expectedEmail: string | undefined) {
  return evaluateInPage(session, codexFetchExpression(expectedEmail));
}

/** The page script `evaluateCodexFetch` runs, exported so tests can execute the exact same source. */
export function codexFetchExpression(expectedEmail: string | undefined): string {
  return `
    (async () => {
      const codexSessionHasUser = ${codexSessionHasUser.toString()};
      const codexSessionStatus = ${codexSessionStatus.toString()};
      const codexSessionEmailMatches = ${codexSessionEmailMatches.toString()};
      const pickCodexWebQuotaFields = ${pickCodexWebQuotaFields.toString()};
      if (location.origin !== 'https://chatgpt.com') return { ok: false, status: null, data: null };
      const init = { credentials: 'include', cache: 'no-store', redirect: 'error' };
      const auth = await fetch('/api/auth/session', { ...init, headers: { accept: 'application/json' } });
      if (!auth.ok) return { ok: false, status: null, data: null };
      let body = null;
      let parsed = true;
      try { body = await auth.json(); } catch (_) { parsed = false; }
      if (!parsed) return { ok: false, status: null, data: null };
      const sessionStatus = codexSessionStatus(body, parsed);
      if (sessionStatus !== null) return { ok: false, status: sessionStatus, data: null };
      if (!codexSessionEmailMatches(body, ${JSON.stringify(expectedEmail ?? '')})) return { ok: false, identity: 'mismatch', status: null, data: null };
      const token = body && typeof body.accessToken === 'string' ? body.accessToken : '';
      if (!token) return { ok: false, status: 401, data: null };
      const headers = { accept: 'application/json', authorization: 'Bearer ' + token };
      if (body.account && typeof body.account.id === 'string' && body.account.id) headers['chatgpt-account-id'] = body.account.id;
      const response = await fetch('/backend-api/wham/usage', { ...init, headers });
      let raw = null;
      try { raw = response.ok ? await response.json() : null; } catch (_) {}
      const data = response.ok ? pickCodexWebQuotaFields(raw) : null;
      return { ok: response.ok && data !== null, status: response.status, data };
    })()
  `;
}

/** Test hook: forget website reads. */
export function resetClaudeWebReadsForTests(): void { webReads.clear(); webChecks.clear(); }

/** Test hook: forget which endpoints were swept and which tabs this process created. */
export function resetCdpHousekeepingForTests(): void { sweptEndpoints.clear(); ownTargets.clear(); }

/** Prefer proxy-owned quota observations when a matching or explicitly bound source exists.
 * An error observation must not trigger a second credential refresh owner. */
export function fetchCodexFromSnapshot(account: ProviderConfig, provided?: unknown, siblings: readonly ProviderConfig[] = []): ProviderUsage | null {
  const sourceUrl = 'proxy-collector:codex-quota';
  const missing = (): ProviderUsage => ({ account, ok: false, error: 'Configured proxy quota observation is missing', fetchedAt: '', sourceUrl });
  try {
    const snapshot = snapshotBody(provided) as { codex_usage?: Record<string, SnapshotQuotaEntry<CodexUsagePayload>> };
    const { entry } = quotaEntry(snapshot.codex_usage, account, siblings);
    if (!entry) return account.quota_snapshot_key ? missing() : null;
    return { account, ok: entry.ok === true && !!entry.data, ...snapshotObservationFields(entry), data: entry.ok ? entry.data : undefined,
      error: entry.ok && entry.data ? undefined : entry.error || 'Proxy quota collector failed', fetchedAt: entry.fetched_at || '', sourceUrl,
      ...(entry.last_usable_at ? { lastUsableAt: entry.last_usable_at } : {}) };
  } catch { return account.quota_snapshot_key ? missing() : null; }
}

function fetchProviderFromSnapshot<T extends AnyUsagePayload>(
  account: ProviderConfig,
  bucket: `${ProviderConfig['provider']}_usage`,
  sourceUrl: string,
  provided?: unknown,
  siblings: readonly ProviderConfig[] = [],
): ProviderUsage {
  const fetchedAt = '';
  try {
    const snapshot = snapshotBody(provided) as Record<string, Record<string, SnapshotQuotaEntry<T>> | undefined>;
    const { entry } = quotaEntry(snapshot[bucket], account, siblings);
    if (!entry) return { account, ok: false, error: `no ${bucket} entry in snapshot`, fetchedAt, sourceUrl };
    if (!entry.ok || !entry.data) {
      return {
        account,
        ok: false,
        status: typeof entry.status === 'number' ? entry.status : undefined,
        error: entry.error ?? 'collector fetch failed',
        fetchedAt: entry.fetched_at ?? fetchedAt,
        sourceUrl,
        ...snapshotProxyAuth(entry),
      };
    }
    return {
      account,
      ok: true,
      ...snapshotObservationFields(entry),
      data: entry.data,
      fetchedAt: entry.fetched_at ?? fetchedAt,
      sourceUrl,
      ...snapshotProxyAuth(entry),
    };
  } catch (error) {
    return { account, ok: false, error: error instanceof Error ? error.message : String(error), fetchedAt, sourceUrl };
  }
}

export function fetchAntigravityFromSnapshot(account: ProviderConfig, provided?: unknown, siblings: readonly ProviderConfig[] = []): ProviderUsage {
  return fetchProviderFromSnapshot<AntigravityUsagePayload>(account, 'antigravity_usage', 'proxy-collector:antigravity-quota', provided, siblings);
}

export function fetchMetaFromSnapshot(account: ProviderConfig, provided?: unknown, siblings: readonly ProviderConfig[] = []): ProviderUsage {
  return fetchProviderFromSnapshot<MetaUsagePayload>(account, 'meta_usage', 'proxy-collector:meta-quota', provided, siblings);
}

export function fetchXaiFromSnapshot(account: ProviderConfig, provided?: unknown, siblings: readonly ProviderConfig[] = []): ProviderUsage {
  return fetchProviderFromSnapshot<XaiUsagePayload>(account, 'xai_usage', 'proxy-collector:xai-quota', provided, siblings);
}

/** Read quota evidence already delivered by the collector, without contacting a provider. */
export function storedProviderUsage(account: ProviderConfig, snapshot: unknown, siblings: readonly ProviderConfig[]): ProviderUsage {
  const { provider } = account;
  if (provider === 'claude') return fetchClaudeFromSnapshot(account, snapshot, siblings);
  if (provider === 'codex') {
    const result = fetchCodexFromSnapshot(account, snapshot, siblings);
    if (result) return result;
  }
  return fetchProviderFromSnapshot<AnyUsagePayload>(account, `${provider}_usage`, 'collector-quota', snapshot, siblings);
}
