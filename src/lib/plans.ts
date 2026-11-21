import type { CodexUsagePayload, MetaUsagePayload, ProviderUsage, XaiUsagePayload } from './usage';

/**
 * The plan a provider reports for an account right now, from its own usage endpoint (Codex: chatgpt.com's
 * `plan_type`, also sent as the `x-codex-plan-type` header; Meta Muse: `subs_tier_name`; xAI: `subscription_tier`).
 * Credential file names and the subscription inventory are written by people and drift (an auth file still named
 * `…-pro.json` after the account moved to Plus); the endpoint is the provider's answer, so it is what the page shows.
 * Claude's usage endpoint reports no plan.
 */
export function reportedPlan(result: ProviderUsage | undefined): string | null {
  if (!result?.ok) return null;
  if (result.account.provider === 'codex') {
    const plan = (result.data as CodexUsagePayload | undefined)?.plan_type;
    return typeof plan === 'string' && plan.trim() ? plan.trim() : null;
  }
  if (result.account.provider === 'meta') {
    const plan = (result.data as MetaUsagePayload | undefined)?.subs_tier_name;
    return typeof plan === 'string' && plan.trim() ? plan.trim() : null;
  }
  if (result.account.provider === 'xai') {
    const plan = (result.data as XaiUsagePayload | undefined)?.subscription_tier;
    return typeof plan === 'string' && plan.trim() ? plan.trim() : null;
  }
  return null;
}

const PLAN_NAMES: Record<string, string> = { free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' };
/** `plus` → `ChatGPT Plus`; an unknown value is shown as the provider sent it. */
export function planName(provider: string, plan: string): string {
  const name = PLAN_NAMES[plan.toLowerCase()] ?? plan;
  return provider === 'codex' ? `ChatGPT ${name}` : name;
}

/** Whether a declared plan text names the reported plan as a word ("ChatGPT Pro" names `pro`, not `plus`). */
export function declaredPlanMatches(declared: string, reported: string): boolean {
  const words = declared.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.includes(reported.toLowerCase());
}

export type PlanEvidence = { plan: string; accountKey: string; declared: string };
/**
 * For a subscription row: the provider-reported plan of the first linked account whose report differs from the
 * declared plan, or null when every linked account agrees or reports nothing.
 */
export function planDrift(subscription: { plan: string; accountKeys: string[] }, accounts: readonly ProviderUsage[]): PlanEvidence | null {
  for (const key of subscription.accountKeys) {
    const result = accounts.find((entry) => entry.account.key === key);
    const reported = reportedPlan(result);
    if (reported && !declaredPlanMatches(subscription.plan, reported)) return { plan: planName(result!.account.provider, reported), accountKey: key, declared: subscription.plan };
  }
  return null;
}
