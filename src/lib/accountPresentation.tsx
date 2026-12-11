import { type Locale, translations, locale_label } from "../i18n";
import { type AccountWithUsage } from "../types";
import {
  getEffectiveRemainingPercent,
  getAccountFault,
  getVisibleLimitWindows,
  getUsageRemaining,
  getResetProgressPercentForWindow,
  type AccountFaultKind,
} from "./usageModel";
import { type PlanVisual, getPlanVisual } from "./accountVisuals";
import { RotateCcw, Users, Crown } from "lucide-react";


export const NEAR_LIMIT_REMAINING_THRESHOLD = 10;

export type StatusFilter = "all" | "ready" | "limit" | "error";

// Names a limit window by its length, so a 5-hour, weekly or 30-day quota reads
// as what it is. `short` is for the list rows, the long form for the card.
function windowName(minutes: number | null | undefined, kind: string, locale: Locale, short: boolean): string {
  const ru = locale === "ru";
  const m = minutes ?? (kind === "primary" ? 300 : 10080);
  if (m <= 6 * 60) {
    const h = Math.round(m / 60);
    return short ? `${h}${ru ? "ч" : "h"}` : ru ? `${h}-часовой лимит` : `${h}-hour limit`;
  }
  if (m <= 2 * 1440) {
    const h = Math.round(m / 60);
    return short ? `${h}${ru ? "ч" : "h"}` : ru ? `Лимит на ${h} ч` : `${h}-hour limit`;
  }
  if (m <= 8 * 1440) return short ? (ru ? "нед" : "wk") : ru ? "Недельный лимит" : "Weekly limit";
  if (m >= 27 * 1440 && m <= 32 * 1440) return short ? (ru ? "мес" : "mo") : ru ? "Месячный лимит" : "Monthly limit";
  const d = Math.round(m / 1440);
  return short ? `${d}${ru ? "д" : "d"}` : ru ? `Лимит на ${d} дн` : `${d}-day limit`;
}

// "Fri 15:40" / "пт 15:40", or a date when it is more than a week away.
export function formatResetAt(resetAt: number, locale: Locale): string {
  const d = new Date(resetAt * 1000);
  const loc = locale === "ru" ? "ru-RU" : "en-GB";
  const far = resetAt * 1000 - Date.now() > 6 * 86_400_000;
  return far
    ? d.toLocaleDateString(loc, { day: "numeric", month: "short" })
    : d.toLocaleString(loc, { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

export function getRemainingPercent(account: AccountWithUsage) {
  return getEffectiveRemainingPercent(account);
}

function getLimitTone(remaining: number | null): "success" | "warning" | "danger" | "muted" {
  if (remaining === null) return "muted";
  if (remaining <= 0) return "danger";
  if (remaining <= NEAR_LIMIT_REMAINING_THRESHOLD) return "warning";
  return "success";
}

export function formatResetCountdown(resetAt: number | null | undefined, locale: Locale): string {
  const t = translations[locale];
  if (!resetAt) return t.common.unknown;
  const diff = resetAt - Math.floor(Date.now() / 1000);
  if (diff <= 0) return t.common.now;
  if (diff < 60) return `${diff}${locale === "ru" ? "с" : "s"}`;
  return shortCountdown(resetAt, locale);
}

// "4ч 40м" / "5д 3ч" - the short form for list rows.
export function shortCountdown(resetAt: number | null | undefined, locale: Locale): string {
  if (!resetAt) return "";
  const ru = locale === "ru";
  const diff = resetAt - Math.floor(Date.now() / 1000);
  if (diff <= 0) return ru ? "сброс" : "reset";
  const d = Math.floor(diff / 86400), h = Math.floor((diff % 86400) / 3600), m = Math.floor((diff % 3600) / 60);
  const u = ru ? { d: "д", h: "ч", m: "м" } : { d: "d", h: "h", m: "m" };
  if (d >= 1) return `${d}${u.d} ${h}${u.h}`;
  if (h >= 1) return `${h}${u.h} ${m}${u.m}`;
  return `${Math.max(1, m)}${u.m}`;
}

export function formatAuthTokenCountdown(expiresAt: string | null | undefined, locale: Locale): {
  label: string; tone: "warning" | "danger" | "muted";
} {
  const t = translations[locale];
  if (!expiresAt) return { label: t.account.authTokenUnknown, tone: "muted" };
  const remainingMs = new Date(expiresAt).getTime() - Date.now();
  if (!Number.isFinite(remainingMs)) return { label: t.account.authTokenUnknown, tone: "muted" };
  if (remainingMs <= 0) return { label: t.account.authTokenExpired, tone: "danger" };
  const secs = Math.floor(remainingMs / 1000);
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  const ru = locale === "ru";
  const countdown = secs < 60 ? `${s}${ru ? "с" : "s"}`
    : h >= 48 ? `${Math.floor(h / 24)}${ru ? "д" : "d"} ${h % 24}${ru ? "ч" : "h"}`
    : h > 0 ? `${h}${ru ? "ч" : "h"} ${m}${ru ? "м" : "m"}` : `${m}${ru ? "м" : "m"}`;
  return { label: `${t.account.authTokenRefreshIn} ${countdown}`, tone: remainingMs <= 5 * 60 * 1000 ? "warning" : "muted" };
}

// "How long until the subscription renews" for the detail panel. The value comes
// from the account entitlement (or, as a fallback, the ChatGPT id_token claims),
// so it is available for parked accounts too — no network, no token refresh.
export function formatSubscriptionRenewal(expiresAt: string | null | undefined, locale: Locale): string {
  if (!expiresAt) return "—";
  const at = new Date(expiresAt).getTime();
  if (!Number.isFinite(at)) return "—";
  const date = new Date(at).toLocaleDateString(locale === "ru" ? "ru-RU" : "en-GB");
  const days = Math.ceil((at - Date.now()) / 86_400_000);
  if (days < 0) return locale_label(`истекла ${date}`, `expired ${date}`, locale);
  if (days === 0) return locale_label(`сегодня · ${date}`, `today · ${date}`, locale);
  return locale_label(`через ${days} дн · ${date}`, `in ${days}d · ${date}`, locale);
}

export function formatLastUsed(lastUsedAt: string | null, locale: Locale): string {
  if (!lastUsedAt) return "—";
  const diff = Math.floor((Date.now() - new Date(lastUsedAt).getTime()) / 1000);
  const ru = locale === "ru";
  const ago = (n: number, ruUnit: string, enUnit: string) => (ru ? `${n} ${ruUnit} назад` : `${n}${enUnit} ago`);
  if (diff < 5) return ru ? "сейчас" : "now";
  if (diff < 60) return ago(diff, "с", "s");
  if (diff < 3600) return ago(Math.floor(diff / 60), "мин", "m");
  if (diff < 86400) return ago(Math.floor(diff / 3600), "ч", "h");
  return ago(Math.floor(diff / 86400), "дн", "d");
}

export function isRateLimitedUsage(account: AccountWithUsage): boolean {
  return Boolean(account.usage?.rate_limited) || Boolean(account.usageWarning);
}

/** Parked Codex account whose saved sign-in aged out: its figures are old and it needs a login. */
export function isStaleLogin(account: AccountWithUsage): boolean {
  return account.provider === "codex" && !account.is_active && Boolean(account.usage?.from_cache) && !account.usage?.error;
}

export function needsCodexSignIn(account: AccountWithUsage): boolean {
  if (account.provider !== "codex" || account.auth_mode !== "chat_g_p_t") return false;
  const fault = getAccountFault(account);
  return isStaleLogin(account) || fault === "auth_expired" || fault === "auth_revoked" ||
    fault === "unreachable" || fault === "forbidden";
}

export function canAutoSignIn(account: AccountWithUsage): boolean {
  return account.provider === "codex" && account.auth_mode === "chat_g_p_t" && !account.deactivated &&
    Boolean(account.email && (account.mail_address || account.has_login_password || account.has_totp_secret));
}

export function isSubscriptionEnded(account: AccountWithUsage): boolean {
  return account.provider === "codex" && Date.parse(account.subscription_expires_at ?? "") <= Date.now();
}

export function getDisplayedPlan(account: AccountWithUsage, signInNeeded: boolean): PlanVisual {
  if (signInNeeded && isSubscriptionEnded(account)) {
    return { label: "Free", shortLabel: "Free", tone: "free", premium: false, insignia: null, colorVar: null };
  }
  return getPlanVisual(account);
}

export function getSubscriptionSortGroup(account: AccountWithUsage, signInNeeded: boolean): number {
  const plan = getDisplayedPlan(account, signInNeeded);
  if (plan.premium) return 2;
  return plan.tone === "free" && isSubscriptionEnded(account) ? 0 : 1;
}

export function getAccountHealthTone(account: AccountWithUsage): "success" | "warning" | "danger" | "muted" {
  if (account.usage?.error) return isRateLimitedUsage(account) ? "warning" : "danger";
  if (isStaleLogin(account)) return "warning";
  const r = getRemainingPercent(account);
  if (r === null) return "muted";
  if (r <= 0) return "danger";
  if (r <= NEAR_LIMIT_REMAINING_THRESHOLD) return "warning";
  return "success";
}

export function getRowStatus(account: AccountWithUsage): StatusFilter {
  if (account.usage?.error && !isRateLimitedUsage(account)) return "error";
  // Not "ready": the old figures say nothing about whether it signs in.
  if (needsCodexSignIn(account)) return "error";
  const r = getRemainingPercent(account);
  if (r !== null && r <= 0) return "limit";
  return "ready";
}

// Name colour follows how much is usable: plenty / running low / nothing left.
export function getNameTone(remaining: number | null): "ok" | "warn" | "bad" | "" {
  if (remaining === null) return "";
  if (remaining <= 0) return "bad";
  if (remaining <= 30) return "warn";
  return "ok";
}

export function getMeterTone(remaining: number | null): string {
  if (remaining === null) return "accent";
  if (remaining <= 0) return "red";
  if (remaining <= 30) return "amber";
  return "green";
}

export function getDotColor(tone: "success" | "warning" | "danger" | "muted"): string {
  if (tone === "success") return "var(--ok)";
  if (tone === "warning") return "var(--warn)";
  if (tone === "danger") return "var(--bad)";
  return "var(--text-3)";
}

export function getBarClass(tone: "success" | "warning" | "danger" | "muted"): string {
  if (tone === "warning") return "dcard-bar dcard-bar--warn";
  if (tone === "danger") return "dcard-bar dcard-bar--bad";
  if (tone === "success") return "dcard-bar dcard-bar--ok";
  return "dcard-bar dcard-bar--accent";
}

export function getActiveResetItems(account: AccountWithUsage, locale: Locale) {
  return getVisibleLimitWindows(account).map((w) => ({
    key: w.key,
    label: windowName(w.windowMinutes, w.kind, locale, false),
    short: windowName(w.windowMinutes, w.kind, locale, true),
    resetsAt: w.resetsAt,
    remaining: getUsageRemaining(w.usedPercent),
    tone: getLimitTone(getUsageRemaining(w.usedPercent)),
    /** How far through the window we are (0-100): the "XP bar" towards the reset. */
    elapsed: getResetProgressPercentForWindow(w),
  }));
}

// Spendable "limit resets": how many the account has, and whether one would apply now.
export function ResetBadge({ account, locale, size = 12 }: { account: AccountWithUsage; locale: Locale; size?: number }) {
  const n = account.usage?.reset_credits ?? 0;
  if (n <= 0) return null;
  const now = account.usage?.reset_credits_applicable ?? 0;
  const title = locale === "ru"
    ? `Сбросов лимита доступно: ${n}${now > 0 ? " - можно применить сейчас" : " (сейчас применить нельзя - лимиты не исчерпаны)"}`
    : `Limit resets available: ${n}${now > 0 ? " - can be used now" : " (not usable now - no limit is used up)"}`;
  return (
    <span className={"acc-reset" + (now > 0 ? " is-ready" : "")} title={title}>
      <RotateCcw size={size} />{n}
    </span>
  );
}

// ── Plan insignia ─────────────────────────────────────────────────────────────
// Rank gets metal, not another blue-to-purple SaaS ladder: a hollow glacier
// crown for Plus, a solid gold one for Pro, two verdigris figures for Team.
// Free and API-key accounts get nothing — absence is what makes the paid rows
// readable at a glance.
export function PlanMark({ plan, lapsed, locale, size = 13 }: { plan: PlanVisual; lapsed: boolean; locale: string; size?: number }) {
  const { insignia, tone, label } = plan;
  if (!insignia) return null;
  // Paid period ended and not renewed: grey crown until the plan itself drops to Free.
  const cls = "acc-mark acc-mark--" + (tone === "pro" ? "pro" : tone === "team" ? "team" : "plus") + (lapsed ? " is-lapsed" : "");
  const shown = lapsed ? `${label} · ${locale === "ru" ? "подписка истекла" : "subscription expired"}` : label;
  return (
    <span className={cls} title={shown} aria-label={shown}>
      {insignia === "team"
        ? <Users size={size} />
        : <Crown size={size} fill={insignia === "crown-solid" ? "currentColor" : "none"} />}
    </span>
  );
}

// What went wrong, in words the person can act on. Keyed off the backend's
// error_kind so the UI never has to show a raw "API error: 403 Forbidden".
export function describeFault(
  kind: AccountFaultKind,
  locale: Locale
): { short: string; detail: string } {
  const ru = locale === "ru";
  switch (kind) {
    case "auth_revoked":
      return {
        short: ru ? "Вход отозван" : "Signed out",
        detail: ru
          ? "OpenAI отклонила сессию. Авторизуйся в этом аккаунте заново."
          : "OpenAI rejected the session. Sign in to this account again.",
      };
    case "deactivated":
      return {
        short: ru ? "Аккаунт закрыт" : "Account closed",
        detail: ru
          ? "OpenAI удалила или деактивировала этот аккаунт. Войти в него нельзя, автовход отключён. Код из почты получить можно. Если аккаунт вернули - нажми «Аккаунт снова работает»."
          : "OpenAI deleted or deactivated this account. It cannot be signed in to and auto sign-in is off. Codes from the mailbox still work. If it was restored, press “Account works again”.",
      };
    case "forbidden":
      return {
        short: ru ? "Нет доступа" : "No access",
        detail: ru
          ? "Доступ к аккаунту закрыт — обычно это исключение из организации или блокировка."
          : "Access to this account is closed — usually removal from an organisation, or a ban.",
      };
    case "unreachable":
      return {
        short: ru ? "Не пускает" : "Locked out",
        detail: ru
          ? "Сохранённый вход больше не принимают. Авторизуйся в этом аккаунте заново."
          : "The saved sign-in is no longer accepted. Sign in to this account again.",
      };
    case "auth_expired":
      return {
        short: ru ? "Токен истёк" : "Token expired",
        detail: ru
          ? "Токен доступа устарел. Открой Codex / Claude Code с этим аккаунтом — вход обновится сам."
          : "The access token went stale. Open Codex / Claude Code on this account and it refreshes itself.",
      };
    case "server":
      return {
        short: ru ? "Сбой OpenAI" : "OpenAI is down",
        detail: ru
          ? "OpenAI отвечает ошибкой. Данные показаны из кэша, повтор будет автоматически."
          : "OpenAI is returning an error. Showing cached data; this retries on its own.",
      };
    default:
      return {
        short: ru ? "Ошибка запроса" : "Request failed",
        detail: ru
          ? "Не удалось получить данные об использовании."
          : "Could not read usage data for this account.",
      };
  }
}
