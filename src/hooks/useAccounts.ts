import { useState, useEffect, useCallback, useRef } from "react";
import type {
  AccountInfo,
  UsageInfo,
  AccountWithUsage,
  WarmupSummary,
  ImportAccountsSummary,
  MailCode,
} from "../types";
import { invokeBackend, type FileSource } from "../lib/platform";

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
  const issue = isCodexOAuth && (account.last_sign_in_issue ??
    (!account.is_active && expiry <= Date.now() && !(lastFetch >= expiry) ? "stale" : null));
  return {
    ...account,
    usage: issue ? usageWithSignInIssue(account, issue) : account.cached_usage ?? undefined,
    usageLoading: false,
  };
}

function applyUsageResult(account: AccountWithUsage, usage: UsageInfo): AccountWithUsage {
  const codexOAuth = account.provider === "codex" && account.auth_mode === "chat_g_p_t";
  const previousIssue = codexOAuth ? getSignInIssue(account.usage) : null;
  const nextIssue = codexOAuth ? getSignInIssue(usage) : null;
  const fresh = !usage.error && !usage.from_cache && !usage.rate_limited;
  if (previousIssue && !fresh && (!nextIssue || nextIssue === "stale") && usage.error_kind !== "deactivated") {
    return { ...account, usageWarning: false, usageLoading: false };
  }
  if (usage.rate_limited && account.usage && !account.usage.error) {
    return { ...account, usageWarning: true, usageLoading: false };
  }
  return {
    ...account,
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
  // Low concurrency spreads requests out instead of firing them as one burst.
  const maxConcurrentUsageRequests = 3;
  // Per-account pacing state for the automatic poll.
  const usageAttemptAtRef = useRef<Record<string, number>>({});
  // Bumped when an account gets a new session (re-login): answers to requests
  // started with the old session are dropped instead of overwriting fresh data.
  const sessionGenRef = useRef<Record<string, number>>({});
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

  const runWithConcurrency = useCallback(
    async <T,>(
      items: T[],
      worker: (item: T) => Promise<void>,
      concurrency: number
    ) => {
      if (items.length === 0) return;
      const limit = Math.min(Math.max(concurrency, 1), items.length);
      let index = 0;
      const runners = Array.from({ length: limit }, async () => {
        while (true) {
          const current = index++;
          if (current >= items.length) return;
          await worker(items[current]);
        }
      });
      await Promise.allSettled(runners);
    },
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
            prev.map((a) => [a.id, { usage: a.usage, usageLoading: a.usageLoading }])
          );
          return accountList.map((a) => {
            const hydrated = hydrateAccountUsage(a);
            const preserved = a.id === renewedAccountId ? undefined : usageMap.get(a.id);
            return {
              ...hydrated,
              usage: preserved?.usage ?? hydrated.usage,
              usageLoading: preserved?.usageLoading ?? hydrated.usageLoading,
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
      options?: { refreshMetadata?: boolean; auto?: boolean }
    ): Promise<RefreshSummary> => {
      const summary: RefreshSummary = { total: 0, ok: 0, failed: 0, cached: 0, rateLimited: 0 };
      try {
        let list: AccountInfo[] | AccountWithUsage[] = [
          ...(accountList ?? accountsRef.current),
        ];

        // Parked (inactive) *Claude* accounts are frozen like a powered-off PC:
        // never contacted, served from cache only. Anthropic rotates refresh
        // tokens with reuse detection, so refreshing an account another client
        // also holds logs that client out of everything (see PROBLEMS.md).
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
            if (now < (usageBlockedUntilRef.current[account.id] ?? 0)) return false;
            const lastAttempt = usageAttemptAtRef.current[account.id] ?? 0;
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

        if (list.length === 0) {
          return summary;
        }

        if (options?.refreshMetadata) {
          // Metadata refresh is a ChatGPT-only operation; skip Claude accounts.
          await runWithConcurrency(
            list.filter((account) => account.provider !== "claude"),
            async (account) => {
              await invokeBackend<AccountInfo>("refresh_account_metadata", {
                accountId: account.id,
              });
            },
            maxConcurrentUsageRequests
          );

          list = await loadAccounts(true);
        }

        const accountIds = list.map((account) => account.id);
        const accountIdSet = new Set(accountIds);
        const usageResults = new Map<string, UsageInfo>();

        const attemptStamp = Date.now();
        const genAtStart: Record<string, number> = {};
        accountIds.forEach((id) => {
          usageAttemptAtRef.current[id] = attemptStamp;
          genAtStart[id] = sessionGenRef.current[id] ?? 0;
        });
        summary.total = accountIds.length;

        setAccounts((prev) =>
          prev.map((account) =>
            accountIdSet.has(account.id)
              ? { ...account, usageLoading: true }
              : account
          )
        );

        let networkErrorCount = 0;

        await runWithConcurrency(
          list,
          async (account) => {
            try {
              const usage = await invokeBackend<UsageInfo>("get_usage", {
                accountId: account.id,
              });
              usageResults.set(account.id, usage);
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              if (isNetworkError(message)) {
                networkErrorCount++;
              } else {
                console.error("Failed to refresh usage:", err);
                if (!("usage" in account) || !account.usage) {
                  usageResults.set(
                    account.id,
                    buildUsageError(account.id, message, account.plan_type ?? null)
                  );
                }
              }
            }
          },
          maxConcurrentUsageRequests
        );

        // If every request failed with a network error → we're offline.
        // Don't overwrite account data with errors; just set the offline flag.
        if (networkErrorCount > 0 && networkErrorCount === list.length) {
          setNetworkOffline(true);
          setAccounts((prev) =>
            prev.map((a) => accountIdSet.has(a.id) ? { ...a, usageLoading: false } : a)
          );
          return summary;
        }

        // Some succeeded → we're back online (or were never offline).
        if (networkErrorCount === 0) setNetworkOffline(false);

        usageResults.forEach((usage, id) => {
          // A new session arrived while this request ran: its answer is about the old one.
          if ((sessionGenRef.current[id] ?? 0) !== genAtStart[id]) {
            usageResults.delete(id);
            return;
          }
          if (usage.rate_limited) {
            usageBlockedUntilRef.current[id] = Date.now() + RATE_LIMIT_FRONTEND_BACKOFF_MS;
            summary.rateLimited++;
          } else if (usage.from_cache) summary.cached++;
          else if (!usage.error) summary.ok++;
        });
        // Errors, thrown requests and dropped stale answers all count as not refreshed.
        summary.failed = summary.total - summary.ok - summary.cached - summary.rateLimited;

        setAccounts((prev) =>
          prev.map((account) => {
            const usage = usageResults.get(account.id);
            // Failed in the background with older data on screen: stop the spinner anyway.
            if (!usage) return accountIdSet.has(account.id) ? { ...account, usageLoading: false } : account;
            return applyUsageResult(account, usage);
          })
        );
        return summary;
      } catch (err) {
        console.error("Failed to refresh usage:", err);
        throw err;
      }
    },
    [buildUsageError, loadAccounts, maxConcurrentUsageRequests, runWithConcurrency]
  );

  const refreshSingleUsage = useCallback(async (
    accountId: string,
    options?: { refreshMetadata?: boolean; force?: boolean }
  ) => {
    try {
      if (options?.refreshMetadata) {
        await invokeBackend<AccountInfo>("refresh_account_metadata", { accountId });
        await loadAccounts(true);
      }

      setAccounts((prev) =>
        prev.map((a) => a.id === accountId ? { ...a, usageLoading: true } : a)
      );
      usageAttemptAtRef.current[accountId] = Date.now();
      const sessionGen = sessionGenRef.current[accountId] ?? 0;
      const usage = await invokeBackend<UsageInfo>("get_usage", { accountId, force: options?.force ?? false });
      if ((sessionGenRef.current[accountId] ?? 0) !== sessionGen) {
        setAccounts((prev) => prev.map((a) => a.id === accountId ? { ...a, usageLoading: false } : a));
        return undefined;
      }
      setNetworkOffline(false);
      if (usage.rate_limited) {
        usageBlockedUntilRef.current[accountId] = Date.now() + RATE_LIMIT_FRONTEND_BACKOFF_MS;
      }
      setAccounts((prev) =>
        prev.map((a) => a.id === accountId ? applyUsageResult(a, usage) : a)
      );
      return usage;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isNetworkError(message)) {
        setNetworkOffline(true);
        setAccounts((prev) =>
          prev.map((a) => a.id === accountId ? { ...a, usageLoading: false } : a)
        );
        throw err;
      }
      console.error("Failed to refresh single usage:", err);
      setAccounts((prev) =>
        prev.map((a) =>
          a.id === accountId
            ? { ...a, usage: a.usage ?? buildUsageError(accountId, message, a.plan_type ?? null), usageLoading: false }
            : a
        )
      );
      throw err;
    }
  }, [buildUsageError, loadAccounts]);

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

  const switchAccount = useCallback(
    async (accountId: string) => {
      try {
        await invokeBackend("switch_account", { accountId });
        await loadAccounts(true); // Preserve usage data
      } catch (err) {
        throw err;
      }
    },
    [loadAccounts]
  );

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
        await refreshUsage(accountList);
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
      const info = await invokeBackend<{ auth_url: string; callback_port: number }>(
        "start_login",
        { accountName }
      );
      return info;
    } catch (err) {
      throw err;
    }
  }, []);

  const completeOAuthLogin = useCallback(async () => {
    try {
      const account = await invokeBackend<AccountInfo>("complete_login");
      const accountList = await loadAccounts();
      await refreshUsage(accountList);
      return account;
    } catch (err) {
      throw err;
    }
  }, [loadAccounts, refreshUsage]);

  const completeOAuthReauth = useCallback(async (accountId: string) => {
    try {
      const account = await invokeBackend<AccountInfo>("complete_reauth_login", { accountId });
      sessionGenRef.current[accountId] = (sessionGenRef.current[accountId] ?? 0) + 1;
      const accountList = await loadAccounts();
      await refreshUsage(accountList);
      return account;
    } catch (err) {
      throw err;
    }
  }, [loadAccounts, refreshUsage]);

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
    // Only the re-logged account: a full batch per auto-login ran into 429s.
    await loadAccounts(true, accountId);
    await refreshSingleUsage(accountId, { force: true });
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
    async (contents: string, name: string) => {
      const account = await invokeBackend<AccountInfo>("import_account_json", {
        contents,
        name: name || null,
      });
      const accountList = await loadAccounts();
      await refreshUsage(accountList);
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
        await refreshUsage(accountList);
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
        await refreshUsage(accountList);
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
      const accountList = await loadAccounts();
      await refreshUsage(accountList);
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
    loadAccounts().then((accountList) => refreshUsage(accountList));

    // Auto-refresh tick every 60 seconds; per-account pacing inside refreshUsage
    // decides who actually gets fetched (active ~5 min, inactive ~15 min, both
    // jittered) so we don't out-poll the provider on the shared active token.
    const interval = setInterval(() => {
      refreshUsage(undefined, { auto: true }).catch(() => {});
    }, 60000);

    return () => clearInterval(interval);
  }, [loadAccounts, refreshUsage]);

  // When the browser/OS signals the network is back, retry usage — but debounced,
  // because Windows fires "online" on every adapter/VPN change, and respecting
  // 429 cooldowns (manual refreshUsage path) so we don't walk back into a limit.
  useEffect(() => {
    const handleOnline = () => {
      setNetworkOffline(false);
      const now = Date.now();
      if (now - lastOnlineRefreshRef.current < 30_000) return;
      lastOnlineRefreshRef.current = now;
      refreshUsage().catch(() => {});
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
