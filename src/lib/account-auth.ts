import type { AccountConfig } from './config';
import type { PublicUsageAccount } from './usage';

/** Project ownership and a configured navigation URL, never credential paths. */
export function publicUsageAccount(account: AccountConfig, managementUrl?: string): PublicUsageAccount {
  const { key, provider, label, email } = account;
  const authOwner = account.quota_snapshot_key ? 'cliproxy' : 'local';
  let authManagementUrl: string | undefined;
  if (provider === 'codex' && authOwner === 'cliproxy' && managementUrl) {
    try {
      const url = new URL(managementUrl);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search) {
        authManagementUrl = url.href;
      }
    } catch { /* Missing or invalid configuration leaves an explicit owner message. */ }
  }
  let manageUrl: string | undefined;
  if (account.manage_url) {
    try {
      const url = new URL(account.manage_url);
      if (url.protocol === 'https:' && !url.username && !url.password && !url.search) manageUrl = url.href;
    } catch { /* The provider settings can serve as a fallback. */ }
  }
  return { key, provider, label, email, ...(manageUrl ? { manageUrl } : {}), ...(provider === 'codex' ? { authOwner, authManagementUrl } : {}) };
}
