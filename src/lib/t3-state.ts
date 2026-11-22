export type T3Selection = {
  instanceId: string;
  model: string;
  options?: { id: string; value: string | boolean }[];
};

export type T3Candidate = T3Selection & {
  provider?: string;
  quota?: T3Quota;
  available?: boolean;
};

type T3Quota = {
  remaining_fraction: number | null;
  status: string;
  reset_at?: string | null;
  observed_at?: string | null;
  max_age_seconds?: number;
};

export type T3Thread = {
  threadId: string;
  title?: string;
  project?: string;
  role?: string;
  status: string;
  busy?: boolean;
  activeFailover?: boolean;
  failedLimit?: boolean;
  orig_sel?: T3Selection | null;
  current?: T3Selection | null;
  candidates?: T3Candidate[];
};

export const failoverModes = ['live', 'dry', 'pause_auto'] as const;
export type FailoverMode = typeof failoverModes[number];

export type T3State = {
  threads: T3Thread[];
  error?: string;
  autoFailoverMode?: FailoverMode;
  candidates?: T3Candidate[];
  quotas?: Record<string, T3Quota>;
};

export type T3Summary = {
  totalThreads: number;
  activeFailovers: number;
  heldCount: number;
  failedLimitCount: number;
  autoFailoverMode?: string;
};

type RawThread = Partial<T3Thread> & {
  thread?: string;
  original?: T3Selection | null;
  model?: T3Selection | null;
  busy?: boolean;
  failover?: boolean;
  held?: unknown;
  failed_limit?: boolean;
};

type RawCandidate = Partial<T3Candidate> & { selection?: T3Selection };

type QuotaRow = T3Quota & { provider: string; scope?: string; group?: string; model?: string; models?: string[] };
const providerName = (value: string) => {
  const name = value.toLowerCase();
  return ({ claudeagent: 'claude', muse: 'meta' } as Record<string, string>)[name] ?? name;
};

function candidateQuota(candidate: T3Candidate, quotas: T3State['quotas'], quotaRows: QuotaRow[]): T3Quota | undefined {
  const provider = providerName(candidate.provider ?? candidate.instanceId);
  const rows = quotaRows.filter(row => row?.provider === provider);
  const model = candidate.model.toLowerCase();
  const groupKey = provider === 'antigravity' && !model.includes('argon')
    && /claude|gpt|opus|sonnet|haiku|fable|oss/.test(model) ? 'claude_gpt' : undefined;
  const group = rows.find(row => row.scope === 'group' && (row.models?.includes(candidate.model)
    || row.model === candidate.model || (row.group && (row.group === groupKey || model.includes(row.group.toLowerCase())))));
  return candidate.quota ?? group ?? quotas?.[provider] ?? rows.find(row => row.scope === 'provider');
}

function normalizeCandidates(candidates: RawCandidate[] | undefined): T3Candidate[] | undefined {
  return Array.isArray(candidates) ? candidates.flatMap(candidate => {
    const selection = candidate?.selection ?? candidate;
    if (typeof selection?.instanceId !== 'string' || typeof selection.model !== 'string') return [];
    return [{
      instanceId: selection.instanceId, model: selection.model, options: selection.options,
      provider: candidate.provider, quota: candidate.quota, available: candidate.available,
    }];
  }) : undefined;
}

export function normalizeT3State(value: unknown): T3State | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const envelope = value as Partial<T3State> & {
    t3_orchestration?: { threads?: RawThread[]; candidates?: RawCandidate[]; error?: string | null };
    threads?: RawThread[];
    candidates?: RawCandidate[];
    quotas_live?: { providers?: T3State['quotas'] } | QuotaRow[];
    auto_failover_mode?: string;
    failover_mode?: string;
  };
  const raw = envelope.t3_orchestration ?? envelope;
  if (!Array.isArray(raw.threads)) return undefined;
  const quotaRows = Array.isArray(envelope.quotas_live) ? envelope.quotas_live : [];
  const quotas = envelope.quotas ?? (Array.isArray(envelope.quotas_live) ? undefined : envelope.quotas_live?.providers);
  const withQuota = (candidates?: RawCandidate[]) => normalizeCandidates(candidates)?.map(candidate =>
    ({ ...candidate, quota: candidateQuota(candidate, quotas, quotaRows) }));
  const threads = (raw.threads as RawThread[]).flatMap(thread => {
    const threadId = thread?.threadId ?? thread?.thread;
    if (typeof threadId !== 'string' || !threadId) return [];
    const status = thread.held || thread.status === 'held' ? 'held'
      : thread.failed_limit || thread.status === 'usage_limit' ? 'usage_limit'
        : thread.failover || ['failover', 'active_failover'].includes(thread.status ?? '') ? 'failover'
          : thread.status === 'failed' ? 'failed' : 'ok';
    return [{
      threadId, title: thread.title, project: thread.project, role: thread.role, status,
      busy: thread.busy === true,
      orig_sel: thread.orig_sel ?? thread.original, current: thread.current ?? thread.model,
      candidates: withQuota(thread.candidates),
      activeFailover: thread.failover === true || ['failover', 'active_failover'].includes(thread.status ?? ''),
      failedLimit: thread.failed_limit === true || thread.status === 'usage_limit',
    }];
  });
  const rawMode = envelope.autoFailoverMode ?? envelope.auto_failover_mode ?? envelope.failover_mode;
  const mode = rawMode === 'paused' ? 'pause_auto' : rawMode;
  return {
    threads,
    candidates: withQuota(raw.candidates),
    quotas,
    autoFailoverMode: failoverModes.find(value => value === mode),
    error: 'error' in raw && typeof raw.error === 'string' ? raw.error : undefined,
  };
}

export function summarizeT3State(value: unknown): T3Summary | undefined {
  const state = normalizeT3State(value);
  if (!state || state.error) return undefined;
  return {
    totalThreads: state.threads.length,
    activeFailovers: state.threads.filter(thread => thread.activeFailover).length,
    heldCount: state.threads.filter(thread => thread.status === 'held').length,
    failedLimitCount: state.threads.filter(thread => thread.failedLimit).length,
    ...(state.autoFailoverMode ? { autoFailoverMode: state.autoFailoverMode } : {}),
  };
}


export function activeSessionProviders(snapshot: unknown): Set<string> {
  const state = normalizeT3State(snapshot);
  const providers = new Set<string>();
  if (!state || state.error) return providers;
  for (const thread of state.threads) {
    if ((!thread.busy && thread.status !== 'usage_limit') || !thread.current) continue;
    const candidate = [...(thread.candidates ?? []), ...(state.candidates ?? [])]
      .find(item => item.instanceId === thread.current?.instanceId && item.model === thread.current.model);
    providers.add(providerName(candidate?.provider ?? thread.current.instanceId));
  }
  return providers;
}
