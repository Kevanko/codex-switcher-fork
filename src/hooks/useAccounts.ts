import { useState, useEffect, useCallback, useRef } from "react";
import type {
  AccountInfo,
  UsageInfo,
  AccountWithUsage,
  WarmupSummary,
  ImportAccountsSummary,
  MailCode,
} from "../types";
import { invokeBackend, isTauriRuntime, type FileSource } from "../lib/platform";
import { allowsPoll, lastCheck, pollChanged } from "../lib/background";
import { confirmedDeadline, nextQuotaRefreshAt } from "../lib/usageModel";

type SignInIssue = NonNullable<AccountInfo["last_sign_in_issue"]>;

function getSignInIssue(usage: UsageInfo | undefined): SignInIssue | null {
  switch (usage?.error_kind) {
    case "auth_revoked":
    case "auth_expired":
    case "unreachable":
    case "forbidden":
      return usage.error_kind;
    default:
      return usage?.from_cache && !usage.error ? "stale" : null;
  }
}

function usageWithSignInIssue(account: AccountInfo, issue: SignInIssue): UsageInfo {
  return {
    ...account.cached_usage,
    account_id: account.id,
    plan_type: account.cached_usage?.plan_type ?? account.plan_type,
    primary_used_percent: account.cached_usage?.primary_used_percent ?? null,
    primary_window_minutes: account.cached_usage?.primary_window_minutes ?? null,
    primary_resets_at: account.cached_usage?.primary_resets_at ?? null,
    secondary_used_percent: account.cached_usage?.secondary_used_percent ?? null,
    secondary_window_minutes: account.cached_usage?.secondary_window_minutes ?? null,
    secondary_resets_at: account.cached_usage?.secondary_resets_at ?? null,
    has_credits: account.cached_usage?.has_credits ?? null,
    unlimited_credits: account.cached_usage?.unlimited_credits ?? null,
    credits_balance: account.cached_usage?.credits_balance ?? null,
    error: issue === "stale" ? null : "Saved sign-in rejected",
    error_kind: issue === "stale" ? null : issue,
    from_cache: issue === "stale",
    rate_limited: false,
  };
}

function hydrateAccountUsage(account: AccountInfo): AccountWithUsage {
  const isCodexOAuth = account.provider === "codex" && account.auth_mode === "chat_g_p_t";
  const expiry = Date.parse(account.auth_token_expires_at ?? "");
  const lastFetch = Date.parse(account.cached_usage_updated_at ?? "");
  const issue = account.last_sign_in_issue ??
    (isCodexOAuth && !account.is_active && expiry <= Date.now() && !(lastFetch >= expiry) ? "stale" : null);
  return {
    ...account,
    last_sign_in_issue: issue,
    usage: issue ? usageWithSignInIssue(account, issue) : account.cached_usage ?? undefined,
    usageLoading: false,
  };
}

function applyUsageResult(account: AccountWithUsage, usage: UsageInfo): AccountWithUsage {
  const codexOAuth = account.provider === "codex" && account.auth_mode === "chat_g_p_t";
  const previousIssue = account.last_sign_in_issue ?? (codexOAuth ? getSignInIssue(account.usage) : null);
  const nextIssue = codexOAuth || usage.error ? getSignInIssue(usage) : null;
  const fresh = !usage.error && !usage.from_cache && !usage.rate_limited;
  if (previousIssue && !fresh && (!nextIssue || nextIssue === "stale") && usage.error_kind !== "deactivated") {
    return { ...account, usageWarning: Boolean(usage.rate_limited), usageLoading: false };
  }
  if (usage.rate_limited && account.usage && !account.usage.error) {
    return { ...account, usageWarning: true, usageLoading: false };
  }
  return {
    ...account,
    deactivated: account.deactivated || usage.error_kind === "deactivated",
    last_sign_in_issue: fresh ? null : nextIssue ?? account.last_sign_in_issue,
    confirmedWindowReset: confirmedDeadline(account, usage, Date.now()),
    cached_usage: fresh ? usage : account.cached_usage,
    cached_usage_updated_at: fresh ? new Date().toISOString() : account.cached_usage_updated_at,
    usage,
    usageWarning: Boolean(usage.rate_limited),
    usageLoading: false,
  };
}

// Pacing for the automatic background poll. The active account is deliberately
// polled GENTLY, not aggressively: its OAuth token is also used by the running
// Codex CLI / Claude Code, which poll the same usage endpoint, so hammering it
// every minute is exactly what trips a 429. Usage windows (5h/7d) move slowly,
// so a few minutes of staleness in the background is fine — selecting an
// account or pressing Refresh always fetches immediately.
const ACTIVE_USAGE_REFRESH_MS = 300_000; // 5 min
const INACTIVE_USAGE_REFRESH_MS = 900_000; // 15 min
// Random per-account stagger added on top of the base interval so our polls do
// not phase-lock with each other or with the external CLI's own 60s cycle.
const USAGE_REFRESH_JITTER_MS = 120_000;
const RATE_LIMIT_FRONTEND_BACKOFF_MS = 330_000; // > backend cooldown floor (300s)

// Stable per-account jitter in [0, USAGE_REFRESH_JITTER_MS) derived from the id,
// so an account's effective interval is consistent across ticks (no thrashing).
function usageJitterForAccount(accountId: string): number {
  let hash = 0;
  for (let i = 0; i < accountId.length; i++) {
    hash = (hash * 31 + accountId.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % USAGE_REFRESH_JITTER_MS;
}

export interface RefreshSummary {
  total: number;
  ok: number;
  failed: number;
  cached: number;
  rateLimited: number;
}

type UsageAttempt = {
  generation: number;
  result: () => Promise<UsageInfo | undefined>;
};

function isNetworkError(msg: string): boolean {
  if (!navigator.onLine) return true;
  const m = msg.toLowerCase();
  return (
    m.includes("connection refused") ||
    m.includes("failed to send") ||
    m.includes("timed out") ||
    m.includes("dns error") ||
    m.includes("failed to connect") ||
    m.includes("error sending request") ||
    m.includes("error trying to connect") ||
    m.includes("tcp connect") ||
    m.includes("network") ||
    m.includes("no route to host") ||
    m.includes("os error 10060") ||   // Windows connection timeout
    m.includes("os error 10061") ||   // Windows connection refused
    m.includes("os error 11001") ||   // Windows DNS lookup failed
    m.includes("timed out") ||
    m.includes("dns") ||
    m.includes("name or service not known") ||
    m.includes("no such host") ||
    m.includes("socket")
  );
}

export function useAccounts() {
  const [accounts, setAccounts] = useState<AccountWithUsage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [networkOffline, setNetworkOffline] = useState(false);
  const accountsRef = useRef<AccountWithUsage[]>([]);
  // Per-account pacing state for the automatic poll.
  const lastBatch = useRef(0);
  const usageAttemptAtRef = useRef<Record<string, number>>({});
  // Bumped when an account gets a new session (re-login): answers to requests
  // started with the old session are dropped instead of overwriting fresh data.
  const sessionGenRef = useRef<Record<string, number>>({});
  const usageInFlight = useRef(new Map<string, UsageAttempt>());
  const usageBlockedUntilRef = useRef<Record<string, number>>({});
  // Debounce for OS "online" events, which fire on every adapter change on Windows.
  const lastOnlineRefreshRef = useRef<number>(0);

  useEffect(() => {
    accountsRef.current = accounts;
  }, [accounts]);

  const buildUsageError = useCallback(
    (accountId: string, message: string, planType: string | null): UsageInfo => ({
      account_id: accountId,
      plan_type: planType,
      primary_used_percent: null,
      primary_window_minutes: null,
      primary_resets_at: null,
      secondary_used_percent: null,
      secondary_window_minutes: null,
      secondary_resets_at: null,
      has_credits: null,
      unlimited_credits: null,
      credits_balance: null,
      error: message,
    }),
    []
  );

  const loadAccounts = useCallback(async (preserveUsage = false, renewedAccountId?: string) => {
    try {
      setLoading(true);
      setError(null);
      const accountList = await invokeBackend<AccountInfo[]>("list_accounts");
      
      if (preserveUsage) {
        // Preserve existing usage data when just updating account info
        setAccounts((prev) => {
          const usageMap = new Map(
            prev.map((a) => [a.id, a])
          );
          return accountList.map((a) => {
            const hydrated = hydrateAccountUsage(a);
            const preserved = a.id === renewedAccountId || hydrated.last_sign_in_issue || a.deactivated || a.cached_usage?.error ? undefined : usageMap.get(a.id);
            return {
              ...hydrated,
              usage: preserved?.usage ?? hydrated.usage,
              confirmedWindowReset: preserved?.confirmedWindowReset,
              usageLoading: preserved?.usageLoading ?? hydrated.usageLoading,
              usageWarning: preserved?.usageWarning ?? hydrated.usageWarning,
            };
          });
        });
      } else {
        setAccounts(accountList.map(hydrateAccountUsage));
      }
      return accountList;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshUsage = useCallback(
    async (
      accountList?: AccountInfo[] | AccountWithUsage[],
      options?: { auto?: boolean; onProgress?: (done: number, total: number) => void }
    ): Promise<RefreshSummary> => {
      const summary: RefreshSummary = { total: 0, ok: 0, failed: 0, cached: 0, rateLimited: 0 };
      try {
        let list: AccountInfo[] | AccountWithUsage[] = [
          ...(accountList ?? accountsRef.current),
        ];

        // Parked (inactive) *Claude* accounts are frozen like a powered-off PC:
        // never contacted, served from cache only. Anthropic rotates refresh
        // tokens with reuse detection, so refreshing an account another client
        // also holds logs that client out of everything (see docs/claude-sessions.md).
        //
        // Codex is different: get_usage_with_chatgpt_auth reads a parked account
        // with its stored *access* token and never touches the token endpoint —
        // a usage GET rotates nothing. So parked Codex accounts keep showing live
        // remaining quota and reset windows instead of an empty card.
        list = list.filter((account) => account.provider !== "claude");

        if (options?.auto) {
          // Automatic poll: skip accounts refreshed recently or cooling down after a 429.
          const now = Date.now();
          list = list.filter((account) => {
            if (!navigator.onLine || !allowsPoll(account) || now < (usageBlockedUntilRef.current[account.id] ?? 0)) return false;
            const lastAttempt = lastCheck(account, usageAttemptAtRef.current[account.id]);
            const base = account.is_active
              ? ACTIVE_USAGE_REFRESH_MS
              : INACTIVE_USAGE_REFRESH_MS;
            const minInterval = base + usageJitterForAccount(account.id);
            return now - lastAttempt >= minInterval;
          });
        } else {
          // Manual/explicit refresh: never bypass an active 429 cooldown, or we
          // just walk straight back into the rate limit.
          const now = Date.now();
          list = list.filter(
            (account) => now >= (usageBlockedUntilRef.current[account.id] ?? 0)
          );
        }

        list = list.filter(({ id }) => usageInFlight.current.get(id)?.generation !== (sessionGenRef.current[id] ?? 0));
        if (options?.auto) {
          if (Date.now() - lastBatch.current < 30000) return summary;
          if (list.length) lastBatch.current = Date.now();
          list = list.sort((a,b) => Number(b.is_active) - Number(a.is_active) ||
            lastCheck(a, usageAttemptAtRef.current[a.id]) - lastCheck(b, usageAttemptAtRef.current[b.id])).slice(0, 3);
        }
        if (list.length === 0) {
          return summary;
        }

        const accountIds = [...new Set(list.map((account) => account.id))];
        const usageResults = new Map<string, UsageInfo>();
        const completed = new Map<string, UsageInfo>();
        options?.onProgress?.(0, accountIds.length);
        const receive = (usage: UsageInfo) => {
          const id = usage.account_id;
          if (!attempts.has(id) || completed.has(id)) return;
          completed.set(id, usage);
          options?.onProgress?.(completed.size, accountIds.length);
          if (!isCurrent(id)) return;
          if (usage.rate_limited) usageBlockedUntilRef.current[id] = Date.now() + RATE_LIMIT_FRONTEND_BACKOFF_MS;
          setAccounts(prev => prev.map(account => account.id !== id || !isCurrent(id)
            ? account : applyUsageResult(account, usage)));
        };
        // Register every generation before awaiting the dynamic IPC import.
        const request = (async () => {
          if (!isTauriRuntime()) return invokeBackend<UsageInfo[]>("refresh_all_accounts_usage", { accountIds });
          const { Channel } = await import("@tauri-apps/api/core");
          const progress = new Channel<UsageInfo>();
          progress.onmessage = receive;
          try {
            return await invokeBackend<UsageInfo[]>("refresh_usage_stream", { accountIds, progress });
          } finally {
            progress.onmessage = () => {};
          }
        })();
        const attempts = new Map<string, UsageAttempt>();
        const attemptStamp = Date.now();
        accountIds.forEach((id) => {
          const attempt: UsageAttempt = {
            generation: sessionGenRef.current[id] ?? 0,
            result: async () => completed.get(id) ?? (await request).find((usage) => usage.account_id === id),
          };
          attempts.set(id, attempt);
          usageInFlight.current.set(id, attempt);
          usageAttemptAtRef.current[id] = attemptStamp;
        });
        summary.total = accountIds.length;
        const isCurrent = (id: string) => attempts.get(id)?.generation === (sessionGenRef.current[id] ?? 0);

        setAccounts((prev) =>
          prev.map((account) =>
            isCurrent(account.id)
              ? { ...account, usageLoading: true }
              : account
          )
        );

        let networkErrorCount = 0;
        let currentResults = 0;

        try {
          const results = await request;
          for (const usage of results) {
            receive(usage);
            if (!isCurrent(usage.account_id)) continue;
            currentResults++;
            if (usage.error && isNetworkError(usage.error)) {
              networkErrorCount++;
              continue;
            }
            usageResults.set(usage.account_id, usage);
          }
        } catch (error) {
          if (!accountIds.some(isCurrent)) return { ...summary, total: 0 };
          setAccounts((prev) => prev.map((account) =>
            isCurrent(account.id) ? { ...account, usageLoading: false } : account
          ));
          throw error;
        } finally {
          for (const [id, attempt] of attempts) {
            if (usageInFlight.current.get(id) === attempt) usageInFlight.current.delete(id);
          }
        }

        // If every request failed with a network error → we're offline.
        if (networkErrorCount > 0 && networkErrorCount === currentResults) {
          setNetworkOffline(true);
        }

        // Some succeeded → we're back online (or were never offline).
        if (currentResults > networkErrorCount) setNetworkOffline(false);

        usageResults.forEach((usage, id) => {
          if (usage.rate_limited) {
            usageBlockedUntilRef.current[id] = Date.now() + RATE_LIMIT_FRONTEND_BACKOFF_MS;
            summary.rateLimited++;
          } else if (usage.from_cache) summary.cached++;
          else if (!usage.error) summary.ok++;
        });
        // Errors, thrown requests and dropped stale answers all count as not refreshed.
        summary.failed = summary.total - summary.ok - summary.cached - summary.rateLimited;

        if (completed.size !== accountIds.length) {
          setAccounts(prev => prev.map(account => isCurrent(account.id) && !completed.has(account.id)
            ? { ...account, usageLoading: false } : account));
        }
        return summary;
      } catch (err) {
        console.error("Failed to refresh usage:", err);
        throw err;
      }
    },
    []
  );

  const refreshSingleUsage = useCallback(async (
    accountId: string,
    options?: { force?: boolean }
  ) => {
    if (!options?.force && Date.now() < (usageBlockedUntilRef.current[accountId] ?? 0)) return;
    const generation = sessionGenRef.current[accountId] ?? 0;
    const isCurrent = () => (sessionGenRef.current[accountId] ?? 0) === generation;
    const previous = usageInFlight.current.get(accountId);
    if (previous?.generation === generation) {
      try {
        const usage = await previous.result();
        return isCurrent() ? usage : undefined;
      } catch (error) {
        if (isCurrent()) throw error;
        return undefined;
      }
    }

    const request = invokeBackend<UsageInfo>("get_usage", { accountId, force: options?.force ?? false });
    const attempt: UsageAttempt = { generation, result: () => request };
    usageInFlight.current.set(accountId, attempt);
    try {
      setAccounts((prev) =>
        prev.map((a) => a.id === accountId && isCurrent() ? { ...a, usageLoading: true } : a)
      );
      usageAttemptAtRef.current[accountId] = Date.now();
      const usage = await request;
      if (!isCurrent()) return undefined;
      setNetworkOffline(false);
      if (usage.rate_limited) {
        usageBlockedUntilRef.current[accountId] = Date.now() + RATE_LIMIT_FRONTEND_BACKOFF_MS;
      }
      setAccounts((prev) =>
        prev.map((a) => a.id === accountId && isCurrent() ? applyUsageResult(a, usage) : a)
      );
      return usage;
    } catch (err) {
      if (!isCurrent()) return undefined;
      const message = err instanceof Error ? err.message : String(err);
      if (isNetworkError(message)) {
        setNetworkOffline(true);
        setAccounts((prev) =>
          prev.map((a) => a.id === accountId && isCurrent() ? applyUsageResult(a, buildUsageError(accountId, message, a.plan_type ?? null)) : a)
        );
        throw err;
      }
      console.error("Failed to refresh single usage:", err);
      setAccounts((prev) =>
        prev.map((a) =>
          a.id === accountId && isCurrent()
            ? applyUsageResult(a, buildUsageError(accountId, message, a.plan_type ?? null))
            : a
        )
      );
      throw err;
    } finally {
      if (usageInFlight.current.get(accountId) === attempt) usageInFlight.current.delete(accountId);
    }
  }, [buildUsageError]);

  const warmupAccount = useCallback(async (accountId: string) => {
    try {
      await invokeBackend("warmup_account", { accountId });
    } catch (err) {
      console.error("Failed to warm up account:", err);
      throw err;
    }
  }, []);

  const warmupAllAccounts = useCallback(async () => {
    try {
      return await invokeBackend<WarmupSummary>("warmup_all_accounts");
    } catch (err) {
      console.error("Failed to warm up all accounts:", err);
      throw err;
    }
  }, []);

  const afterSwitch = useCallback(async (accountId: string, previousId?: string) => {
    const ids = new Set(previousId ? [previousId, accountId] : [accountId]);
    for (const id of ids) {
      sessionGenRef.current[id] = (sessionGenRef.current[id] ?? 0) + 1;
    }
    const list = await loadAccounts(true, accountId);
    // Keep quota requests off the critical path of switching.
    const pair = list.filter(a => ids.has(a.id) && !a.deactivated && (a.provider === "claude" || allowsPoll(a)) &&
      Date.now() >= (usageBlockedUntilRef.current[a.id] ?? 0));
    if (pair.some(a => a.provider === "claude")) {
      for (const a of pair) void refreshSingleUsage(a.id).catch(() => {});
    } else if (pair.length) {
      void refreshUsage(pair).catch(() => {});
    }
  }, [loadAccounts, refreshSingleUsage, refreshUsage]);

  const switchAccount = useCallback(async (accountId: string) => {
    const provider = accountsRef.current.find(a => a.id === accountId)?.provider;
    const previous = accountsRef.current.find(a => a.provider === provider && a.is_active);
    await invokeBackend("switch_account", { accountId });
    await afterSwitch(accountId, previous?.id);
  }, [afterSwitch]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const listener = import("@tauri-apps/api/event").then(({ listen }) =>
      listen<string>("accounts-changed", ({ payload }) => {
        const previous = accountsRef.current.find(a => a.provider === "codex" && a.is_active);
        void afterSwitch(payload, previous?.id);
      }));
    return () => { void listener.then(dispose => dispose()); };
  }, [afterSwitch]);

  const deleteAccount = useCallback(
    async (accountId: string) => {
      try {
        const removedAccount = accountsRef.current.find((account) => account.id === accountId);
        await invokeBackend("delete_account", { accountId });

        setAccounts((prev) => prev.filter((account) => account.id !== accountId));

        if (removedAccount?.is_active) {
          await loadAccounts(true);
        }
      } catch (err) {
        throw err;
      }
    },
    [loadAccounts]
  );

  const renameAccount = useCallback(
    async (accountId: string, newName: string) => {
      try {
        await invokeBackend("rename_account", { accountId, newName });
        await loadAccounts(true); // Preserve usage data
      } catch (err) {
        throw err;
      }
    },
    [loadAccounts]
  );

  const importFromFile = useCallback(
    async (source: FileSource, name: string) => {
      try {
        if (typeof source === "string") {
          await invokeBackend<AccountInfo>("add_account_from_file", { path: source, name });
        } else {
          const contents = await source.text();
          await invokeBackend<AccountInfo>("add_account_from_auth_json_text", {
            name,
            contents,
          });
        }
        const accountList = await loadAccounts();
        await refreshUsage(accountList, { auto: true });
      } catch (err) {
        throw err;
      }
    },
    [loadAccounts, refreshUsage]
  );

  const importClaudeFromFile = useCallback(
    async (source: FileSource, name: string) => {
      try {
        if (typeof source === "string") {
          await invokeBackend<AccountInfo>("add_claude_account_from_file", { path: source, name });
        } else {
          const contents = await source.text();
          await invokeBackend<AccountInfo>("add_claude_account_from_credentials_text", {
            name,
            contents,
          });
        }
        await loadAccounts();
      } catch (err) {
        throw err;
      }
    },
    [loadAccounts]
  );

  const startOAuthLogin = useCallback(async (accountName: string) => {
    try {
      const info = await invokeBackend<{ auth_url: string; callback_port: number; expires_at_ms: number }>(
        "start_login",
        { accountName }
      );
      return info;
    } catch (err) {
      throw err;
    }
  }, []);

  const completeOAuthLogin = useCallback(async () => {
    const account = await invokeBackend<AccountInfo>("complete_login");
    await loadAccounts(true);
    void refreshSingleUsage(account.id).catch(() => {});
    return account;
  }, [loadAccounts, refreshSingleUsage]);

  const completeOAuthReauth = useCallback(async (accountId: string) => {
    const account = await invokeBackend<AccountInfo>("complete_reauth_login", { accountId });
    sessionGenRef.current[accountId] = (sessionGenRef.current[accountId] ?? 0) + 1;
    delete usageBlockedUntilRef.current[accountId];
    await loadAccounts(true, accountId);
    void refreshSingleUsage(accountId, { force: true }).catch(() => {});
    return account;
  }, [loadAccounts, refreshSingleUsage]);

  const setAccountMail = useCallback(
    (accountId: string, address: string, password: string) =>
      invokeBackend<void>("set_account_mail", { accountId, address, password }).then(() => loadAccounts(true)),
    [loadAccounts]
  );

  const setAccountLoginPassword = useCallback(
    (accountId: string, password: string) =>
      invokeBackend<void>("set_account_login_password", { accountId, password }).then(() => loadAccounts(true)),
    [loadAccounts]
  );

  /** Saves the authenticator setup key of an account; an empty key removes it. */
  const setAccountTotpSecret = useCallback(
    (accountId: string, secret: string) =>
      invokeBackend<void>("set_totp_secret", { accountId, secret }).then(() => loadAccounts(true)),
    [loadAccounts]
  );

  /** Sign in again by itself: browser steps + the code from the linked mailbox. */
  const autoRelogin = useCallback(async (accountId: string) => {
    const account = await invokeBackend<AccountInfo>("auto_relogin", { accountId });
    sessionGenRef.current[accountId] = (sessionGenRef.current[accountId] ?? 0) + 1;
    delete usageBlockedUntilRef.current[accountId];
    // Only the re-logged account: a full batch per auto-login ran into 429s.
    await loadAccounts(true, accountId);
    void refreshSingleUsage(accountId, { force: true }).catch(() => {});
    return account;
  }, [loadAccounts, refreshSingleUsage]);

  const checkMailLogin = useCallback(
    (address: string, password: string) => invokeBackend<void>("check_mail_login", { address, password }),
    []
  );

  /** Newest login code: from the account's saved mailbox, or from typed-in credentials. */
  const fetchLoginCode = useCallback(
    (args: { accountId?: string; address?: string; password?: string; since?: number }) =>
      args.accountId
        ? invokeBackend<MailCode | null>("fetch_login_code", { accountId: args.accountId, since: args.since })
        : invokeBackend<MailCode | null>("fetch_login_code_with", { address: args.address, password: args.password, since: args.since }),
    []
  );

  const exportAccountJson = useCallback(
    (accountId: string, includeBindings = false) => invokeBackend<string>("export_account_json", { accountId, includeBindings }),
    []
  );

  const removeAccountAndSession = useCallback(
    async (accountId: string) => {
      await invokeBackend("remove_account_and_session", { accountId });
      await loadAccounts();
    },
    [loadAccounts]
  );

  const importAccountJson = useCallback(
    async (contents: string, name: string, options?: { batch?: boolean }) => {
      const account = await invokeBackend<AccountInfo>("import_account_json", {
        contents,
        name: name || null,
      });
      if (!options?.batch) {
        await loadAccounts(true);
        await refreshUsage([account]);
      }
      return account;
    },
    [loadAccounts, refreshUsage]
  );

  const exportAccountsSlimText = useCallback(async () => {
    try {
      return await invokeBackend<string>("export_accounts_slim_text");
    } catch (err) {
      throw err;
    }
  }, []);

  const importAccountsSlimText = useCallback(
    async (payload: string) => {
      try {
        const summary = await invokeBackend<ImportAccountsSummary>("import_accounts_slim_text", {
          payload,
        });
        const accountList = await loadAccounts();
        await refreshUsage(accountList, { auto: true });
        return summary;
      } catch (err) {
        throw err;
      }
    },
    [loadAccounts, refreshUsage]
  );

  const exportAccountsFullEncryptedFile = useCallback(
    async (path: string, passphrase?: string) => {
      try {
        await invokeBackend("export_accounts_full_encrypted_file", { path, passphrase });
      } catch (err) {
        throw err;
      }
    },
    []
  );

  const importAccountsFullEncryptedFile = useCallback(
    async (path: string, passphrase?: string) => {
      try {
        const summary = await invokeBackend<ImportAccountsSummary>(
          "import_accounts_full_encrypted_file",
          { path, passphrase }
        );
        const accountList = await loadAccounts();
        await refreshUsage(accountList, { auto: true });
        return summary;
      } catch (err) {
        throw err;
      }
    },
    [loadAccounts, refreshUsage]
  );

  const cancelOAuthLogin = useCallback(async () => {
    try {
      await invokeBackend("cancel_login");
    } catch (err) {
      console.error("Failed to cancel login:", err);
    }
  }, []);

  const checkClaudeFileStatus = useCallback(async (): Promise<
    "file_not_found" | "matched" | "unknown"
  > => {
    try {
      return await invokeBackend<"file_not_found" | "matched" | "unknown">(
        "check_claude_file_status"
      );
    } catch (err) {
      console.error("Failed to check Claude file status:", err);
      return "matched";
    }
  }, []);

  const checkCodexFileStatus = useCallback(async (): Promise<
    "file_not_found" | "matched" | "unknown"
  > => {
    try {
      return await invokeBackend<"file_not_found" | "matched" | "unknown">(
        "check_codex_file_status"
      );
    } catch (err) {
      console.error("Failed to check Codex file status:", err);
      return "matched";
    }
  }, []);

  const addCodexFromActiveSession = useCallback(
    async (name: string) => {
      const account = await invokeBackend<AccountInfo>(
        "add_codex_account_from_active_session",
        { name }
      );
      await loadAccounts();
      await refreshUsage([account]);
      return account;
    },
    [loadAccounts, refreshUsage]
  );

  const addClaudeFromActiveSession = useCallback(
    async (name: string) => {
      const account = await invokeBackend<AccountInfo>(
        "add_claude_account_from_active_session",
        { name }
      );
      await loadAccounts();
      return account;
    },
    [loadAccounts]
  );

  const updateActiveClaudeFromFile = useCallback(async () => {
    await invokeBackend("update_active_claude_account_from_file");
    await loadAccounts(true);
  }, [loadAccounts]);

  const clearClaudeActiveSession = useCallback(async () => {
    await invokeBackend("clear_claude_active_session");
    await loadAccounts(true);
  }, [loadAccounts]);

  const loadMaskedAccountIds = useCallback(async () => {
    try {
      return await invokeBackend<string[]>("get_masked_account_ids");
    } catch (err) {
      console.error("Failed to load masked account IDs:", err);
      return [];
    }
  }, []);

  const saveMaskedAccountIds = useCallback(async (ids: string[]) => {
    try {
      await invokeBackend("set_masked_account_ids", { ids });
    } catch (err) {
      console.error("Failed to save masked account IDs:", err);
    }
  }, []);

  useEffect(() => {
    void loadAccounts().then((accountList) => refreshUsage(accountList.map(hydrateAccountUsage), { auto: true })).catch(() => {});

    const tick = () => { void refreshUsage(undefined, { auto: true }).catch(() => {}); };
    const resume = () => { if (!document.hidden) tick(); };
    const interval = window.setInterval(tick, 60000);
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [loadAccounts, refreshUsage]);

  // Share one deadline across profiles. Catch up after sleep or returning
  // from the tray without polling every account on focus.
  useEffect(() => {
    const dueAt = (a: AccountWithUsage) => allowsPoll(a) ? nextQuotaRefreshAt(a,
      lastCheck(a, usageAttemptAtRef.current[a.id]), usageBlockedUntilRef.current[a.id] ?? 0) : Infinity;
    const refreshDue = () => {
      if (!navigator.onLine) return;
      const now = Date.now();
      const due = accountsRef.current.filter(a => dueAt(a) <= now).slice(0, 3);
      if (due.length) void refreshUsage(due).catch(() => {});
    };
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!navigator.onLine) return;
      const next = accountsRef.current.reduce((min, a) => Math.min(min, dueAt(a)), Infinity);
      if (Number.isFinite(next)) {
        const delay = Math.max(0, next - Date.now());
        timer = delay > 2147483647 ? window.setTimeout(schedule, 2147483647)
          : window.setTimeout(refreshDue, delay);
      }
    };
    schedule();
    window.addEventListener(pollChanged, schedule);
    window.addEventListener("focus", schedule);
    window.addEventListener("online", schedule);
    document.addEventListener("visibilitychange", schedule);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener(pollChanged, schedule);
      window.removeEventListener("focus", schedule);
      window.removeEventListener("online", schedule);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [accounts, refreshUsage]);

  // When the browser/OS signals the network is back, retry usage — but debounced,
  // because Windows fires "online" on every adapter/VPN change, and respecting
  // 429 cooldowns (manual refreshUsage path) so we don't walk back into a limit.
  useEffect(() => {
    const handleOnline = () => {
      setNetworkOffline(false);
      const now = Date.now();
      if (now - lastOnlineRefreshRef.current < 30_000) return;
      lastOnlineRefreshRef.current = now;
      refreshUsage(undefined, { auto: true }).catch(() => {});
    };
    const handleOffline = () => setNetworkOffline(true);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, [refreshUsage]);

  return {
    accounts,
    loading,
    error,
    networkOffline,
    loadAccounts,
    refreshUsage,
    refreshSingleUsage,
    warmupAccount,
    warmupAllAccounts,
    switchAccount,
    deleteAccount,
    renameAccount,
    importFromFile,
    importClaudeFromFile,
    exportAccountsSlimText,
    importAccountsSlimText,
    exportAccountJson,
    importAccountJson,
    removeAccountAndSession,
    exportAccountsFullEncryptedFile,
    importAccountsFullEncryptedFile,
    setAccountMail,
    setAccountLoginPassword,
    setAccountTotpSecret,
    autoRelogin,
    checkMailLogin,
    fetchLoginCode,
    startOAuthLogin,
    completeOAuthLogin,
    completeOAuthReauth,
    cancelOAuthLogin,
    loadMaskedAccountIds,
    saveMaskedAccountIds,
    checkClaudeFileStatus,
    checkCodexFileStatus,
    addCodexFromActiveSession,
    addClaudeFromActiveSession,
    updateActiveClaudeFromFile,
    clearClaudeActiveSession,
  };
}
