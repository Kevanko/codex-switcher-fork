import type { AccountWithUsage, UsageInfo } from "../types";
import { getPlanVisual } from "./accountVisuals";

export type LimitWindowKind = "primary" | "weekly" | "rolling";

export interface VisibleLimitWindow {
  key: string;
  kind: LimitWindowKind;
  usedPercent: number | null;
  idle?: boolean;
  windowMinutes: number | null;
  resetsAt: number | null;
}

function hasPercent(value: number | null | undefined): value is number {
  return value !== null && value !== undefined;
}

export function getUsageRemaining(usedPercent: number | null | undefined): number | null {
  if (!hasPercent(usedPercent)) return null;
  return Math.max(0, 100 - usedPercent);
}

// The short window takes precedence. Some free profiles only expose a long window.
export function warmWindow(u?: UsageInfo | null) {
  if (!u) return;
  const secondary = u.primary_used_percent == null;
  const minutes = secondary ? u.secondary_window_minutes : u.primary_window_minutes;
  if (!minutes || ![300, 10080, 43200].includes(minutes)) return;
  return { minutes, secondary, used: secondary ? u.secondary_used_percent : u.primary_used_percent,
    at: secondary ? u.secondary_resets_at : u.primary_resets_at };
}

export const WARM_RECHECK_MS = 15 * 60_000;

// Older builds recorded attempt time + window length before knowing the outcome.
export function legacyRecheck(until: number, minutes: number, now: number) {
  if (!Number.isFinite(until) || until <= now) return 0;
  return Math.min(until, now + WARM_RECHECK_MS, Math.max(0, until - minutes * 60_000 + WARM_RECHECK_MS));
}

type WarmWindow = NonNullable<ReturnType<typeof warmWindow>>;
export function confirmedWarmReset(first: WarmWindow, last: WarmWindow, elapsed: number, now: number) {
  if (first.minutes !== last.minutes || first.secondary !== last.secondary ||
      !last.at || last.at * 1000 <= now || last.used == null) return 0;
  const stable = elapsed >= 4000 && first.at === last.at && first.used === 0;
  return last.used > 0 || stable ? last.at * 1000 : 0;
}

export function confirmedDeadline(previous: AccountWithUsage, next: UsageInfo, now: number) {
  const w = warmWindow(next), old = warmWindow(previous.usage);
  if (!w?.at || w.at * 1000 <= now || next.error || next.from_cache || next.rate_limited ||
      old?.minutes !== w.minutes || old.at !== w.at || previous.usage?.error ||
      previous.usage?.from_cache || previous.usage?.rate_limited || previous.last_sign_in_issue) return;
  const elapsed = now - Date.parse(previous.cached_usage_updated_at ?? "");
  return previous.confirmedWindowReset === w.at || elapsed >= 4000 ? w.at : undefined;
}

export function isIdleWindow(account: AccountWithUsage): boolean {
  const u = account.usage, w = warmWindow(u);
  if (account.provider !== "codex" || account.auth_mode !== "chat_g_p_t" ||
      account.last_sign_in_issue || account.deactivated || !u || u.error || u.from_cache ||
      u.rate_limited || !w || w.used !== 0 || !w.at || account.confirmedWindowReset === w.at) return false;
  const fetched = Date.parse(account.cached_usage_updated_at ?? "") / 1000;
  return Math.abs(w.at - fetched - w.minutes * 60) <= 30;
}

export function getVisibleLimitWindows(account: AccountWithUsage): VisibleLimitWindow[] {
  const usage = account.usage;
  if (!usage || usage.error || account.deactivated || account.last_sign_in_issue ||
      (account.provider === "codex" && usage.from_cache)) return [];

  const isPremiumPlan = getPlanVisual(account).premium;
  const windows: VisibleLimitWindow[] = [];

  if (isPremiumPlan && hasPercent(usage.primary_used_percent)) {
    windows.push({
      key: "primary",
      kind: "primary",
      usedPercent: usage.primary_used_percent,
      windowMinutes: usage.primary_window_minutes,
      idle: isIdleWindow(account),
      resetsAt: isIdleWindow(account) ? null : usage.primary_resets_at,
    });
  }

  if (hasPercent(usage.secondary_used_percent)) {
    windows.push({
      key: "weekly",
      kind: "weekly",
      usedPercent: usage.secondary_used_percent,
      windowMinutes: usage.secondary_window_minutes,
      resetsAt: usage.secondary_resets_at,
    });
  } else if (!isPremiumPlan && hasPercent(usage.primary_used_percent)) {
    windows.push({
      key: "weekly-primary",
      kind: "rolling",
      usedPercent: usage.primary_used_percent,
      windowMinutes: usage.primary_window_minutes,
      resetsAt: usage.primary_resets_at,
    });
  }

  if (isIdleWindow(account)) {
    const target = windows.find(w => w.key === (warmWindow(usage)?.secondary ? "weekly" : "weekly-primary"));
    if (target) { target.idle = true; target.resetsAt = null; }
  }

  // A passed reset is not proof of available quota.
  const nowSec = Date.now() / 1000;
  // Keep the observed window label until a fresh response replaces the snapshot.
  return windows.map(w => w.resetsAt != null && w.resetsAt <= nowSec
    ? { ...w, usedPercent: null, resetsAt: null }
    : w);
}

// One targeted request per observed reset. A short grace period lets the server
// roll the window over. A repeated old timestamp must not cause a retry loop.
export function nextQuotaRefreshAt(account: AccountWithUsage, lastAttempt: number, blockedUntil: number): number {
  const u = account.usage;
  if (account.provider !== "codex" || account.auth_mode !== "chat_g_p_t" ||
      account.deactivated || account.last_sign_in_issue || account.usageLoading ||
      !u || u.error || u.from_cache) return Infinity;
  let next = Infinity;
  for (const reset of [u.primary_resets_at, u.secondary_resets_at]) {
    if (!reset || reset <= 0 || (isIdleWindow(account) && reset === warmWindow(u)?.at)) continue;
    const due = reset * 1000 + 2000;
    if (due > lastAttempt) next = Math.min(next, due);
  }
  return Math.max(next, blockedUntil);
}

export function getEffectiveRemainingPercent(account: AccountWithUsage): number | null {
  const windows = getVisibleLimitWindows(account);
  const remaining = windows.map(w => getUsageRemaining(w.usedPercent));
  if (remaining.includes(0)) return 0;
  if (!remaining.length || remaining.includes(null)) return null;
  return Math.min(...remaining.map(value => value!));
}

export function isAccountFullyLimited(account: AccountWithUsage): boolean {
  const remaining = getEffectiveRemainingPercent(account);
  return remaining !== null && remaining <= 0;
}

export function getMostLimitedResetWindow(account: AccountWithUsage): VisibleLimitWindow | null {
  const windows = getVisibleLimitWindows(account).filter(w => w.usedPercent !== null);
  if (windows.length === 0) return null;

  return windows.reduce((lowest, current) => {
    const lowestRemaining = getUsageRemaining(lowest.usedPercent) ?? 100;
    const currentRemaining = getUsageRemaining(current.usedPercent) ?? 100;
    return currentRemaining < lowestRemaining ? current : lowest;
  });
}

export function getResetProgressPercentForWindow(window: VisibleLimitWindow | null): number | null {
  if (!window?.resetsAt || !window.windowMinutes) return null;

  const nowSeconds = Date.now() / 1000;
  const windowSeconds = window.windowMinutes * 60;
  const remainingSeconds = Math.max(0, window.resetsAt - nowSeconds);
  const elapsedRatio = 1 - Math.min(1, remainingSeconds / windowSeconds);

  return Math.round(Math.max(0, Math.min(100, elapsedRatio * 100)));
}

export function hasRecoverableAuthError(usage: UsageInfo | undefined): boolean {
  const message = usage?.error;
  if (!message) return false;
  return /auth|oauth|token|unauthori[sz]ed|login|sign.?in|401|403|invalid_grant|refresh|credentials/i.test(
    message
  );
}

/**
 * Why an account cannot be used, if it cannot.
 *
 * Only faults that block sign-in are persistent: those grey the account out and
 * sink it to the bottom. A lapsed subscription is deliberately NOT one of them —
 * the account still works, it just lost its crown, which the plan badge already
 * says on its own.
 */
export type AccountFaultKind =
  | "auth_revoked"
  | "auth_expired"
  | "unreachable"
  | "forbidden"
  | "deactivated"
  | "server"
  | "http";

const PERSISTENT_FAULTS: AccountFaultKind[] = ["auth_revoked", "forbidden", "unreachable", "deactivated"];

export function getAccountFault(account: AccountWithUsage): AccountFaultKind | null {
  // Closed by OpenAI: stays marked until a fresh login or "it works again".
  if (account.deactivated) return "deactivated";
  if (account.last_sign_in_issue && account.last_sign_in_issue !== "stale") return account.last_sign_in_issue;
  const usage = account.usage;

  // A 429 is the provider asking us to wait, not a broken account.
  if (usage?.rate_limited) return null;

  if (usage?.error) {
    const kind = usage.error_kind;
    if (kind && kind !== "rate_limited") return kind as AccountFaultKind;
    // No kind: an older snapshot or a plain failure. Word-matching "token" is
    // not proof of a revoked login, so never grey the account out on a guess;
    // real revocations always arrive with an explicit `auth_revoked` kind.
    return hasRecoverableAuthError(usage) ? "auth_expired" : "http";
  }

  return null;
}

/** True for a fault that stops the account being usable until it is fixed. */
export function isAccountDead(account: AccountWithUsage): boolean {
  const fault = getAccountFault(account);
  return fault !== null && PERSISTENT_FAULTS.includes(fault);
}
