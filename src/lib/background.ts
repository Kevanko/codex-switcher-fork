import { getPlanVisual } from "./accountVisuals";
import type { AccountInfo, AccountWithUsage } from "../types";

export type PollMode = "off" | "active" | "always" | "paid";
const prefix = "switcher.poll.v1.";
export const pollChanged = "switcher-poll-changed";

export function modeFor(id: string): PollMode {
  try {
    const value = localStorage.getItem(prefix + id);
    return value === "always" || value === "off" || value === "active" ? value : "paid";
  } catch { return "off"; }
}

export function changeMode(id: string, value: PollMode) {
  localStorage.setItem(prefix + id, value);
  window.dispatchEvent(new Event(pollChanged));
}

export function paidProfile(a: AccountWithUsage) {
  const expiry = Date.parse(a.subscription_expires_at ?? "");
  if (Number.isFinite(expiry) && expiry <= Date.now()) return false;
  return getPlanVisual({ ...a, usage: a.usage ?? a.cached_usage ?? undefined }).premium;
}

export function allowsPoll(a: AccountWithUsage, mode = modeFor(a.id)) {
  return a.provider === "codex" && a.auth_mode === "chat_g_p_t" && !a.deactivated && !a.last_sign_in_issue &&
    (mode === "always" || (mode === "active" && a.is_active) || (mode === "paid" && paidProfile(a)));
}

export const promptChanged = "switcher-signin-prompt";
const promptKey = "switcher.signin-prompt.v1.";
export function promptEnabled(id: string) {
  try { return localStorage.getItem(promptKey + id) === "1"; }
  catch { return false; }
}

export function changePrompt(id: string, enabled: boolean) {
  localStorage.setItem(promptKey + id, enabled ? "1" : "0");
  window.dispatchEvent(new Event(promptChanged));
}

export function needsPrompt(a: AccountWithUsage) {
  return a.provider === "codex" && a.auth_mode === "chat_g_p_t" && !a.deactivated &&
    ["stale", "auth_expired", "auth_revoked"].includes(a.last_sign_in_issue ?? "");
}

export function lastCheck(a: AccountInfo, attempted = 0) {
  const saved = Date.parse(a.cached_usage_updated_at ?? "");
  return Math.max(attempted, saved <= Date.now() ? saved : 0);
}

// Display saved configuration only. No inference about authentication success.
export function savedMethod(a: AccountInfo) {
  if (a.deactivated || a.last_sign_in_issue) return null;
  if (a.has_totp_secret) return "totp";
  if (a.mail_address) return "mail";
  return a.has_login_password ? "password" : null;
}

export function allowsWarmup(a: AccountInfo, enabled: boolean) {
  return enabled && a.provider === "codex" && !a.deactivated && !a.last_sign_in_issue;
}
