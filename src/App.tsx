import {
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ElementType,
} from "react";
import { LogicalSize } from "@tauri-apps/api/dpi";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  AlertTriangle,
  Bot,
  Boxes,
  Check,
  ChevronDown,
  Clock,
  Copy,
  Crown,
  RotateCcw,
  Ban,
  Database,
  Download,
  FileJson,
  Eye,
  EyeOff,
  FolderInput,
  FilePenLine,
  KeyRound,
  Loader2,
  Monitor,
  Moon,
  PencilLine,
  RefreshCcw,
  Search,
  Share2,
  ShieldCheck,
  Mail,
  Settings2,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  Upload,
  UserRound,
  Users,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import { useAccounts } from "./hooks/useAccounts";
import { AddAccountModal, UpdateChecker, ClaudeTokenPanel, ZcodePanel } from "./components";
import type { AddAccountDraftStatus } from "./components/AddAccountModal";
import { GravityGrid } from "./components/GravityGrid";
import { BackupsList } from "./components/BackupsList";
import type { AccountWithUsage, MailCode, ClaudeTokenAccountInfo, UsageInfo, ZcodeAccountInfo } from "./types";
import {
  exportFullBackupFile,
  importFullBackupFile,
  invokeBackend,
  isTauriRuntime,
} from "./lib/platform";
import { getPlanVisual, type PlanVisual } from "./lib/accountVisuals";
import {
  colorHex,
  loadAccountLooks,
  saveAccountLooks,
  type AccountLook,
} from "./lib/accountLooks";
import { LookIcon, LookPicker } from "./components/AccountLookPicker";
import {
  getAccountFault,
  getEffectiveRemainingPercent,
  getResetProgressPercentForWindow,
  getUsageRemaining,
  getVisibleLimitWindows,
  hasRecoverableAuthError,
  isAccountDead,
  type AccountFaultKind,
} from "./lib/usageModel";
import {
  getSystemLocale,
  getSystemTheme,
  translations,
  type AppText,
  type LanguagePreference,
  type Locale,
  type ThemeMode,
  type ThemePreference,
} from "./i18n";
import "./App.css";

const THEME_STORAGE_KEY = "codex-switcher-theme";
const LANGUAGE_STORAGE_KEY = "codex-switcher-language";
const ACCENT_STORAGE_KEY = "codex-switcher-accent";
const WINDOW_SIZE_STORAGE_KEY = "codex-switcher-window-size";
// v2: the old key was written on every launch, so everyone had "compact" saved; start fresh on the middle mode.
const CARD_DENSITY_STORAGE_KEY = "codex-switcher-card-density-v2";
const PALETTE_STORAGE_KEY = "codex-switcher-palette";
const FONT_STORAGE_KEY = "codex-switcher-font";
const TEXT_SCALE_STORAGE_KEY = "codex-switcher-text-scale";
const TRAY_MODE_STORAGE_KEY = "codex-switcher-tray-mode";
const ACTIVE_TAB_STORAGE_KEY = "codex-switcher-active-tab";
const NEAR_LIMIT_REMAINING_THRESHOLD = 10;

type AccentPreset = "green" | "cyan" | "blue" | "amber" | "rose" | "clay" | "frost" | "mauve";
type Palette = "graphite" | "clay" | "nord" | "mocha";
type FontPreset = "plex" | "system" | "serif" | "mono" | "geometric";
type TextScale = "s" | "m" | "l" | "xl";
type ProviderTab = "codex" | "claude";
type ConfigModalMode = "slim_export" | "slim_import";
type CardDensity = "compact" | "comfortable" | "detailed";
type StatusFilter = "all" | "ready" | "limit" | "error";
type ResizeDirection = "East" | "North" | "NorthEast" | "NorthWest" | "South" | "SouthEast" | "SouthWest" | "West";

// Everything that goes wrong in the UI also lands in ~/.codex-switcher/app.log.
function logUi(level: "error" | "warn" | "info", message: string) {
  if (!isTauriRuntime()) return;
  void invokeBackend("log_event", { level, message }).catch(() => {});
}

const currentWindow = isTauriRuntime() ? getCurrentWindow() : null;
const isMacOs =
  typeof navigator !== "undefined" &&
  /(Mac|iPhone|iPod|iPad)/i.test(navigator.userAgent);

const accentPresets: Record<
  AccentPreset,
  { label: string; accent: string; soft: string; strong: string; border: string; glow: string; contrast: string }
> = {
  green:  { label: "Signal green",  accent: "#18a872", soft: "rgba(24,168,114,.15)", strong: "rgba(24,168,114,.24)", border: "rgba(24,168,114,.32)", glow: "rgba(24,168,114,.2)",  contrast: "#f7fffb" },
  cyan:   { label: "Cyan glass",    accent: "#18a0c8", soft: "rgba(24,160,200,.15)", strong: "rgba(24,160,200,.24)", border: "rgba(24,160,200,.32)", glow: "rgba(24,160,200,.2)",  contrast: "#f7fdff" },
  blue:   { label: "Control blue",  accent: "#3e7ce9", soft: "rgba(62,124,233,.15)", strong: "rgba(62,124,233,.24)", border: "rgba(62,124,233,.32)", glow: "rgba(62,124,233,.2)",  contrast: "#f8fbff" },
  amber:  { label: "Amber focus",   accent: "#d88b22", soft: "rgba(216,139,34,.16)", strong: "rgba(216,139,34,.24)", border: "rgba(216,139,34,.34)", glow: "rgba(216,139,34,.2)",  contrast: "#211305" },
  rose:   { label: "Rose pulse",    accent: "#d15a7d", soft: "rgba(209,90,125,.16)", strong: "rgba(209,90,125,.24)", border: "rgba(209,90,125,.34)", glow: "rgba(209,90,125,.21)", contrast: "#fff8fb" },
  clay:   { label: "Clay",          accent: "#d97757", soft: "rgba(217,119,87,.16)", strong: "rgba(217,119,87,.24)", border: "rgba(217,119,87,.34)", glow: "rgba(217,119,87,.2)",  contrast: "#fffaf6" },
  frost:  { label: "Frost",         accent: "#5e81ac", soft: "rgba(94,129,172,.16)", strong: "rgba(94,129,172,.24)", border: "rgba(94,129,172,.34)", glow: "rgba(94,129,172,.2)",  contrast: "#f7faff" },
  mauve:  { label: "Mauve",         accent: "#9d6cf0", soft: "rgba(157,108,240,.16)", strong: "rgba(157,108,240,.24)", border: "rgba(157,108,240,.34)", glow: "rgba(157,108,240,.2)", contrast: "#fcf9ff" },
};

// Each palette suggests an accent; picking the palette applies it, and the
// accent can still be changed afterwards.
const palettes: Record<Palette, { label: string; swatch: [string, string]; accent: AccentPreset }> = {
  graphite: { label: "Graphite", swatch: ["#0d1014", "#e9ecef"], accent: "green" },
  clay:     { label: "Clay",     swatch: ["#262624", "#f0eee6"], accent: "clay" },
  nord:     { label: "Nord",     swatch: ["#2e3440", "#e5e9f0"], accent: "frost" },
  mocha:    { label: "Mocha",    swatch: ["#1e1e2e", "#eff1f5"], accent: "mauve" },
};

const fontPresets: Record<FontPreset, { label: string; family: string }> = {
  plex:      { label: "Plex",      family: '"IBM Plex Sans", "Segoe UI", sans-serif' },
  system:    { label: "System",    family: '"Segoe UI Variable Text", "Segoe UI", system-ui' },
  serif:     { label: "Serif",     family: '"Tiempos Text", Charter, Cambria, Georgia, serif' },
  mono:      { label: "Mono",      family: '"Cascadia Code", Consolas, monospace' },
  geometric: { label: "Geometric", family: 'Bahnschrift, "Segoe UI", sans-serif' },
};

const textScales: Record<TextScale, number> = { s: 0.92, m: 1, l: 1.1, xl: 1.22 };

function readStoredChoice<T extends string>(key: string, options: Record<T, unknown>, fallback: T): T {
  try {
    const s = window.localStorage.getItem(key);
    return s && s in options ? (s as T) : fallback;
  } catch { return fallback; }
}

const cardDensityLabels: Record<CardDensity, string> = {
  compact: "Compact",
  comfortable: "Comfortable",
  detailed: "Detailed",
};

function readThemePreference(): ThemePreference {
  if (typeof window === "undefined") return "system";
  try {
    const s = window.localStorage.getItem(THEME_STORAGE_KEY);
    return s === "light" || s === "dark" || s === "system" ? s : "system";
  } catch { return "system"; }
}

function readLanguagePreference(): LanguagePreference {
  if (typeof window === "undefined") return "system";
  try {
    const s = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    return s === "en" || s === "ru" || s === "system" ? s : "system";
  } catch { return "system"; }
}

function readActiveTab(): { tabView: "accounts" | "gateway" | "zai"; activeProvider: ProviderTab } {
  try {
    const s = window.localStorage.getItem(ACTIVE_TAB_STORAGE_KEY);
    if (s === "gateway") return { tabView: "gateway", activeProvider: "codex" };
    if (s === "zai") return { tabView: "zai", activeProvider: "codex" };
    if (s === "claude") return { tabView: "accounts", activeProvider: "claude" };
  } catch {}
  return { tabView: "accounts", activeProvider: "codex" };
}

function resolveThemePreference(p: ThemePreference): ThemeMode {
  return p === "system" ? getSystemTheme() : p;
}

function resolveLanguagePreference(p: LanguagePreference): Locale {
  return p === "system" ? getSystemLocale() : p;
}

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
function formatResetAt(resetAt: number, locale: Locale): string {
  const d = new Date(resetAt * 1000);
  const loc = locale === "ru" ? "ru-RU" : "en-GB";
  const far = resetAt * 1000 - Date.now() > 6 * 86_400_000;
  return far
    ? d.toLocaleDateString(loc, { day: "numeric", month: "short" })
    : d.toLocaleString(loc, { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

function getRemainingPercent(account: AccountWithUsage) {
  return getEffectiveRemainingPercent(account);
}

function getLimitTone(remaining: number | null): "success" | "warning" | "danger" | "muted" {
  if (remaining === null) return "muted";
  if (remaining <= 0) return "danger";
  if (remaining <= NEAR_LIMIT_REMAINING_THRESHOLD) return "warning";
  return "success";
}

function formatResetCountdown(resetAt: number | null | undefined, locale: Locale): string {
  const t = translations[locale];
  if (!resetAt) return t.common.unknown;
  const diff = resetAt - Math.floor(Date.now() / 1000);
  if (diff <= 0) return t.common.now;
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ${Math.floor((diff % 3600) / 60)}m`;
  return `${Math.floor(diff / 86400)}d`;
}

// "4ч 40м" / "5д 3ч" - the short form for list rows.
function shortCountdown(resetAt: number | null | undefined, locale: Locale): string {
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

function formatAuthTokenCountdown(expiresAt: string | null | undefined, locale: Locale): {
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
  const countdown = secs < 60 ? `${s}s`
    : h >= 48 ? `${Math.floor(h / 24)}${ru ? "д" : "d"} ${h % 24}${ru ? "ч" : "h"}`
    : h > 0 ? `${h}h ${m}m` : `${m}m`;
  return { label: `${t.account.authTokenRefreshIn} ${countdown}`, tone: remainingMs <= 5 * 60 * 1000 ? "warning" : "muted" };
}

// "How long until the subscription renews" for the detail panel. The value comes
// from the account entitlement (or, as a fallback, the ChatGPT id_token claims),
// so it is available for parked accounts too — no network, no token refresh.
function formatSubscriptionRenewal(expiresAt: string | null | undefined, locale: Locale): string {
  if (!expiresAt) return "—";
  const at = new Date(expiresAt).getTime();
  if (!Number.isFinite(at)) return "—";
  const date = new Date(at).toLocaleDateString(locale === "ru" ? "ru-RU" : "en-GB");
  const days = Math.ceil((at - Date.now()) / 86_400_000);
  if (days < 0) return locale_label(`истекла ${date}`, `expired ${date}`, locale);
  if (days === 0) return locale_label(`сегодня · ${date}`, `today · ${date}`, locale);
  return locale_label(`через ${days} дн · ${date}`, `in ${days}d · ${date}`, locale);
}

function formatLastUsed(lastUsedAt: string | null, locale: Locale): string {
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

function isRateLimitedUsage(account: AccountWithUsage): boolean {
  return Boolean(account.usage?.rate_limited) || Boolean(account.usageWarning);
}

/** Parked Codex account whose saved sign-in aged out: its figures are old and it needs a login. */
function isStaleLogin(account: AccountWithUsage): boolean {
  return account.provider === "codex" && !account.is_active && Boolean(account.usage?.from_cache) && !account.usage?.error;
}

function needsCodexSignIn(account: AccountWithUsage): boolean {
  if (account.provider !== "codex" || account.auth_mode !== "chat_g_p_t") return false;
  const fault = getAccountFault(account);
  return isStaleLogin(account) || fault === "auth_expired" || fault === "auth_revoked" ||
    fault === "unreachable" || fault === "forbidden";
}

function isSubscriptionEnded(account: AccountWithUsage): boolean {
  return account.provider === "codex" && Date.parse(account.subscription_expires_at ?? "") <= Date.now();
}

function getDisplayedPlan(account: AccountWithUsage, signInNeeded: boolean): PlanVisual {
  if (signInNeeded && isSubscriptionEnded(account)) {
    return { label: "Free", shortLabel: "Free", tone: "free", premium: false, insignia: null, colorVar: null };
  }
  return getPlanVisual(account);
}

function getSubscriptionSortGroup(account: AccountWithUsage, signInNeeded: boolean): number {
  const plan = getDisplayedPlan(account, signInNeeded);
  if (plan.premium) return 2;
  return plan.tone === "free" && isSubscriptionEnded(account) ? 0 : 1;
}

function getAccountHealthTone(account: AccountWithUsage): "success" | "warning" | "danger" | "muted" {
  if (account.usage?.error) return isRateLimitedUsage(account) ? "warning" : "danger";
  if (isStaleLogin(account)) return "warning";
  const r = getRemainingPercent(account);
  if (r === null) return "muted";
  if (r <= 0) return "danger";
  if (r <= NEAR_LIMIT_REMAINING_THRESHOLD) return "warning";
  return "success";
}

function getRowStatus(account: AccountWithUsage): StatusFilter {
  if (account.usage?.error && !isRateLimitedUsage(account)) return "error";
  // Not "ready": the old figures say nothing about whether it signs in.
  if (needsCodexSignIn(account)) return "error";
  const r = getRemainingPercent(account);
  if (r !== null && r <= 0) return "limit";
  return "ready";
}

// Name colour follows how much is usable: plenty / running low / nothing left.
function getNameTone(remaining: number | null): "ok" | "warn" | "bad" | "" {
  if (remaining === null) return "";
  if (remaining <= 0) return "bad";
  if (remaining <= 30) return "warn";
  return "ok";
}

function getMeterTone(remaining: number | null): string {
  if (remaining === null) return "accent";
  if (remaining <= 0) return "red";
  if (remaining <= 30) return "amber";
  return "green";
}

function getDotColor(tone: "success" | "warning" | "danger" | "muted"): string {
  if (tone === "success") return "var(--ok)";
  if (tone === "warning") return "var(--warn)";
  if (tone === "danger") return "var(--bad)";
  return "var(--text-3)";
}

function getBarClass(tone: "success" | "warning" | "danger" | "muted"): string {
  if (tone === "warning") return "dcard-bar dcard-bar--warn";
  if (tone === "danger") return "dcard-bar dcard-bar--bad";
  if (tone === "success") return "dcard-bar dcard-bar--ok";
  return "dcard-bar dcard-bar--accent";
}

function getActiveResetItems(account: AccountWithUsage, locale: Locale) {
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
function ResetBadge({ account, locale, size = 12 }: { account: AccountWithUsage; locale: Locale; size?: number }) {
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
function PlanMark({ plan, lapsed, size = 13 }: { plan: PlanVisual; lapsed: boolean; size?: number }) {
  const { insignia, tone, label } = plan;
  if (!insignia) return null;
  // Paid period ended and not renewed: grey crown until the plan itself drops to Free.
  const cls = "acc-mark acc-mark--" + (tone === "pro" ? "pro" : tone === "team" ? "team" : "plus") + (lapsed ? " is-lapsed" : "");
  const shown = lapsed ? `${label} · подписка истекла` : label;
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
function describeFault(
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

// ── Account Row (left panel list item) ────────────────────────────────────────
function AccountListRow({
  account,
  selected,
  isActiveAcc,
  masked,
  onClick,
  onContextMenu,
  look,
  locale,
}: {
  account: AccountWithUsage;
  selected: boolean;
  isActiveAcc: boolean;
  masked: boolean;
  onClick: () => void;
  onContextMenu: (event: React.MouseEvent) => void;
  look: AccountLook | undefined;
  locale: Locale;
}) {
  const tone = getAccountHealthTone(account);
  const remaining = getRemainingPercent(account);
  const signInNeeded = needsCodexSignIn(account);
  const subscriptionEnded = isSubscriptionEnded(account);
  const planVisual = getDisplayedPlan(account, signInNeeded);
  const dead = isAccountDead(account);
  const fault = getAccountFault(account);
  const dotColor = signInNeeded ? "var(--text-3)" : account.is_active ? "var(--accent)" : getDotColor(tone);
  const isPulse = !signInNeeded && (account.is_active || tone === "warning") && !dead;
  const tint = signInNeeded ? undefined : colorHex(look?.color);
  const windows = signInNeeded ? [] : getActiveResetItems(account, locale);

  const maskEmail = (email: string) => {
    if (!masked) return email;
    const [u, d] = email.split("@");
    if (!u || !d) return email;
    return u.slice(0, 2) + "•".repeat(Math.max(3, u.length - 2)) + "@" + d;
  };

  return (
    <button
      type="button"
      className={[
        "acc-row",
        selected ? "is-selected" : "",
        isActiveAcc ? "is-active-acc" : "",
        dead && !signInNeeded ? "is-dead" : "",
        signInNeeded ? "is-signin-needed" : "",
        fault === "deactivated" ? "is-deactivated" : "",
        !planVisual.premium && !dead ? "is-free" : "",
      ].join(" ")}
      data-tier={!signInNeeded && planVisual.premium && planVisual.colorVar ? planVisual.tone : undefined}
      data-tinted={tint ? "" : undefined}
      style={tint ? ({ "--tint": tint } as CSSProperties) : undefined}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      <span className="acc-gutter">
        <span
          className={"st-dot" + (isPulse ? " st-dot--pulse" : "")}
          style={{ width: 7, height: 7, background: dotColor, color: dotColor }}
        />
      </span>
      <span className="acc-main">
        <span className="acc-top">
          {!signInNeeded && <LookIcon icon={look?.icon} color={tint} />}
          <span className={(!signInNeeded && !dead && planVisual.premium ? "acc-name acc-name--" + getNameTone(remaining) : "acc-name")}>{account.name}</span>
          <PlanMark plan={planVisual} lapsed={subscriptionEnded} />
          {fault === "deactivated" && (
            <span className="acc-closed" title={describeFault("deactivated", locale).detail}>
              <Ban size={11} />{locale_label("закрыт", "closed", locale)}
            </span>
          )}
          {!signInNeeded && <ResetBadge account={account} locale={locale} />}
          {signInNeeded && (
            <span className="acc-signin-key" role="img"
              aria-label={locale_label("Нужно обновить вход", "Sign-in required", locale)}
              title={fault ? describeFault(fault, locale).short : locale_label("Нужно обновить вход", "Sign-in required", locale)}>
              <KeyRound size={13} />
            </span>
          )}
          {!signInNeeded && (account.has_totp_secret ? (
            <span className="acc-totp" title={locale_label("Код из приложения-аутентификатора", "Authenticator app code", locale)}>
              <ShieldCheck size={12} />2FA
            </span>
          ) : account.mail_address && (
            <span className="acc-mail" title={locale_label("Почта подключена: код входа заберём сами", "Mailbox linked: the login code is fetched for you", locale)}>
              <Mail size={12} />
            </span>
          ))}
          {isActiveAcc && <span className="acc-active-tag">{locale_label("активен", "active", locale)}</span>}
        </span>
        {account.email && (
          <span className="acc-sub">{maskEmail(account.email)}</span>
        )}
        {/* Shown only in "detailed" density (CSS). */}
        {!signInNeeded && <span className="acc-extra">
          {(() => {
            const next = getVisibleLimitWindows(account).filter((w) => w.resetsAt).sort((a, b) => (a.resetsAt ?? 0) - (b.resetsAt ?? 0))[0];
            const parts = [planVisual.label];
            if (next?.resetsAt) parts.push(locale_label("сброс ", "reset ", locale) + formatResetCountdown(next.resetsAt, locale));
            if (account.last_used_at) parts.push(formatLastUsed(account.last_used_at, locale));
            return parts.join(" · ");
          })()}
        </span>}
      </span>
      {!signInNeeded && <span className="acc-right">
        {fault ? (
          <span className="acc-fault">{describeFault(fault, locale).short}</span>
        ) : isRateLimitedUsage(account) ? (
          <span className="acc-fault" style={{ color: "var(--warn)" }}>
            {locale_label("не обновлено", "not refreshed", locale)}
          </span>
        ) : (
          <>
            {/* Compact density: just the tightest remaining %. */}
            <span className="acc-pct" style={{ color: remaining !== null && remaining <= 0 ? "var(--bad)" : remaining !== null && remaining <= 15 ? "var(--warn)" : "var(--text)" }}>
              {remaining !== null ? `${Math.round(remaining)}%` : "—"}
            </span>
            <span className="acc-pct-r">
              {shortCountdown(windows.filter((w) => w.resetsAt).sort((a, b) => (a.remaining ?? 100) - (b.remaining ?? 100))[0]?.resetsAt, locale)}
            </span>
            {/* Otherwise one thin line per quota window: 5h, weekly, monthly… */}
            <span className="acc-wins">
              {windows.length === 0 ? (
                <span className="acc-win-p" style={{ color: "var(--text-3)" }}>—</span>
              ) : windows.map((w) => {
                // One exhausted window shuts the whole account: the other bars burn red too.
                const blocked = remaining !== null && remaining <= 0;
                const burning = blocked && (w.remaining ?? 0) > 0;
                return (
                <span key={w.key} className={"acc-win" + (burning ? " is-blocked" : "")} title={burning ? locale_label("недоступно: другой лимит исчерпан", "unavailable: another limit is used up", locale) : w.label}>
                  <span className="acc-win-l">{w.short}</span>
                  <span className="acc-win-bars">
                    <span className="meter acc-win-m">
                      <span
                        className={"meter-fill meter-fill--" + (blocked ? "red" : getMeterTone(w.remaining)) + (burning ? " is-burning" : "")}
                        style={{ width: Math.max(2, w.remaining ?? 0) + "%" }}
                      />
                    </span>
                    {w.elapsed !== null && (
                      <span className="reset-line" title={locale_label("до сброса", "until reset", locale)}>
                        <i style={{ width: Math.max(2, w.elapsed) + "%" }} />
                      </span>
                    )}
                  </span>
                  <span className="acc-win-p" style={{ color: blocked ? "var(--bad)" : w.remaining !== null && w.remaining <= 15 ? "var(--warn)" : undefined }}>
                    {w.remaining !== null ? `${Math.round(w.remaining)}%` : "—"}
                  </span>
                  <span className="acc-win-r" title={w.resetsAt ? locale_label("сброс ", "resets ", locale) + formatResetAt(w.resetsAt, locale) : undefined}>
                    {shortCountdown(w.resetsAt, locale)}
                  </span>
                </span>
                );
              })}
            </span>
          </>
        )}
      </span>}
    </button>
  );
}

// ── Right-click menu ──────────────────────────────────────────────────────────
// Everything the detail panel can do, reachable without leaving the list.
function AccountContextMenu({
  account,
  x,
  y,
  masked,
  locale,
  t,
  onClose,
  onSwitch,
  onRefresh,
  onRename,
  onCopyEmail,
  onCopyJson,
  onToggleMask,
  onReauthorize,
  onDelete,
  look,
  onLookChange,
}: {
  account: AccountWithUsage;
  x: number;
  y: number;
  masked: boolean;
  locale: Locale;
  t: AppText;
  onClose: () => void;
  onSwitch: () => void;
  onRefresh: () => void;
  onRename: () => void;
  onCopyEmail: () => void;
  onCopyJson: () => void;
  onToggleMask: () => void;
  /** Sign in again as this same account, keeping its name and history. */
  onReauthorize?: () => void;
  onDelete: () => void;
  look: AccountLook | undefined;
  onLookChange: (next: AccountLook) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  // Flip the menu back inside the window when it is opened near an edge.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    setPos({
      left: Math.max(6, Math.min(x, window.innerWidth - width - 6)),
      top: Math.max(6, Math.min(y, window.innerHeight - height - 6)),
    });
  }, [x, y]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const run = (fn: () => void) => () => { onClose(); fn(); };

  return (
    <>
      <div className="ctx-scrim" onClick={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
      <div className="ctx" ref={ref} style={{ left: pos.left, top: pos.top }} role="menu">
        <div className="ctx-head">{account.name}</div>
        <button type="button" className="ctx-item" role="menuitem" disabled={account.is_active} onClick={run(onSwitch)}>
          <Zap size={14} /> {account.is_active ? t.account.active : t.sidebar.switch}
        </button>
        <button type="button" className="ctx-item" role="menuitem" onClick={run(onRename)}>
          <PencilLine size={14} /> {t.account.rename}
        </button>
        <button type="button" className="ctx-item" role="menuitem" onClick={run(onRefresh)}>
          <RefreshCcw size={14} /> {locale_label("Обновить лимиты", "Refresh limits", locale)}
        </button>
        {onReauthorize && (
          <button type="button" className="ctx-item" role="menuitem" onClick={run(onReauthorize)}>
            <KeyRound size={14} /> {locale_label("Войти заново", "Sign in again", locale)}
          </button>
        )}
        <div className="ctx-sep" />
        <button type="button" className="ctx-item" role="menuitem" disabled={!account.email} onClick={run(onCopyEmail)}>
          <Copy size={14} /> {t.account.copyEmail}
        </button>
        <button type="button" className="ctx-item" role="menuitem" onClick={run(onCopyJson)}>
          <FileJson size={14} /> {locale_label("Передать аккаунт", "Share account", locale)}
        </button>
        <button type="button" className="ctx-item" role="menuitem" disabled={!account.email} onClick={run(onToggleMask)}>
          {masked ? <Eye size={14} /> : <EyeOff size={14} />}
          {masked ? locale_label("Показать почту", "Show email", locale) : locale_label("Скрыть почту", "Hide email", locale)}
        </button>
        <div className="ctx-sep" />

        <LookPicker look={look} ru={locale === "ru"} onChange={onLookChange} />

        <div className="ctx-sep" />
        <button type="button" className="ctx-item ctx-item--danger" role="menuitem" onClick={run(onDelete)}>
          <Trash2 size={14} /> {t.account.delete || locale_label("Удалить", "Delete", locale)}
        </button>
      </div>
    </>
  );
}

// ── Mailbox for login codes ───────────────────────────────────────────────────
type SignInDetails = {
  accountPassword?: string;
  mailboxPassword?: string;
  totpKey?: string;
};

function MailRow({ account, locale, onSave, onFetch }: {
  account: AccountWithUsage;
  locale: string;
  onSave: (id: string, fields: SignInDetails) => Promise<unknown>;
  onFetch: (args: { accountId?: string; address?: string; password?: string; since?: number }) => Promise<MailCode | null>;
}) {
  const [editing, setEditing] = useState(false);
  const [fields, setFields] = useState<SignInDetails>({});
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean } | null>(null);
  const [mailCode, setMailCode] = useState<MailCode | null>(null);
  const ru = locale === "ru";
  const inputs = [
    { key: "accountPassword", saved: account.has_login_password, label: ru ? "Пароль аккаунта OpenAI" : "OpenAI account password" },
    { key: "mailboxPassword", saved: Boolean(account.mail_address), label: ru ? "Пароль почты для кодов" : "Mailbox password for codes" },
    { key: "totpKey", saved: account.has_totp_secret, label: ru ? "Ключ 2FA" : "2FA setup key" },
  ] as const;

  useEffect(() => {
    if (!mailCode) return;
    const validUntil = (mailCode.received_at ?? Date.now() / 1000) * 1000 + 600_000;
    const timer = window.setTimeout(() => setMailCode(null), Math.max(0, validUntil - Date.now()));
    return () => window.clearTimeout(timer);
  }, [mailCode]);

  const save = async () => {
    setBusy(true);
    setStatus(null);
    try {
      await onSave(account.id, fields);
      setFields({});
      setEditing(false);
      setMailCode(null);
      setStatus({ text: ru ? "Данные входа сохранены" : "Sign-in details saved" });
    } catch (error) {
      setStatus({ text: String(error), error: true });
    } finally { setBusy(false); }
  };

  const getCode = async () => {
    setBusy(true);
    setMailCode(null);
    setStatus(null);
    try {
      const code = await onFetch({ accountId: account.id });
      setMailCode(code);
      if (!code) setStatus({ text: ru ? "Свежих писем с кодом нет" : "No fresh code email" });
    } catch (error) {
      setStatus({ text: String(error), error: true });
    } finally { setBusy(false); }
  };

  return (
    <>
      <div className="meta-row">
        <span className="meta-key">{ru ? "Данные для входа" : "Sign-in details"}</span>
        <span className="meta-val mail-val">
          <button type="button" className="btn btn--ghost btn--sm" aria-expanded={editing}
            disabled={busy} onClick={() => { setEditing(!editing); setFields({}); }}>
            <PencilLine size={12} /> {ru ? "Редактировать" : "Edit"}
          </button>
          {account.mail_address && (
            <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => void getCode()}>
              <Mail size={12} /> {ru ? "Получить код" : "Get code"}
            </button>
          )}
        </span>
      </div>
      {editing && (
        <div className="mail-edit">
          <div className="setting-hint">{ru ? "Логин аккаунта" : "Account email"} · {account.email ?? "—"}</div>
          {account.mail_address && account.mail_address !== account.email && (
            <div className="setting-hint">{ru ? "Ящик для кодов" : "Code mailbox"} · {account.mail_address}</div>
          )}
          {inputs.map(({ key, saved, label }) => (
            <div key={key}>
              <label>
                {label}
                <input className="ui-input" type="password" autoComplete="new-password" spellCheck={false}
                  value={fields[key] ?? ""} placeholder={saved && fields[key] === undefined ? "••••••••" : undefined}
                  onChange={(event) => {
                    const value = event.target.value;
                    setFields((previous) => ({ ...previous, [key]: value || undefined }));
                  }} />
              </label>
              {saved && (
                <button type="button" className="btn btn--ghost btn--sm"
                  onClick={() => setFields((previous) => ({ ...previous, [key]: previous[key] === "" ? undefined : "" }))}>
                  {fields[key] === "" ? (ru ? "Отменить удаление" : "Undo removal") : (ru ? "Убрать при сохранении" : "Remove on save")}
                </button>
              )}
            </div>
          ))}
          <button type="button" className="btn btn--primary btn--sm"
            disabled={busy || !Object.values(fields).some((value) => value !== undefined)} onClick={() => void save()}>
            {ru ? (busy ? "Сохраняю…" : "Сохранить") : (busy ? "Saving…" : "Save")}
          </button>
        </div>
      )}
      {mailCode && (
        <div className="meta-row">
          <span className="meta-key">{ru ? "Код из письма" : "Email code"}</span>
          <span className="meta-val mail-val">{mailCode.code}
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => {
              void navigator.clipboard.writeText(mailCode.code)
                .then(() => setStatus({ text: ru ? "Код скопирован" : "Code copied" }))
                .catch(() => setStatus({ text: ru ? "Не удалось скопировать код" : "Could not copy the code", error: true }));
            }}><Copy size={12} /> {ru ? "Скопировать" : "Copy"}</button>
          </span>
        </div>
      )}
      {status && <div role="status" className={"banner banner--" + (status.error ? "bad" : "ok")}><div className="banner-txt">{status.text}</div></div>}
    </>
  );
}

// Two-step setup key of an authenticator app. The key stays in the backend; this row shows the
// current six-digit code with the seconds left, so a sign-in that asks for it can be finished.
function TotpRow({ account, locale }: { account: AccountWithUsage; locale: string }) {
  const ru = locale === "ru";
  const hasKey = Boolean(account.has_totp_secret);
  const [code, setCode] = useState<{ value: string; until: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!hasKey) {
      setCode(null);
      return;
    }
    let cancelled = false;
    let timer: number | undefined;
    const load = () => {
      invokeBackend<{ code: string; remaining: number }>("get_totp_code", { accountId: account.id })
        .then((next) => {
          if (cancelled) return;
          setCode({ value: next.code, until: Date.now() + next.remaining * 1000 });
          timer = window.setTimeout(load, next.remaining * 1000 + 200);
        })
        .catch((error) => {
          if (!cancelled) setMsg(String(error));
        });
    };
    load();
    const ticker = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.clearInterval(ticker);
    };
  }, [account.id, hasKey]);

  const left = code ? Math.max(0, Math.ceil((code.until - now) / 1000)) : 0;
  return (
    <>
      <div className="meta-row">
        <span className="meta-key">{ru ? "Код 2FA" : "2FA code"}</span>
        <span className="meta-val mail-val">
          {hasKey && code ? (
            <>
              <span style={{ fontFamily: "var(--mono)", letterSpacing: "0.12em" }}>
                {code.value.slice(0, 3)} {code.value.slice(3)}
              </span>
              <span className="meta-key">{left} {ru ? "с" : "s"}</span>
              <button
                type="button"
                className="icon-btn icon-btn--xs"
                title={ru ? "Скопировать код" : "Copy code"}
                onClick={() => void navigator.clipboard.writeText(code.value).catch(() => {})}
              >
                <Copy size={12} />
              </button>
            </>
          ) : (
            <span>{hasKey ? "…" : "—"}</span>
          )}
        </span>
      </div>
      {msg && <div role="status" className="banner banner--bad"><div className="banner-txt">{msg}</div></div>}
    </>
  );
}

// ── Account Detail Panel (right panel) ────────────────────────────────────────
function AccountDetailPanel({
  account,
  look,
  masked,
  onToggleMask,
  onCopyEmail,
  onCopyJson,
  emailCopied,
  switching,
  onSwitch,
  onRefresh,
  onDelete,
  onRename,
  onReauthorize,
  onSaveSignIn,
  signInError,
  onAutoLogin,
  onClearDeactivated,
  autoLoginBusy,
  onFetchCode,
  renameRequest,
  onRenameRequestHandled,
  locale,
  t,
}: {
  account: AccountWithUsage;
  look: AccountLook | undefined;
  masked: boolean;
  onToggleMask: () => void;
  onCopyEmail: () => void;
  onCopyJson: () => void;
  emailCopied: boolean;
  switching: boolean;
  onSwitch: () => void;
  onRefresh: () => void | Promise<void>;
  onDelete: () => void;
  onRename: (newName: string) => Promise<void>;
  onReauthorize?: () => void;
  onSaveSignIn: (id: string, fields: SignInDetails) => Promise<unknown>;
  signInError?: string;
  onAutoLogin: () => void;
  onClearDeactivated: () => void;
  autoLoginBusy: boolean;
  onFetchCode: (args: { accountId?: string; address?: string; password?: string; since?: number }) => Promise<MailCode | null>;
  /** Account id whose name the list asked to edit (right-click → Rename). */
  renameRequest?: string | null;
  onRenameRequestHandled: () => void;
  locale: Locale;
  t: AppText;
}) {
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(account.name);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  // Set when Escape is pressed so the resulting blur cancels instead of saving.
  const cancelNameRef = useRef(false);

  // Reset the editor when a different account is selected.
  useEffect(() => {
    setNameDraft(account.name);
    setEditingName(false);
  }, [account.id, account.name]);

  useEffect(() => {
    if (editingName) {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    }
  }, [editingName]);

  // Declared after the reset effect above so a rename asked for from the list
  // survives the "different account selected" reset that runs first.
  useEffect(() => {
    if (renameRequest && renameRequest === account.id) {
      setEditingName(true);
      onRenameRequestHandled();
    }
  }, [renameRequest, account.id, onRenameRequestHandled]);

  // Single commit path: Enter and Escape both blur the input, so save/cancel
  // always flow through here exactly once (no Enter+blur double fire).
  const commitName = () => {
    setEditingName(false);
    if (cancelNameRef.current) {
      cancelNameRef.current = false;
      setNameDraft(account.name);
      return;
    }
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === account.name) {
      setNameDraft(account.name);
      return;
    }
    void onRename(trimmed).catch(() => setNameDraft(account.name));
  };

  const tone = getAccountHealthTone(account);
  const remaining = getRemainingPercent(account);
  const signInNeeded = needsCodexSignIn(account);
  const planVisual = getDisplayedPlan(account, signInNeeded);
  const isCodex = account.provider === "codex";
  const dead = isAccountDead(account);
  const fault = getAccountFault(account);
  const faultText = fault ? describeFault(fault, locale) : null;
  const subscriptionEnded = isSubscriptionEnded(account);
  const resetItems = signInNeeded ? [] : getActiveResetItems(account, locale);
  const tokenExpiry = formatAuthTokenCountdown(account.auth_token_expires_at, locale);
  const needsReauth = account.auth_mode === "chat_g_p_t" && hasRecoverableAuthError(account.usage);
  const canStartSignIn = isCodex && account.auth_mode === "chat_g_p_t" &&
    Boolean(account.email) && Boolean(account.mail_address || account.has_login_password || account.has_totp_secret);
  const updateSignIn = canStartSignIn && isTauriRuntime() ? onAutoLogin : onReauthorize;
  const signInButton = updateSignIn && (
    <button type="button" className="btn btn--primary btn--sm" disabled={autoLoginBusy} onClick={updateSignIn}>
      {autoLoginBusy ? <Loader2 size={13} className="spin" /> : <KeyRound size={13} />} {t.account.refreshLogin}
    </button>
  );

  const maskEmail = (email: string) => {
    if (!masked) return email;
    const [u, d] = email.split("@");
    if (!u || !d) return email;
    return u.slice(0, 2) + "•".repeat(Math.max(3, u.length - 2)) + "@" + d;
  };

  const dotColor = signInNeeded ? "var(--text-3)" : account.is_active ? "var(--accent)" : getDotColor(tone);
  const barClass = signInNeeded ? "dcard-bar" : getBarClass(account.is_active ? "success" : tone);

  const limitLevel = isCodex
    ? (account.usage?.plan_type || account.plan_type || "—")
    : (account.claude_rate_limit_tier || "—");

  const orgValue = isCodex ? "—" : (account.claude_organization_uuid
    ? account.claude_organization_uuid.length > 20
      ? account.claude_organization_uuid.slice(0, 20) + "…"
      : account.claude_organization_uuid
    : "—");

  return (
    <div className="detail">
      <div
        className={"dcard" + (dead && !signInNeeded ? " is-dead" : "") + (fault === "deactivated" ? " is-deactivated" : "") + (signInNeeded ? " is-signin-needed" : "")}
        data-tinted={!signInNeeded && colorHex(look?.color) ? "" : undefined}
        style={colorHex(look?.color) ? ({ "--tint": colorHex(look?.color) } as CSSProperties) : undefined}
      >
        <div className={barClass} />

        <div className="dhead">
          <span
            className={"st-dot" + (account.is_active && !dead && !signInNeeded ? " st-dot--pulse" : "")}
            style={{ width: 9, height: 9, marginTop: 7, background: dotColor, color: dotColor, flexShrink: 0 }}
          />

          <div className="dhead-main">
            <div className="dhead-eyebrow">
              {account.is_active
                ? <><Check size={12} /> {t.account.currentAccount}</>
                : <>{planVisual.label} · {locale_label("аккаунт", "account", locale)}</>
              }
            </div>
            <div className="dhead-name">
              {editingName ? (
                <input
                  ref={nameInputRef}
                  className="dhead-name-edit"
                  value={nameDraft}
                  onChange={(e) => setNameDraft(e.target.value)}
                  onBlur={commitName}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") { e.preventDefault(); nameInputRef.current?.blur(); }
                    else if (e.key === "Escape") { e.preventDefault(); cancelNameRef.current = true; nameInputRef.current?.blur(); }
                  }}
                />
              ) : (
                <span className="dhead-name-row">
                  {!signInNeeded && <LookIcon icon={look?.icon} size={18} color={colorHex(look?.color)} />}
                  <button
                    type="button"
                    className="dhead-name-btn"
                    onClick={() => setEditingName(true)}
                    title={t.account.rename}
                  >
                    <span className={!signInNeeded && !dead && getNameTone(remaining) ? "acc-name--" + getNameTone(remaining) : undefined}>{account.name}</span>
                    <PencilLine size={15} className="edit-pencil" />
                  </button>
                  <PlanMark plan={planVisual} lapsed={subscriptionEnded} size={18} />
                </span>
              )}
            </div>

            {account.email && (
              <div className="dhead-email">
                <UserRound size={13} />
                <span>{maskEmail(account.email)}</span>
                <button type="button" className="icon-btn icon-btn--xs" title={t.account.copyEmail} onClick={onCopyEmail}>
                  {emailCopied ? <Check size={12} /> : <Copy size={12} />}
                </button>
                <button type="button" className="icon-btn icon-btn--xs" title={masked ? locale_label("Показать", "Show", locale) : locale_label("Скрыть", "Hide", locale)} onClick={onToggleMask}>
                  {masked ? <Eye size={12} /> : <EyeOff size={12} />}
                </button>
              </div>
            )}

            <div className="dhead-tags">
              {account.is_active && (
                <span className="tag tag--accent">
                  <span className="tag-dot" style={{ background: "var(--accent)" }} />
                  {locale_label("АКТИВНЫЙ", "ACTIVE", locale)}
                </span>
              )}
              {/* The plan badge wears its own metal, not the app accent — the
                  accent is reserved for "this is the account in use". */}
              <span
                className="tag"
                style={planVisual.colorVar ? {
                  color: `var(${planVisual.colorVar})`,
                  borderColor: `color-mix(in oklab, var(${planVisual.colorVar}) 40%, transparent)`,
                  background: `color-mix(in oklab, var(${planVisual.colorVar}) 12%, transparent)`,
                } : undefined}
              >
                <PlanMark plan={planVisual} lapsed={subscriptionEnded} size={11} />
                {planVisual.label}
              </span>
              {account.has_totp_secret ? (
                <span className="tag tag--2fa" title={locale_label("Код из приложения-аутентификатора", "Authenticator app code", locale)}>
                  <ShieldCheck size={11} />
                  {account.has_login_password || account.mail_address
                    ? locale_label("2FA · АВТОВХОД", "2FA · AUTO SIGN-IN", locale) : "2FA"}
                </span>
              ) : account.mail_address && (
                <span className="tag tag--ok" title={account.mail_address}>
                  <Mail size={11} /> {locale_label("ПОЧТА · АВТОВХОД", "MAIL · AUTO SIGN-IN", locale)}
                </span>
              )}
              <span className="tag tag--neutral">
                {account.provider === "codex" ? <Terminal size={11} /> : <Sparkles size={11} />}
                {account.provider === "codex" ? "Codex" : "Claude"}
              </span>
              {!signInNeeded && account.auth_mode === "chat_g_p_t" && tokenExpiry.tone !== "muted" && (
                <span className={"tag tag--" + (tokenExpiry.tone === "danger" ? "red" : "amber")}>
                  <KeyRound size={11} /> {tokenExpiry.label}
                </span>
              )}
            </div>
          </div>

          <div className="dhead-actions">
            {account.is_active
              ? (
                <button type="button" className="btn btn--ghost btn--md" disabled>
                  <Check size={15} /> {t.account.active}
                </button>
              )
              : (
                <button type="button" className={"btn btn--md " + (signInNeeded ? "btn--ghost" : "btn--primary")} onClick={onSwitch} disabled={switching}>
                  {switching ? <RefreshCcw size={15} className="spin" /> : <Zap size={15} />}
                  {switching ? t.sidebar.switching : t.sidebar.switch}
                </button>
              )
            }
            {!account.is_active && !isCodex && (
              <span style={{ fontSize: 10, color: "var(--text-3)", fontFamily: "var(--mono)", maxWidth: 160, lineHeight: 1.4, textAlign: "right" }}>
                {locale_label("перезапустите Claude Code после смены", "restart Claude Code after switch", locale)}
              </span>
            )}
          </div>
        </div>

        {/* Banners */}
        {faultText && !isRateLimitedUsage(account) && (
          <div className={"banner banner--" + (dead ? "bad" : "warn")} title={account.usage?.error ?? undefined}>
            {fault === "auth_revoked" || fault === "auth_expired" ? <KeyRound size={17} /> : <AlertTriangle size={17} />}
            <div className="banner-txt">
              <strong>{faultText.short}.</strong> {faultText.detail}
            </div>
            {fault === "deactivated" && (
              <button type="button" className="btn btn--ghost btn--sm" onClick={onClearDeactivated}>
                <RotateCcw size={13} /> {locale_label("Аккаунт снова работает", "Account works again", locale)}
              </button>
            )}
            {(signInNeeded || needsReauth) && fault !== "deactivated" && signInButton}
          </div>
        )}
        {/* Parked account whose saved sign-in aged out: no fault, but it needs a fresh login to show live numbers. */}
        {isStaleLogin(account) && !faultText && (
          <div className="banner banner--warn">
            <KeyRound size={17} />
            <div className="banner-txt">
              {locale_label(
                "Сохранённый вход устарел. Обнови вход, чтобы увидеть актуальные лимиты.",
                "The saved sign-in has expired. Refresh your sign-in to see current limits.",
                locale
              )}
            </div>
            {signInButton}
          </div>
        )}
        {signInError && <div role="status" className="banner banner--warn"><div className="banner-txt">{signInError}</div></div>}
        {isRateLimitedUsage(account) && !needsReauth && (
          <div className="banner banner--warn">
            <Clock size={17} />
            <div className="banner-txt">
              {locale_label(
                "Не удалось обновить — слишком много запросов (429). Показаны последние данные, повторим автоматически.",
                "Could not refresh — too many requests (429). Showing last known data, will retry automatically.",
                locale
              )}
            </div>
          </div>
        )}
        {!signInNeeded && !account.usage?.error && !fault && !needsReauth && remaining !== null && remaining <= 0 && (
          <div className="banner banner--warn">
            <AlertTriangle size={17} />
            <div className="banner-txt">{t.account.criticalLimit} — {t.account.waitingUsage}</div>
          </div>
        )}

        {/* Body */}
        <div className="dbody">
          <div className="dbody-col">
            {!signInNeeded && <>
            <div className="sec-label">
              <span className="sec-label-txt">
                <span className="sec-label-mark">//</span>
                {account.usage?.from_cache && account.cached_usage_updated_at
                  ? locale_label("Лимиты на ", "Limits as of ", locale) +
                    new Date(account.cached_usage_updated_at).toLocaleDateString(locale === "ru" ? "ru-RU" : "en-GB")
                  : locale_label("Лимиты использования", "Usage limits", locale)}
              </span>
              <span className="sec-label-rule" />
            </div>
            <div className="limit-block">
              {resetItems.length > 0 ? resetItems.map((item) => (
                <div key={item.key} className="limit-item">
                  <div className="limit-top">
                    <span className="limit-label">{item.label}</span>
                    <span className="limit-pct" style={{ color: item.tone === "danger" || (remaining !== null && remaining <= 0) ? "var(--bad)" : item.tone === "warning" ? "var(--warn)" : "var(--text)" }}>
                      {item.remaining !== null ? `${Math.round(item.remaining)}%` : "—"}
                      <span className="limit-pct-sub">{locale_label("осталось", "left", locale)}</span>
                    </span>
                  </div>
                  <span className="meter" style={{ height: 6 }}>
                    {/* Fill = remaining (drains as used), matching the % label and the list-row meter. */}
                    <span
                      className={"meter-fill meter-fill--" + (item.tone === "danger" || (remaining !== null && remaining <= 0) ? "red" : item.tone === "warning" ? "amber" : "accent") + (remaining !== null && remaining <= 0 && (item.remaining ?? 0) > 0 ? " is-burning" : "")}
                      style={{ width: (item.remaining !== null ? Math.min(100, Math.max(2, item.remaining)) : 2) + "%" }}
                    />
                  </span>
                  {remaining !== null && remaining <= 0 && (item.remaining ?? 0) > 0 && (
                    <div className="limit-blocked">{locale_label("Недоступно: другой лимит исчерпан", "Unavailable: another limit is used up", locale)}</div>
                  )}
                  {item.elapsed !== null && (
                    <span className="reset-line reset-line--lg" title={locale_label("время до сброса", "time until reset", locale)}>
                      <i style={{ width: Math.max(2, item.elapsed) + "%" }} />
                    </span>
                  )}
                  {item.resetsAt && (
                    <div className="limit-eta">
                      <Clock size={12} /> {locale_label("сброс через", "resets in", locale)} {formatResetCountdown(item.resetsAt, locale)}
                      <span className="limit-eta-at">· {formatResetAt(item.resetsAt, locale)}</span>
                    </div>
                  )}
                </div>
              )) : (
                <div style={{ color: "var(--text-3)", fontFamily: "var(--mono)", fontSize: 12 }}>
                  {t.account.waitingUsage}
                </div>
              )}
            </div>
            </>}
            <div className="meta">
              <div className="meta-row">
                <span className="meta-key">{locale_label("Подписка", "Subscription", locale)}</span>
                <span className="meta-val" style={planVisual.colorVar ? { color: `var(${planVisual.colorVar})` } : undefined}>
                  {isCodex
                    ? planVisual.label
                    : (account.claude_subscription_type || account.plan_type || "—")}
                </span>
              </div>
              {isCodex && (
                <div className="meta-row">
                  <span className="meta-key">
                    {subscriptionEnded
                      ? locale_label("Закончилась", "Ended", locale)
                      : locale_label("Продление", "Renews", locale)}
                  </span>
                  <span className="meta-val" style={subscriptionEnded ? { color: "var(--text-3)" } : undefined}>
                    {formatSubscriptionRenewal(account.subscription_expires_at, locale)}
                  </span>
                </div>
              )}
              {isCodex && (
                <MailRow key={account.id} account={account} locale={locale} onSave={onSaveSignIn} onFetch={onFetchCode} />
              )}
              {isCodex && (
                <TotpRow key={`totp-${account.id}`} account={account} locale={locale} />
              )}
              {isCodex && !signInNeeded && (account.usage?.reset_credits ?? 0) > 0 && (
                <div className="meta-row">
                  <span className="meta-key">{locale_label("Сбросы лимита", "Limit resets", locale)}</span>
                  <span className="meta-val" style={{ display: "inline-flex", alignItems: "center", gap: 5, ...((account.usage?.reset_credits_applicable ?? 0) > 0 ? { color: "var(--ok)" } : {}) }}>
                    <RotateCcw size={12} />
                    {locale_label(`доступно ${account.usage?.reset_credits}`, `${account.usage?.reset_credits} available`, locale)}
                    {" · "}
                    {(account.usage?.reset_credits_applicable ?? 0) > 0
                      ? locale_label("можно применить сейчас", "usable now", locale)
                      : locale_label("сейчас не нужен", "not needed now", locale)}
                  </span>
                </div>
              )}
              {isCodex && !signInNeeded && account.usage?.credits_balance && (
                <div className="meta-row">
                  <span className="meta-key">{locale_label("Кредиты", "Credits", locale)}</span>
                  <span className="meta-val">
                    {account.usage.unlimited_credits ? "∞" : account.usage.credits_balance}
                  </span>
                </div>
              )}
            </div>
          </div>

          <div className="dbody-col">
            <div className="sec-label">
              <span className="sec-label-txt"><span className="sec-label-mark">//</span>{locale_label("Параметры", "Details", locale)}</span>
              <span className="sec-label-rule" />
            </div>
            <div className="meta">
              <div className="meta-row">
                <span className="meta-key">{locale_label("Токен", "Token", locale)}</span>
                <span className="meta-val" style={{ color: !isCodex ? undefined : tokenExpiry.tone === "danger" ? "var(--bad)" : tokenExpiry.tone === "warning" ? "var(--warn)" : undefined }}>
                  {isCodex ? tokenExpiry.label : locale_label("OAuth / автообновление", "OAuth / auto-refresh", locale)}
                </span>
              </div>
              {!signInNeeded && <div className="meta-row">
                <span className="meta-key">{locale_label("Уровень лимита", "Limit tier", locale)}</span>
                <span className="meta-val">{limitLevel}</span>
              </div>}
              {/* Codex exposes no organisation, and echoing the plan here just
                  repeated the row above it. */}
              {!isCodex && (
                <div className="meta-row">
                  <span className="meta-key">{locale_label("Организация", "Organisation", locale)}</span>
                  <span className="meta-val">{orgValue}</span>
                </div>
              )}
              <div className="meta-row">
                <span className="meta-key">{locale_label("Был активен", "Last used", locale)}</span>
                <span className="meta-val">{formatLastUsed(account.last_used_at, locale)}</span>
              </div>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="dfoot">
          {/* Parked Codex accounts refresh too: a usage GET uses the stored access
              token and never rotates anything. Only parked Claude stays frozen. */}
          {!signInNeeded && (account.is_active || isCodex ? (
            <button
              type="button"
              className={"btn btn--ghost btn--md" + (isRefreshing ? " is-busy" : "")}
              disabled={isRefreshing}
              onClick={async () => {
                if (isRefreshing) return;
                setIsRefreshing(true);
                try { await onRefresh(); }
                finally { setIsRefreshing(false); }
              }}
            >
              {isRefreshing
                ? <Loader2 size={14} className="spin" />
                : <RefreshCcw size={14} />}
              {isRefreshing
                ? locale_label("Обновление…", "Refreshing…", locale)
                : locale_label("Обновить", "Refresh", locale)}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn--ghost btn--md"
              disabled
              title={locale_label(
                "Данные из кэша — припаркованный Claude-аккаунт заморожен. Переключитесь, чтобы обновить.",
                "Cached data — a parked Claude account stays frozen. Switch to update.",
                locale
              )}
            >
              <Database size={14} /> {locale_label("Из кэша", "Cached", locale)}
            </button>
          ))}
          <span className="dfoot-spacer" />
          <button
            type="button"
            className="btn btn--ghost btn--md"
            onClick={onCopyJson}
            title={locale_label(
              "Скопировать аккаунт целиком — друг вставит его через «+ аккаунт» → «Вставить JSON»",
              "Copy the whole account — a friend pastes it via “+ account” → “Paste JSON”",
              locale
            )}
          >
            <Share2 size={14} /> {locale_label("Передать аккаунт", "Share account", locale)}
          </button>
          <button type="button" className="icon-btn icon-btn--md" title={t.account.delete || "Удалить"} onClick={onDelete}>
            <Trash2 size={16} />
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Settings Panel ─────────────────────────────────────────────────────────────
function SettingsPanel({
  themePreference,
  languagePreference,
  t,
  accentPreset,
  palette,
  fontPreset,
  textScale,
  cardDensity,
  trayModeEnabled,
  isExportingFull,
  isImportingFull,
  hasAccounts,
  onThemeChange,
  onLanguageChange,
  onAccentChange,
  onPaletteChange,
  onFontChange,
  onTextScaleChange,
  onCardDensityChange,
  onTrayModeChange,
  onClose,
  onOpenImportSlim,
  onExportSlim,
  onImportFull,
  onExportFull,
  onCopyLog,
  onBackupsRestored,
  onToast,
}: {
  themePreference: ThemePreference;
  languagePreference: LanguagePreference;
  t: AppText;
  accentPreset: AccentPreset;
  palette: Palette;
  fontPreset: FontPreset;
  textScale: TextScale;
  cardDensity: CardDensity;
  trayModeEnabled: boolean;
  isExportingFull: boolean;
  isImportingFull: boolean;
  hasAccounts: boolean;
  onThemeChange: (theme: ThemePreference) => void;
  onLanguageChange: (lang: LanguagePreference) => void;
  onAccentChange: (preset: AccentPreset) => void;
  onPaletteChange: (p: Palette) => void;
  onFontChange: (f: FontPreset) => void;
  onTextScaleChange: (s: TextScale) => void;
  onCardDensityChange: (d: CardDensity) => void;
  onTrayModeChange: (e: boolean) => void;
  onClose: () => void;
  onOpenImportSlim: () => void;
  onExportSlim: () => void;
  onImportFull: (passphrase: string) => void;
  onExportFull: (passphrase: string) => void;
  onCopyLog: () => void;
  onBackupsRestored: () => void;
  onToast: (message: string, isError?: boolean, ms?: number) => void;
}) {
  const ru = t === translations.ru;
  const [backupPassword, setBackupPassword] = useState("");
  return (
    <>
      <div className="scrim is-below-bar" onClick={onClose} />
      <div className="panel is-below-bar" role="dialog" aria-label={t.settings.title}>
        <div className="panel-head">
          <div>
            <div className="panel-title">{t.settings.title}</div>
            <div className="panel-sub">{t.settings.subtitle}</div>
          </div>
          <button type="button" className="icon-btn icon-btn--md" onClick={onClose} title={t.common.close}>
            <X size={17} />
          </button>
        </div>
        <div className="panel-body">

          {/* Language */}
          <div className="setting">
            <div className="setting-label">{t.settings.language}</div>
            <div className="setting-hint">{t.settings.languageHint}</div>
            <div className="segmented">
              {([["system", t.common.auto], ["ru", t.settings.russian], ["en", t.settings.english]] as [LanguagePreference, string][]).map(([v, l]) => (
                <button key={v} type="button" className={"seg-opt" + (languagePreference === v ? " is-active" : "")} onClick={() => onLanguageChange(v)}>{l}</button>
              ))}
            </div>
          </div>

          {/* Theme */}
          <div className="setting">
            <div className="setting-label">{t.settings.theme}</div>
            <div className="setting-hint">{t.settings.themeHint}</div>
            <div className="segmented">
              {([["system", t.common.auto, Monitor], ["light", t.common.light, Sun], ["dark", t.common.dark, Moon]] as [ThemePreference, string, ElementType][]).map(([v, l, Icon]) => (
                <button key={v} type="button" className={"seg-opt" + (themePreference === v ? " is-active" : "")} onClick={() => onThemeChange(v)}>
                  <Icon size={14} />{l}
                </button>
              ))}
            </div>
          </div>

          {/* Palette */}
          <div className="setting">
            <div className="setting-label">{ru ? "Палитра" : "Palette"}</div>
            <div className="setting-hint">{ru ? "Цвета фона и текста. Светлая/тёмная — по настройке темы выше." : "Background and text colours. Light/dark follows the theme above."}</div>
            <div className="swatches">
              {(Object.entries(palettes) as [Palette, typeof palettes[Palette]][]).map(([id, meta]) => (
                <button key={id} type="button" className={"swatch-btn" + (palette === id ? " is-active" : "")} onClick={() => onPaletteChange(id)}>
                  <span className="swatch-dot" style={{ background: `linear-gradient(135deg, ${meta.swatch[0]} 50%, ${meta.swatch[1]} 50%)`, boxShadow: `0 0 0 2px ${accentPresets[meta.accent].accent}` }} />
                  {meta.label}
                </button>
              ))}
            </div>
          </div>

          {/* Font */}
          <div className="setting">
            <div className="setting-label">{ru ? "Шрифт" : "Font"}</div>
            <div className="setting-hint">{ru ? "Только системные шрифты — работает офлайн." : "System fonts only — works offline."}</div>
            <div className="swatches">
              {(Object.entries(fontPresets) as [FontPreset, typeof fontPresets[FontPreset]][]).map(([id, meta]) => (
                <button key={id} type="button" className={"swatch-btn" + (fontPreset === id ? " is-active" : "")} style={{ fontFamily: meta.family }} onClick={() => onFontChange(id)}>
                  Aa {meta.label}
                </button>
              ))}
            </div>
          </div>

          {/* Text size */}
          <div className="setting">
            <div className="setting-label">{ru ? "Размер текста" : "Text size"}</div>
            <div className="segmented">
              {(Object.keys(textScales) as TextScale[]).map((k) => (
                <button key={k} type="button" className={"seg-opt" + (textScale === k ? " is-active" : "")} onClick={() => onTextScaleChange(k)}>
                  {k.toUpperCase()}
                </button>
              ))}
            </div>
          </div>

          {/* Accent */}
          <div className="setting">
            <div className="setting-label">{t.settings.accent}</div>
            <div className="setting-hint">{t.settings.accentHint}</div>
            <div className="swatches">
              {(Object.entries(accentPresets) as [AccentPreset, typeof accentPresets[AccentPreset]][]).map(([preset, meta]) => (
                <button key={preset} type="button" className={"swatch-btn" + (accentPreset === preset ? " is-active" : "")} onClick={() => onAccentChange(preset)}>
                  <span className="swatch-dot" style={{ background: meta.accent }} />
                  {meta.label}
                </button>
              ))}
            </div>
          </div>

          {/* Density */}
          <div className="setting">
            <div className="setting-label">{t.settings.density}</div>
            <div className="setting-hint">{t.settings.densityHint}</div>
            <div className="segmented">
              {(Object.keys(cardDensityLabels) as CardDensity[]).map((d) => (
                <button key={d} type="button" className={"seg-opt" + (cardDensity === d ? " is-active" : "")} onClick={() => onCardDensityChange(d)}>
                  {t.density[d]}
                </button>
              ))}
            </div>
          </div>

          {/* Tray mode */}
          <div className="setting">
            <div className="setting-label">{t.settings.trayMode}</div>
            <div className="setting-hint">{t.settings.trayModeHint}</div>
            <button type="button" className={"seg-opt" + (trayModeEnabled ? " is-active" : "")} style={{ width: "100%", justifyContent: "flex-start" }} onClick={() => onTrayModeChange(!trayModeEnabled)}>
              <Monitor size={14} /> {t.settings.minimizeToTray}
            </button>
          </div>

          {/* Account management */}
          <div className="setting">
            <div className="setting-label">{t.settings.accountManagement}</div>
            <div className="setting-hint">{t.settings.accountHint}</div>
            <div className="settings-actions-grid">
              <button type="button" className="btn btn--ghost btn--md" onClick={onExportSlim} disabled={!hasAccounts}>
                <Download size={14} /> {t.settings.exportSlim}
              </button>
              <button type="button" className="btn btn--ghost btn--md" onClick={onOpenImportSlim}>
                <Upload size={14} /> {t.settings.importSlim}
              </button>
            </div>
          </div>

          <div className="setting">
            <div className="setting-label">{ru ? "Резервные копии" : "Backups"}</div>
            <div className="setting-hint">
              {ru ? "Файл для переноса на другой ПК включает аккаунты, сохранённые пароли и ключи 2FA."
                : "The file for moving to another PC includes accounts, saved passwords, and 2FA keys."}
            </div>
            {isTauriRuntime() && (
              <label className="setting-hint">
                {ru ? "Пароль файла (от 8 символов при сохранении)" : "File password (at least 8 characters to save)"}
                <input className="ui-input" type="password" autoComplete="off"
                  value={backupPassword} onChange={(event) => setBackupPassword(event.target.value)} />
              </label>
            )}
            <div className="settings-actions-grid">
              <button type="button" className="btn btn--ghost btn--md"
                onClick={() => onExportFull(backupPassword)}
                disabled={isExportingFull || isImportingFull || !hasAccounts || (isTauriRuntime() && [...backupPassword.trim()].length < 8)}>
                <Database size={14} /> {isExportingFull ? t.settings.exportingBackup : t.settings.exportBackup}
              </button>
              <button type="button" className="btn btn--ghost btn--md" onClick={() => onImportFull(backupPassword)} disabled={isImportingFull || isExportingFull}>
                <FolderInput size={14} /> {isImportingFull ? t.settings.importingBackup : t.settings.importBackup}
              </button>
            </div>
            <div className="setting-label backup-heading">{ru ? "Локальные снимки" : "Local snapshots"}</div>
            <BackupsList ru={ru} onRestored={onBackupsRestored} onToast={onToast} />
          </div>

          {/* Diagnostics */}
          <div className="setting">
            <div className="setting-label">{ru ? "Журнал ошибок" : "Error log"}</div>
            <div className="setting-hint">{ru ? "Все ошибки и шаги автовхода пишутся в ~/.codex-switcher/app.log. Скопируй и пришли, если что-то сломалось." : "Errors and auto sign-in steps are written to ~/.codex-switcher/app.log. Copy it when something breaks."}</div>
            <button type="button" className="btn btn--ghost btn--md btn--full" onClick={onCopyLog}>
              <Copy size={14} /> {ru ? "Скопировать журнал" : "Copy the log"}
            </button>
          </div>

          <div style={{ fontFamily: "var(--mono)", fontSize: 11, color: "var(--text-3)", lineHeight: 1.5 }}>
            {t.settings.note}
            <div style={{ marginTop: 8 }}>Codex Switcher v{__APP_VERSION__}</div>
          </div>
        </div>
      </div>
    </>
  );
}

// ── Config Modal (export/import slim) ─────────────────────────────────────────
function ConfigModal({
  mode,
  payload,
  error,
  loading,
  copied,
  t,
  onClose,
  onPayloadChange,
  onSubmit,
  onCopy,
}: {
  mode: ConfigModalMode;
  payload: string;
  error: string | null;
  loading: boolean;
  copied: boolean;
  t: AppText;
  onClose: () => void;
  onPayloadChange: (v: string) => void;
  onSubmit: () => void;
  onCopy: () => void;
}) {
  const isExport = mode === "slim_export";
  return (
    <div className="config-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="config-panel fade-up" onMouseDown={(e) => e.stopPropagation()}>
        <div className="config-header">
          <div>
            <h2>{isExport ? t.config.exportTitle : t.config.importTitle}</h2>
            <p>{isExport ? t.config.exportHint : t.config.importHint}</p>
          </div>
          <button type="button" className="icon-btn icon-btn--md" onClick={onClose} title={t.common.close}><X size={16} /></button>
        </div>
        <div className="config-body">
          {!isExport && (
            <div className="inline-alert is-warning">
              <AlertTriangle size={15} /> {t.config.importWarning}
            </div>
          )}
          <textarea
            value={payload}
            onChange={(e) => onPayloadChange(e.target.value)}
            readOnly={isExport}
            placeholder={isExport ? (loading ? t.config.generating : t.config.exportPayload) : t.config.pastePayload}
            className="config-textarea"
          />
          {error && (
            <div className="inline-alert is-danger">
              <AlertTriangle size={15} /> {error}
            </div>
          )}
          <div className="modal-footer">
            <button type="button" className="btn btn--ghost btn--md" onClick={onClose}>{t.common.close}</button>
            {isExport
              ? <button type="button" className="btn btn--primary btn--md" onClick={onCopy} disabled={!payload || loading}><Copy size={14} />{copied ? t.common.copied : t.config.copyPayload}</button>
              : <button type="button" className="btn btn--primary btn--md" onClick={onSubmit} disabled={loading}>{loading ? t.config.importing : t.config.importMissing}</button>
            }
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Share account ─────────────────────────────────────────────────────────
// Both copies share one refresh token; whoever refreshes first signs the other
// out. "Give away" removes it here (and the CLI's session file) so only the
// friend's copy stays alive, then opens a fresh sign-in for yourself.
function ShareAccountModal({
  account,
  json,
  error,
  copied,
  removing,
  locale,
  onCopy,
  copying,
  onGiveAway,
  onClose,
}: {
  account: AccountWithUsage;
  json: string;
  error: string | null;
  copied: boolean;
  removing: boolean;
  locale: Locale;
  onCopy: (includeBindings: boolean) => void;
  copying: boolean;
  onGiveAway: () => void;
  onClose: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const ru = locale === "ru";
  const isClaude = account.provider === "claude";
  const hasBindings = isTauriRuntime() && Boolean(account.mail_address || account.has_login_password || account.has_totp_secret);
  const file = isClaude ? "~/.claude/.credentials.json" : "~/.codex/auth.json";
  const cli = isClaude ? "Claude Code" : "Codex";
  return (
    <div className="config-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="config-panel fade-up" onMouseDown={(e) => e.stopPropagation()}>
        <div className="config-header">
          <div>
            <h2>{ru ? `Поделиться «${account.name}»` : `Share “${account.name}”`}</h2>
            <p>
              {ru
                ? "Друг вставит это через «+ аккаунт» → «Вставить JSON». Внутри живые токены — как пароль."
                : "Your friend pastes this via “+ account” → “Paste JSON”. It holds live tokens — treat it like a password."}
            </p>
          </div>
          <button type="button" className="icon-btn icon-btn--md" onClick={onClose} title={ru ? "Закрыть" : "Close"}><X size={16} /></button>
        </div>
        <div className="config-body">
          <div className="settings-actions-grid">
            <button type="button" className="btn btn--primary btn--md" onClick={() => onCopy(false)} disabled={copying}>
              <Copy size={14} /> {ru ? "Копировать только вход" : "Copy sign-in only"}
            </button>
            {hasBindings && (
              <button type="button" className="btn btn--ghost btn--md" onClick={() => onCopy(true)} disabled={copying}>
                <Copy size={14} /> {ru ? "Копировать с привязками" : "Copy with saved credentials"}
              </button>
            )}
          </div>
          {hasBindings && (
            <p className="setting-hint">
              {ru ? "Второй вариант также передаёт сохранённые пароли почты и аккаунта и ключ 2FA."
                : "The second option also shares the saved mailbox and account passwords and 2FA key."}
            </p>
          )}
          <div role="status" className="setting-hint">
            {copying ? (ru ? "Подготовка…" : "Preparing…") : copied ? (ru ? "Скопировано" : "Copied") : ""}
          </div>
          {error && json && (
            <textarea className="config-textarea" readOnly value={json} spellCheck={false}
              aria-label={ru ? "Данные для копирования вручную" : "Data for manual copying"} />
          )}

          <div className="share-giveaway">
            <div className="share-giveaway-title">
              <AlertTriangle size={15} /> {ru ? "Отдать аккаунт насовсем" : "Give the account away"}
            </div>
            <p>
              {ru
                ? `Вход один на двоих: как только ${cli} у одного из вас обновит токен, у второго вход слетит. Чтобы этого не было, удали копию у себя — из списка и ${file}${isClaude ? "" : ", Codex будет закрыт"}. Затем войди в аккаунт заново: у тебя будет своя, отдельная сессия, а у друга всё продолжит работать.`
                : `The sign-in is shared: as soon as ${cli} on either side refreshes the token, the other one is signed out. To avoid that, remove your copy — from the list and ${file}${isClaude ? "" : " (Codex will be closed)"}. Then sign in again: you get your own separate session and your friend's keeps working.`}
              {isClaude && (ru ? " Закрой Claude Code перед этим." : " Close Claude Code first.")}
            </p>
            {confirming ? (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" className="btn btn--danger btn--md" onClick={onGiveAway} disabled={removing}>
                  {removing ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
                  {ru ? "Да, удалить у себя и войти заново" : "Yes, remove mine and sign in again"}
                </button>
                <button type="button" className="btn btn--ghost btn--md" onClick={() => setConfirming(false)} disabled={removing}>
                  {ru ? "Отмена" : "Cancel"}
                </button>
              </div>
            ) : (
              <button type="button" className="btn btn--ghost btn--md share-giveaway-btn" onClick={() => setConfirming(true)} disabled={!copied}>
                <Trash2 size={14} /> {ru ? "Удалить у себя и войти заново…" : "Remove mine and sign in again…"}
              </button>
            )}
          </div>

          {error && (
            <div className="inline-alert is-danger">
              <AlertTriangle size={15} /> {error}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ── App ────────────────────────────────────────────────────────────────────────
function App() {
  const {
    accounts,
    loading,
    error,
    networkOffline,
    loadAccounts,
    refreshUsage,
    refreshSingleUsage,
    switchAccount,
    deleteAccount,
    renameAccount,
    importFromFile,
    importClaudeFromFile,
    exportAccountsSlimText,
    importAccountsSlimText,
    exportAccountJson,
    setAccountMail,
    autoRelogin,
    checkMailLogin,
    fetchLoginCode,
    importAccountJson,
    removeAccountAndSession,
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
  } = useAccounts();

  const [addProvider, setAddProvider] = useState<ProviderTab | null>(null);
  const [codexDraft, setCodexDraft] = useState<AddAccountDraftStatus | null>(null);
  const [claudeDraft, setClaudeDraft] = useState<AddAccountDraftStatus | null>(null);
  const [activeProvider, setActiveProvider] = useState<ProviderTab>(() => readActiveTab().activeProvider);
  const currentDraft = activeProvider === "codex" ? codexDraft : claudeDraft;
  // Claude CLI long-lived token tab (separate from the provider account list).
  const [tabView, setTabView] = useState<"accounts" | "gateway" | "zai">(() => readActiveTab().tabView);
  // Full Claude CLI token list, loaded at startup so the tab badge + stats are
  // correct immediately (not only after the tab is first opened). The panel keeps
  // this in sync as tokens are added / activated / deleted.
  const [claudeTokens, setClaudeTokens] = useState<ClaudeTokenAccountInfo[]>([]);
  const [reauthAccount, setReauthAccount] = useState<AccountWithUsage | null>(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isConfigModalOpen, setIsConfigModalOpen] = useState(false);
  const [configModalMode, setConfigModalMode] = useState<ConfigModalMode>("slim_export");
  const [configPayload, setConfigPayload] = useState("");
  const [configModalError, setConfigModalError] = useState<string | null>(null);
  const [configCopied, setConfigCopied] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [isExportingSlim, setIsExportingSlim] = useState(false);
  const [isImportingSlim, setIsImportingSlim] = useState(false);
  const [isExportingFull, setIsExportingFull] = useState(false);
  const [isImportingFull, setIsImportingFull] = useState(false);
  const [warmupToast, setWarmupToast] = useState<{ message: string; isError: boolean } | null>(null);
  const [claudeUnknownToast, setClaudeUnknownToast] = useState(false);
  const [codexUnknownToast, setCodexUnknownToast] = useState(false);
  const codexFileStatusRef = useRef<string | null>(null);
  const [copiedEmailAccountId, setCopiedEmailAccountId] = useState<string | null>(null);
  const [maskedAccounts, setMaskedAccounts] = useState<Set<string>>(new Set());
  const [themePreference, setThemePreference] = useState<ThemePreference>(readThemePreference);
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => resolveThemePreference(readThemePreference()));
  const [languagePreference, setLanguagePreference] = useState<LanguagePreference>(readLanguagePreference);
  const [resolvedLanguage, setResolvedLanguage] = useState<Locale>(() => resolveLanguagePreference(readLanguagePreference()));
  const [accentPreset, setAccentPreset] = useState<AccentPreset>(() => {
    try {
      const s = window.localStorage.getItem(ACCENT_STORAGE_KEY);
      return s && s in accentPresets ? (s as AccentPreset) : "green";
    } catch { return "green"; }
  });
  const [cardDensity, setCardDensity] = useState<CardDensity>(() => {
    try {
      const s = window.localStorage.getItem(CARD_DENSITY_STORAGE_KEY);
      return s && s in cardDensityLabels ? (s as CardDensity) : "comfortable";
    } catch { return "comfortable"; }
  });
  const [palette, setPalette] = useState<Palette>(() => readStoredChoice(PALETTE_STORAGE_KEY, palettes, "graphite"));
  const [fontPreset, setFontPreset] = useState<FontPreset>(() => readStoredChoice(FONT_STORAGE_KEY, fontPresets, "plex"));
  const [textScale, setTextScale] = useState<TextScale>(() => readStoredChoice(TEXT_SCALE_STORAGE_KEY, textScales, "m"));
  const [trayModeEnabled, setTrayModeEnabled] = useState(() => {
    try { return window.localStorage.getItem(TRAY_MODE_STORAGE_KEY) === "true"; } catch { return false; }
  });
  const [accountSearchQuery, setAccountSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [hideAllEmails, setHideAllEmails] = useState(false);
  const [isWindowMaximized, setIsWindowMaximized] = useState(false);
  const [selectedId, setSelectedId] = useState<Record<ProviderTab, string | null>>({ codex: null, claude: null });
  const [zcodeAccounts, setZcodeAccounts] = useState<ZcodeAccountInfo[]>([]);
  const [contextMenu, setContextMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [renameRequestId, setRenameRequestId] = useState<string | null>(null);
  const [share, setShare] = useState<{ account: AccountWithUsage; json: string; error: string | null; copied: boolean; copying: boolean; removing: boolean } | null>(null);
  const [accountLooks, setAccountLooks] = useState<Record<string, AccountLook>>(() => loadAccountLooks());

  const deferredSearchQuery = useDeferredValue(accountSearchQuery);
  const accountsDataRef = useRef<AccountWithUsage[]>([]);
  const accentTheme = accentPresets[accentPreset];
  const t = translations[resolvedLanguage];

  const updateAccountLook = useCallback((accountId: string, next: AccountLook) => {
    setAccountLooks((prev) => {
      const merged = { ...prev };
      if (next.color || next.icon) merged[accountId] = next;
      else delete merged[accountId];
      saveAccountLooks(merged);
      return merged;
    });
  }, []);

  const copyAccountEmail = useCallback((account: AccountWithUsage) => {
    if (!account.email) return;
    void navigator.clipboard.writeText(account.email).then(() => {
      setCopiedEmailAccountId(account.id);
      setTimeout(() => setCopiedEmailAccountId(null), 1600);
    }).catch(() => {});
  }, []);

  const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

  const copyShareJson = async (includeBindings: boolean) => {
    if (!share || share.copying) return;
    const { account } = share;
    const pending = { ...share, copying: true, copied: false, json: "", error: null };
    setShare(pending);
    let json = "";
    try {
      json = await exportAccountJson(account.id, includeBindings);
      await navigator.clipboard.writeText(json);
      setShare((current) => current === pending ? { ...pending, copying: false, copied: true } : current);
    } catch (err) {
      setShare((current) => current === pending ? {
        ...pending, json, copying: false,
        error: json ? (resolvedLanguage === "ru" ? "Буфер обмена недоступен. Скопируй данные из поля." : "Clipboard unavailable. Copy the data from the field.") : errText(err),
      } : current);
    }
  };

  const copyAccountJson = (account: AccountWithUsage) => {
    setShare({ account, json: "", error: null, copied: false, copying: false, removing: false });
  };

  const giveAccountAway = useCallback(async () => {
    if (!share) return;
    const { account } = share;
    setShare({ ...share, removing: true, error: null });
    try {
      await removeAccountAndSession(account.id);
      setShare(null);
      setTabView("accounts");
      setActiveProvider(account.provider);
      setAddProvider(account.provider);
    } catch (err) {
      setShare((s) => (s ? { ...s, removing: false, error: errText(err) } : s));
    }
  }, [share, removeAccountAndSession]);

  const [refreshingAll, setRefreshingAll] = useState(false);
  const handleRefreshAll = async () => {
    setRefreshingAll(true);
    try {
      const s = await refreshUsage(accounts.filter((a) => a.provider === activeProvider));
      const ru = resolvedLanguage === "ru";
      if (s.total === 0) showWarmupToast(ru ? "Нечего обновлять: аккаунты этой вкладки обновляются при переключении или стоят в паузе после 429" : "Nothing to refresh: these accounts update on switch or are cooling down after a 429");
      else if (s.ok === s.total) showWarmupToast(t.toast.refreshed);
      else showWarmupToast(ru
        ? `Обновлено ${s.ok} из ${s.total}` + (s.cached ? `, устарел вход: ${s.cached}` : "") + (s.rateLimited ? `, 429: ${s.rateLimited}` : "") + (s.failed ? `, ошибка: ${s.failed}` : "")
        : `Refreshed ${s.ok} of ${s.total}` + (s.cached ? `, sign-in aged out: ${s.cached}` : "") + (s.rateLimited ? `, 429: ${s.rateLimited}` : "") + (s.failed ? `, failed: ${s.failed}` : ""), s.ok === 0, 5000);
    } catch { showWarmupToast(t.toast.refreshFailed, true); }
    finally { setRefreshingAll(false); }
  };

  // Every account of the current tab as one JSON a friend can paste back in.
  const copyAllJson = async () => {
    const ru = resolvedLanguage === "ru";
    try {
      const list = accounts.filter((a) => a.provider === activeProvider);
      const items = await Promise.all(list.map(async (a) => JSON.parse(await exportAccountJson(a.id))));
      await navigator.clipboard.writeText(JSON.stringify({ codex_switcher_accounts: items }, null, 2));
      showWarmupToast(ru
        ? `Скопировано аккаунтов: ${items.length}. Внутри живые токены - храни как пароль.`
        : `Copied ${items.length} accounts. Live tokens inside - treat it like a password.`);
    } catch (err) { showWarmupToast(formatWarmupError(err), true); }
  };

  const handleImportAccountJson = useCallback(async (contents: string, name: string) => {
    try {
      const bundle = JSON.parse(contents.trim());
      if (Array.isArray(bundle?.codex_switcher_accounts)) {
        for (const item of bundle.codex_switcher_accounts) await importAccountJson(JSON.stringify(item), "");
        setTabView("accounts");
        showWarmupToast(resolvedLanguage === "ru" ? `Добавлено аккаунтов: ${bundle.codex_switcher_accounts.length}` : `Added ${bundle.codex_switcher_accounts.length} accounts`);
        return;
      }
    } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
    const added = await importAccountJson(contents, name);
    // The JSON decides the provider, which may not be the tab the modal opened on.
    setTabView("accounts");
    setActiveProvider(added.provider);
    setSelectedId((prev) => ({ ...prev, [added.provider]: added.id }));
    showWarmupToast(resolvedLanguage === "ru" ? `Добавлен «${added.name}»` : `Added “${added.name}”`);
  }, [importAccountJson, resolvedLanguage]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleResizeDrag = useCallback((direction: ResizeDirection) => {
    if (!isTauriRuntime() || !currentWindow) return;
    void currentWindow.startResizeDragging(direction);
  }, []);

  const handleTitlebarDoubleClick = useCallback(() => {
    if (!isTauriRuntime() || !currentWindow) return;
    void currentWindow.toggleMaximize();
  }, []);

  const [, setClockTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setClockTick((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);

  // Window in the background (blurred / minimised): pause CSS animations to save CPU/GPU.
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => {
      if (document.hidden || !document.hasFocus()) root.setAttribute("data-idle", "1");
      else root.removeAttribute("data-idle");
    };
    sync();
    window.addEventListener("blur", sync);
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("blur", sync);
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);

  // The search box shows a "/" hint; make the key actually focus it.
  const searchInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      if (!searchInputRef.current) return;
      e.preventDefault();
      searchInputRef.current.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    loadMaskedAccountIds().then((ids) => { if (ids.length > 0) setMaskedAccounts(new Set(ids)); });
  }, [loadMaskedAccountIds]);

  // Prime the Claude CLI token list once on startup so the tab badge and stats
  // reflect reality before the user ever opens the tab.
  useEffect(() => {
    invokeBackend<ClaudeTokenAccountInfo[]>("list_claude_token_accounts")
      .then(setClaudeTokens)
      .catch(() => {});
    invokeBackend<ZcodeAccountInfo[]>("list_zcode_accounts")
      .then(setZcodeAccounts)
      .catch(() => {});
  }, []);

  useEffect(() => {
    const sync = () => setThemeMode(resolveThemePreference(themePreference));
    sync();
    try { window.localStorage.setItem(THEME_STORAGE_KEY, themePreference); } catch {}
    if (themePreference !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [themePreference]);

  useEffect(() => {
    document.body.dataset.theme = themeMode;
    document.body.dataset.palette = palette;
  }, [themeMode, palette]);

  useEffect(() => {
    const sync = () => setResolvedLanguage(resolveLanguagePreference(languagePreference));
    sync();
    try { window.localStorage.setItem(LANGUAGE_STORAGE_KEY, languagePreference); } catch {}
    if (languagePreference !== "system") return;
    window.addEventListener("languagechange", sync);
    return () => window.removeEventListener("languagechange", sync);
  }, [languagePreference]);

  useEffect(() => { document.documentElement.lang = resolvedLanguage; }, [resolvedLanguage]);

  useEffect(() => {
    try { window.localStorage.setItem(ACTIVE_TAB_STORAGE_KEY, tabView === "gateway" ? "gateway" : tabView === "zai" ? "zai" : activeProvider); } catch {}
  }, [tabView, activeProvider]);
  useEffect(() => { try { window.localStorage.setItem(ACCENT_STORAGE_KEY, accentPreset); } catch {} }, [accentPreset]);
  useEffect(() => { try { window.localStorage.setItem(CARD_DENSITY_STORAGE_KEY, cardDensity); } catch {} }, [cardDensity]);
  useEffect(() => { try { window.localStorage.setItem(PALETTE_STORAGE_KEY, palette); } catch {} }, [palette]);
  useEffect(() => { try { window.localStorage.setItem(FONT_STORAGE_KEY, fontPreset); } catch {} }, [fontPreset]);
  useEffect(() => { try { window.localStorage.setItem(TEXT_SCALE_STORAGE_KEY, textScale); } catch {} }, [textScale]);
  useEffect(() => {
    try { window.localStorage.setItem(TRAY_MODE_STORAGE_KEY, String(trayModeEnabled)); } catch {}
    if (isTauriRuntime()) void invokeBackend("set_tray_mode_enabled", { enabled: trayModeEnabled });
  }, [trayModeEnabled]);

  useEffect(() => { if (isTauriRuntime()) void invokeBackend("refresh_tray_menu"); }, [accounts]);
  useEffect(() => { accountsDataRef.current = accounts; }, [accounts]);

  // Watch .credentials.json for credentials that don't match any stored account.
  // Checked on startup, on window focus and once a minute — an external re-login
  // (e.g. after a server-side logout) can happen at any time, not just at launch.
  const claudeFileStatusRef = useRef<"file_not_found" | "matched" | "unknown">("matched");
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    const check = async () => {
      const status = await checkClaudeFileStatus();
      if (cancelled) return;
      // Only notify on the transition into "unknown" so a dismissed toast stays dismissed.
      if (status === "unknown" && claudeFileStatusRef.current !== "unknown") {
        setClaudeUnknownToast(true);
      }
      claudeFileStatusRef.current = status;
    };
    void check();
    const id = window.setInterval(() => { void check(); }, 60_000);
    const onFocus = () => { void check(); };
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
  }, [checkClaudeFileStatus]);

  // Same watch for Codex: a login done inside Codex itself should be offered
  // for adding, not silently ignored.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    const check = async () => {
      const status = await checkCodexFileStatus();
      if (cancelled) return;
      // Only notify on the transition into "unknown" so a dismissed toast stays dismissed.
      if (status === "unknown" && codexFileStatusRef.current !== "unknown") {
        setCodexUnknownToast(true);
      }
      codexFileStatusRef.current = status;
    };
    void check();
    const id = window.setInterval(() => { void check(); }, 60_000);
    const onFocus = () => { void check(); };
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
  }, [checkCodexFileStatus]);

  useEffect(() => {
    if (!isTauriRuntime() || isMacOs || !currentWindow) return;
    let unlisten: (() => void) | undefined;
    let saveTimer: number | undefined;
    const syncMax = async () => { try { setIsWindowMaximized(await currentWindow.isMaximized()); } catch {} };
    // Enforce the minimum window size at runtime so a resize never clips the
    // window controls (the topbar needs ~880px to fit the close button).
    const MIN_W = 880, MIN_H = 540;
    const enforceMin = async () => { try { await currentWindow.setMinSize(new LogicalSize(MIN_W, MIN_H)); } catch {} };
    const restoreSize = async () => {
      try {
        const saved = window.localStorage.getItem(WINDOW_SIZE_STORAGE_KEY);
        if (!saved) return;
        const p = JSON.parse(saved) as { width?: number; height?: number };
        const w = Math.min(2200, Math.max(MIN_W, Math.round(p.width ?? 0)));
        const h = Math.min(1400, Math.max(MIN_H, Math.round(p.height ?? 0)));
        if (w && h) await currentWindow.setSize(new LogicalSize(w, h));
      } catch {}
    };
    void enforceMin();
    void syncMax();
    void restoreSize();
    currentWindow.onResized(() => {
      void syncMax();
      // Borderless windows on Windows can be dragged below the configured min via
      // startResizeDragging, which clips the window controls. Snap back to the min.
      if (window.innerWidth < MIN_W || window.innerHeight < MIN_H) {
        void currentWindow.setSize(new LogicalSize(Math.max(MIN_W, window.innerWidth), Math.max(MIN_H, window.innerHeight))).catch(() => {});
      }
      if (saveTimer) window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        try {
          window.localStorage.setItem(WINDOW_SIZE_STORAGE_KEY, JSON.stringify({
            width: Math.max(MIN_W, window.innerWidth), height: Math.max(MIN_H, window.innerHeight),
          }));
        } catch {}
      }, 180);
    }).then((fn) => { unlisten = fn; }).catch(() => {});
    return () => { if (saveTimer) window.clearTimeout(saveTimer); unlisten?.(); };
  }, []);

  const toggleMask = (accountId: string) => {
    setMaskedAccounts((prev) => {
      const next = new Set(prev);
      if (next.has(accountId)) next.delete(accountId); else next.add(accountId);
      void saveMaskedAccountIds(Array.from(next));
      return next;
    });
  };

  const handleSwitch = async (accountId: string, provider: "codex" | "claude") => {
    try {
      setSwitchingId(accountId);
      await switchAccount(accountId);
      // Fresh figures for the new active account instead of the stale "switch to it" banner.
      if (provider === "codex") void refreshSingleUsage(accountId).catch(() => {});
      if (provider === "claude") {
        showWarmupToast(
          locale_label(
            "Учётные данные записаны. Перезапустите Claude Code чтобы применить.",
            "Credentials written. Restart Claude Code to apply.",
            resolvedLanguage
          )
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showWarmupToast(
        locale_label("Ошибка переключения: ", "Switch failed: ", resolvedLanguage) + msg,
        true
      );
    } finally { setSwitchingId(null); }
  };

  // Names the app picks itself are deliberately dull and numbered — the person
  // renames them to something meaningful, and a placeholder must never collide.
  const nextAutoAccountName = useCallback(() => {
    const taken = new Set(accounts.map((a) => a.name.trim().toLowerCase()));
    for (let n = 1; ; n++) {
      const candidate = `Account ${n}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
  }, [accounts]);

  const handleDelete = async (accountId: string) => {
    try { await deleteAccount(accountId); } catch (err) { console.error("Failed to delete:", err); }
  };

  const showWarmupToast = useCallback((message: string, isError = false, ms = 2500) => {
    if (isError) logUi("error", message);
    setWarmupToast({ message, isError });
    setTimeout(() => setWarmupToast(null), ms);
  }, []);

  // One wording for every refresh path. A replayed snapshot is not "refreshed":
  // the server refused the saved sign-in and these are old numbers.
  const reportRefresh = (usage: UsageInfo | undefined, account?: AccountWithUsage) => {
    const ru = resolvedLanguage === "ru";
    if (usage?.rate_limited) showWarmupToast(t.toast.refreshRateLimited, true);
    else if (usage?.error) showWarmupToast(t.toast.refreshFailed, true);
    // A linked mailbox can fix an aged-out sign-in right away instead of only telling about it.
    // Respect the pause set after a failed attempt (phone/2FA pages need a person).
    else if (usage?.from_cache && (account?.mail_address || account?.has_login_password) && !autoLoginId && (autoLoginTriedRef.current[account.id] ?? 0) < Date.now()) void runAutoLogin(account);
    // Parked Claude accounts are never contacted on purpose: their replay is normal.
    else if (usage?.from_cache && account?.provider === "claude") showWarmupToast(ru
      ? "Неактивный аккаунт Claude не опрашивается — цифры обновятся после переключения на него"
      : "Inactive Claude accounts are not polled — figures update after you switch to it");
    else if (usage?.from_cache) showWarmupToast(ru
      ? "Сохранённый вход устарел — показаны прошлые цифры. Переключись на аккаунт или войди заново."
      : "The saved sign-in has aged out — showing old numbers. Switch to the account or sign in again.", true);
    else showWarmupToast(t.toast.refreshed);
  };

  const formatWarmupError = useCallback((err: unknown) => {
    if (!err) return t.toast.unknownError;
    if (err instanceof Error) return err.message;
    if (typeof err === "string") return err;
    try { return JSON.stringify(err); } catch { return t.toast.unknownError; }
  }, [t.toast.unknownError]);

  useEffect(() => {
    const onError = (e: ErrorEvent) => logUi("error", `uncaught: ${e.message} @ ${e.filename}:${e.lineno}`);
    const onRejection = (e: PromiseRejectionEvent) => logUi("error", `unhandled rejection: ${String((e.reason as Error)?.message ?? e.reason)}`);
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => { window.removeEventListener("error", onError); window.removeEventListener("unhandledrejection", onRejection); };
  }, []);

  // ── Automatic re-login ─────────────────────────────────────────────────────
  // An account that dropped out and has a mailbox linked signs itself back in.
  // Anything the automation cannot do falls back to the manual "sign in again".
  const [autoLoginId, setAutoLoginId] = useState<string | null>(null);
  const [signInErrors, setSignInErrors] = useState<Record<string, string | undefined>>({});
  const saveSignIn = async (accountId: string, fields: SignInDetails) => {
    await invokeBackend("save_sign_in_details", { accountId, ...fields });
    await loadAccounts(true);
    setSignInErrors((errors) => ({ ...errors, [accountId]: undefined }));
  };
  const autoLoginTriedRef = useRef<Record<string, number>>({});
  // State updates land a render late; the ref closes the gap between two starts.
  const autoLoginBusyRef = useRef(false);
  const manualOAuthBusyRef = useRef(false);
  const startManualOAuth = async (name: string) => {
    if (manualOAuthBusyRef.current || autoLoginBusyRef.current) {
      throw new Error(locale_label("Уже идёт другой вход. Дождись его завершения и повтори.", "Another sign-in is in progress. Wait for it to finish, then try again.", resolvedLanguage));
    }
    manualOAuthBusyRef.current = true;
    try { return await startOAuthLogin(name); }
    catch (error) {
      manualOAuthBusyRef.current = false;
      throw error;
    }
  };
  const finishManualOAuth = () => { manualOAuthBusyRef.current = false; };
  const runAutoLogin = useCallback(async (a: AccountWithUsage) => {
    const ru = resolvedLanguage === "ru";
    if (manualOAuthBusyRef.current) {
      showWarmupToast(ru ? "Сейчас идёт вход из формы аккаунта." : "A sign-in from the account form is in progress.");
      return;
    }
    if (autoLoginBusyRef.current) return;
    autoLoginBusyRef.current = true;
    setAutoLoginId(a.id);
    setSignInErrors((errors) => ({ ...errors, [a.id]: undefined }));
    showWarmupToast(ru ? `Автовход «${a.name}»…` : `Auto sign-in “${a.name}”…`);
    try {
      await autoRelogin(a.id);
      delete autoLoginTriedRef.current[a.id];
      showWarmupToast(ru ? `«${a.name}» снова в строю` : `“${a.name}” is back`);
    } catch (err) {
      const raw = formatWarmupError(err);
      // Another sign-in (manual or automatic) holds the login: not this account's failure.
      if (raw.startsWith("BUSY:")) { delete autoLoginTriedRef.current[a.id]; return; }
      const phone = raw.startsWith("PHONE:") || raw.startsWith("DEACTIVATED:");
      // Do not hammer an account that needs a human: 12 h after a phone request, 2 h otherwise.
      autoLoginTriedRef.current[a.id] = Date.now() + (phone ? 11.5 : 1.5) * 3_600_000;
      const message = raw.replace(/^(PHONE|DEACTIVATED):\s*/, "");
      setSignInErrors((errors) => ({ ...errors, [a.id]: message }));
      showWarmupToast(message, true, 9000);
    } finally { autoLoginBusyRef.current = false; setAutoLoginId(null); }
  }, [autoRelogin, formatWarmupError, resolvedLanguage, showWarmupToast]);

  useEffect(() => {
    if (autoLoginId || manualOAuthBusyRef.current || !isTauriRuntime()) return;
    const now = Date.now();
    const next = accounts.find((a) =>
      a.provider === "codex" && a.auth_mode === "chat_g_p_t" && (a.mail_address || a.has_login_password) &&
      // from_cache = parked and its saved sign-in aged out; it never heals on its own.
      // Not for the active one: Codex refreshes it itself after a switch.
      (getAccountFault(a) === "auth_revoked" || getAccountFault(a) === "unreachable" || (!getAccountFault(a) && a.usage?.from_cache && !a.is_active)) &&
      now - (autoLoginTriedRef.current[a.id] ?? 0) > 30 * 60 * 1000
    );
    if (next) {
      autoLoginTriedRef.current[next.id] = now;
      void runAutoLogin(next);
    }
  }, [accounts, autoLoginId, runAutoLogin]);

  const handleExportSlimText = async () => {
    setConfigModalMode("slim_export"); setConfigModalError(null); setConfigPayload(""); setConfigCopied(false); setIsConfigModalOpen(true);
    try {
      setIsExportingSlim(true);
      const payload = await exportAccountsSlimText();
      setConfigPayload(payload);
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      setConfigModalError(m);
      showWarmupToast(t.toast.slimExportFailed, true);
    } finally { setIsExportingSlim(false); }
  };

  const openImportSlimTextModal = () => {
    setConfigModalMode("slim_import"); setConfigModalError(null); setConfigPayload(""); setConfigCopied(false); setIsConfigModalOpen(true);
  };

  const handleImportSlimText = async () => {
    if (!configPayload.trim()) { setConfigModalError(t.toast.pasteSlimFirst); return; }
    try {
      setIsImportingSlim(true); setConfigModalError(null);
      const summary = await importAccountsSlimText(configPayload);
      setMaskedAccounts(new Set()); setIsConfigModalOpen(false);
      showWarmupToast(`${t.toast.imported} ${summary.imported_count}, ${t.toast.skipped} ${summary.skipped_count}`);
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      setConfigModalError(m);
      showWarmupToast(t.toast.slimImportFailed, true);
    } finally { setIsImportingSlim(false); }
  };

  const handleExportFullFile = async (passphrase: string) => {
    try {
      setIsExportingFull(true);
      const exported = await exportFullBackupFile(passphrase);
      if (!exported) return;
      showWarmupToast(t.toast.fullExportOk);
    } catch (err) { showWarmupToast(errText(err), true, 6000); }
    finally { setIsExportingFull(false); }
  };

  const handleImportFullFile = async (passphrase: string) => {
    try {
      setIsImportingFull(true);
      const summary = await importFullBackupFile(passphrase);
      if (!summary) return;
      await loadAccounts();
      const ids = await loadMaskedAccountIds();
      setMaskedAccounts(new Set(ids));
      showWarmupToast(resolvedLanguage === "ru" ? "Резервная копия восстановлена" : "Backup restored");
    } catch (err) { showWarmupToast(errText(err), true, 6000); }
    finally { setIsImportingFull(false); }
  };

  // ── Derived state ──────────────────────────────────────────────────────────
  const filteredAccounts = useMemo(() => {
    const q = deferredSearchQuery.trim().toLowerCase();
    const prov = accounts.filter((a) => a.provider === activeProvider);
    if (!q) return prov;
    return prov.filter((a) =>
      a.name.toLowerCase().includes(q) ||
      (a.email?.toLowerCase() ?? "").includes(q) ||
      (a.plan_type?.toLowerCase() ?? "").includes(q) ||
      (a.claude_organization_uuid?.toLowerCase() ?? "").includes(q)
    );
  }, [accounts, activeProvider, deferredSearchQuery]);

  const filteredByStatus = useMemo(() => {
    if (statusFilter === "all") return filteredAccounts;
    return filteredAccounts.filter((a) => {
      const s = getRowStatus(a);
      if (statusFilter === "ready") return s === "ready" || (a.is_active && !needsCodexSignIn(a));
      if (statusFilter === "limit") return s === "limit";
      if (statusFilter === "error") return s === "error";
      return true;
    });
  }, [filteredAccounts, statusFilter]);

  const sortedListAccounts = useMemo(() => {
    const statusOrder: Record<string, number> = { ready: 0, limit: 1, error: 2 };
    return [...filteredByStatus].sort((a, b) => {
      const aNeedsSignIn = needsCodexSignIn(a), bNeedsSignIn = needsCodexSignIn(b);
      const aDead = isAccountDead(a) || aNeedsSignIn, bDead = isAccountDead(b) || bNeedsSignIn;
      if (a.provider === "codex" && b.provider === "codex") {
        const aPinned = a.is_active && !aDead, bPinned = b.is_active && !bDead;
        if (aPinned !== bPinned) return aPinned ? -1 : 1;
        const subscriptionOrder = getSubscriptionSortGroup(b, bNeedsSignIn) - getSubscriptionSortGroup(a, aNeedsSignIn);
        if (subscriptionOrder !== 0) return subscriptionOrder;
      }
      // Within a subscription group, accounts requiring attention follow usable accounts.
      if (aDead !== bDead) return aDead ? 1 : -1;
      if (a.is_active !== b.is_active) return a.is_active ? -1 : 1;
      const aS = getRowStatus(a), bS = getRowStatus(b);
      const od = (statusOrder[aS] ?? 3) - (statusOrder[bS] ?? 3);
      if (od !== 0) return od;
      // Within ready accounts, prefer Pro > Team > Plus, then remaining quota.
      const tier = (x: AccountWithUsage) => {
        const v = getPlanVisual(x);
        if (!v.premium) return 0;
        return v.tone === "pro" ? 3 : v.tone === "team" ? 2 : 1;
      };
      if (aS === "ready") {
        const dt = tier(b) - tier(a);
        if (dt !== 0) return dt;
      }
      if (aDead && bDead) return 0;
      const aR = getRemainingPercent(a) ?? -1, bR = getRemainingPercent(b) ?? -1;
      if (aS === "limit") {
        // Exhausted: whichever comes back soonest goes first.
        const reset = (x: AccountWithUsage) => getVisibleLimitWindows(x).reduce((m, w) => (w.resetsAt && (m === 0 || w.resetsAt < m) ? w.resetsAt : m), 0) || Infinity;
        const dr = reset(a) - reset(b);
        if (dr !== 0 && !Number.isNaN(dr)) return dr;
      }
      return bR - aR;
    });
  }, [filteredByStatus]);

  const activeAccount = useMemo(
    () => accounts.find((a) => a.provider === activeProvider && a.is_active) ?? null,
    [accounts, activeProvider]
  );

  const effectiveSelectedAccount = useMemo(() => {
    const id = selectedId[activeProvider];
    if (id) {
      const found = accounts.find((a) => a.id === id);
      if (found) return found;
    }
    const usable = accounts.filter((a) => a.provider === activeProvider && !isAccountDead(a) && !needsCodexSignIn(a));
    return activeAccount ?? usable[0] ?? accounts.find((a) => a.provider === activeProvider) ?? null;
  }, [selectedId, activeProvider, accounts, activeAccount]);

  const providerCounts = useMemo(() => ({
    codex: accounts.filter((a) => a.provider === "codex").length,
    claude: accounts.filter((a) => a.provider === "claude").length,
  }), [accounts]);

  const summary = useMemo(() => {
    const prov = accounts.filter((a) => a.provider === activeProvider);
    return {
      total: prov.length,
      // Transient rate limits (429) are not real failures — don't paint them red.
      errorCount: prov.filter((a) => getRowStatus(a) === "error").length,
      nearLimitCount: prov.filter((a) => {
        const r = getRemainingPercent(a);
        return !needsCodexSignIn(a) && r !== null && r <= NEAR_LIMIT_REMAINING_THRESHOLD;
      }).length,
      availableCount: prov.filter((a) => {
        if (a.provider === "claude") return true;
        if (getRowStatus(a) === "error") return false;
        const r = getRemainingPercent(a);
        return r === null || r > 0;
      }).length,
    };
  }, [accounts, activeProvider]);


  const isBackendUnavailable = !isTauriRuntime() && typeof error === "string" && /404|Failed to fetch|NetworkError|ERR_/i.test(error);

  const shellStyle = useMemo(() => ({
    "--accent": accentTheme.accent,
    "--accent-soft": accentTheme.soft,
    "--accent-strong": accentTheme.strong,
    "--accent-border": accentTheme.border,
    "--accent-glow": accentTheme.glow,
    "--accent-contrast": accentTheme.contrast,
    "--fz": textScales[textScale],
  }) as CSSProperties, [accentTheme, textScale]);

  const STATUS_FILTERS: { id: StatusFilter; label: string; dot?: string }[] = [
    { id: "all", label: locale_label("Все", "All", resolvedLanguage) },
    { id: "ready", label: locale_label("Готов", "Ready", resolvedLanguage), dot: "var(--ok)" },
    { id: "limit", label: locale_label("Лимит", "Limit", resolvedLanguage), dot: "var(--warn)" },
    { id: "error", label: locale_label("Сбой", "Error", resolvedLanguage), dot: "var(--bad)" },
  ];

  return (
    <div className={"app" + (isWindowMaximized ? " is-maximized" : "")} data-theme={themeMode} data-palette={palette} data-font={fontPreset} data-density={cardDensity} style={shellStyle}>
      {/* Interactive gravity-warp grid background */}
      <GravityGrid theme={themeMode} accent={accentTheme.accent} />

      {/* Tauri resize handles */}
      {([
        ["North", "resize-handle is-n"], ["South", "resize-handle is-s"],
        ["West", "resize-handle is-w"], ["East", "resize-handle is-e"],
        ["NorthWest", "resize-handle is-nw"], ["NorthEast", "resize-handle is-ne"],
        ["SouthWest", "resize-handle is-sw"], ["SouthEast", "resize-handle is-se"],
      ] as [ResizeDirection, string][]).map(([dir, cls]) => (
        <div key={dir} className={cls} onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); handleResizeDrag(dir); }} aria-hidden />
      ))}

      {/* ── Topbar ─────────────────────────────────────────────────────────── */}
      <div className="topbar" onDoubleClick={handleTitlebarDoubleClick}>
        {/* Brand */}
        <div className="brand">
          <span className="brand-glyph"><Terminal size={14} /></span>
          <span className="brand-name"><b>codex</b><span>·</span><b>switcher</b></span>
          <span className="brand-ver" title={locale_label("Версия программы", "App version", resolvedLanguage)}>v{__APP_VERSION__}</span>
        </div>

        {/* Provider tabs */}
        <div className="tabs">
          <button type="button" className={"tab" + (tabView === "accounts" && activeProvider === "codex" ? " is-active" : "")} onClick={() => { setTabView("accounts"); setActiveProvider("codex"); }}>
            <Bot size={13} /> Codex <span className="t-count">{providerCounts.codex}</span>
          </button>
          <button type="button" className={"tab" + (tabView === "accounts" && activeProvider === "claude" ? " is-active" : "")} onClick={() => { setTabView("accounts"); setActiveProvider("claude"); }}>
            <Sparkles size={13} /> Claude <span className="t-count">{providerCounts.claude}</span>
          </button>
          <button type="button" className={"tab" + (tabView === "gateway" ? " is-active" : "")} onClick={() => setTabView("gateway")} title="Claude CLI tokens">
            <KeyRound size={13} /> CLI <span className="t-count">{claudeTokens.length}</span>
          </button>
          <button type="button" className={"tab" + (tabView === "zai" ? " is-active" : "")} onClick={() => setTabView("zai")} title="Z.ai Coding Plan / ZCode">
            <Boxes size={13} /> Z.ai / ZCode <span className="t-count">{zcodeAccounts.length}</span>
          </button>
        </div>

        <div className="topbar-spacer" />

        {/* Global stats — token health on the Claude CLI tab, account health otherwise */}
        {tabView === "zai" ? (
          <div className="gstats">
            <div className="gstat">
              <span className="gstat-n">{zcodeAccounts.length}</span>
              <span className="gstat-l">{locale_label("ВСЕГО", "TOTAL", resolvedLanguage)}</span>
            </div>
            <div className="gstat gstat--ok">
              <span className="gstat-n">{zcodeAccounts.filter((a) => a.is_active).length}</span>
              <span className="gstat-l">{locale_label("АКТИВЕН", "ACTIVE", resolvedLanguage)}</span>
            </div>
          </div>
        ) : (
          <div className="gstats">
            <div className="gstat">
              <span className="gstat-n">{summary.total}</span>
              <span className="gstat-l">{locale_label("ВСЕГО", "TOTAL", resolvedLanguage)}</span>
            </div>
            <div className="gstat gstat--ok">
              <span className="gstat-n">{summary.availableCount}</span>
              <span className="gstat-l">{locale_label("ДОСТУПНО", "AVAIL", resolvedLanguage)}</span>
            </div>
            <div className="gstat gstat--warn">
              <span className="gstat-n">{summary.nearLimitCount}</span>
              <span className="gstat-l">{locale_label("У ЛИМИТА", "LIMIT", resolvedLanguage)}</span>
            </div>
            <div className="gstat gstat--bad">
              <span className="gstat-n">{summary.errorCount}</span>
              <span className="gstat-l">{locale_label("ОШИБКИ", "ERRORS", resolvedLanguage)}</span>
            </div>
          </div>
        )}

        {/* Tools */}
        <div className="topbar-tools">
          <button
            type="button"
            className={"icon-btn icon-btn--md tool-collapsible" + (hideAllEmails ? " is-active" : "")}
            title={hideAllEmails ? locale_label("Показать почты", "Show emails", resolvedLanguage) : locale_label("Скрыть почты", "Hide emails", resolvedLanguage)}
            onClick={() => setHideAllEmails(v => !v)}
          >
            {hideAllEmails ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
          <button type="button" className="icon-btn icon-btn--md tool-collapsible-2" title={locale_label("Тема", "Theme", resolvedLanguage)}
            onClick={() => setThemePreference(themeMode === "dark" ? "light" : "dark")}>
            {themeMode === "dark" ? <Moon size={16} /> : <Sun size={16} />}
          </button>
          <button type="button" className="icon-btn icon-btn--md" title={t.settings.title} onClick={() => setIsSettingsOpen(true)}>
            <Settings2 size={16} />
          </button>

          {/* Window controls (non-Mac Tauri only) */}
          {!isMacOs && currentWindow && (
            <div className="win-controls">
              <button type="button" className="wc-btn" title={locale_label("Свернуть", "Minimize", resolvedLanguage)}
                onClick={() => { if (trayModeEnabled) void currentWindow.hide(); else void currentWindow.minimize(); }}>
                <ChevronDown size={14} />
              </button>
              <button type="button" className="wc-btn" title={isWindowMaximized ? locale_label("Восстановить", "Restore", resolvedLanguage) : locale_label("Развернуть", "Maximize", resolvedLanguage)}
                onClick={() => void currentWindow.toggleMaximize()}>
                <Monitor size={14} />
              </button>
              <button type="button" className="wc-btn is-danger" title={t.common.close} onClick={() => void currentWindow.close()}>
                <X size={14} />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* ── Workbench ──────────────────────────────────────────────────────── */}
      {tabView === "gateway" ? (
        <div className="token-wrap">
          <ClaudeTokenPanel language={resolvedLanguage === "ru" ? "ru" : "en"} onTokensChange={setClaudeTokens} />
        </div>
      ) : tabView === "zai" ? (
        <ZcodePanel
          language={resolvedLanguage === "ru" ? "ru" : "en"}
          onAccountsChange={setZcodeAccounts}
          looks={accountLooks}
          onLookChange={updateAccountLook}
        />
      ) : (
      <div className="workbench">
        {/* Left column: account list */}
        <div className="col-list">
          <div className="list-head">
            <div className="search">
              <Search size={14} />
              <input
                ref={searchInputRef}
                placeholder={locale_label("поиск по имени или почте…", "search by name or email…", resolvedLanguage)}
                value={accountSearchQuery}
                onChange={(e) => startTransition(() => setAccountSearchQuery(e.target.value))}
              />
              {accountSearchQuery
                ? <button type="button" className="icon-btn icon-btn--xs" onClick={() => setAccountSearchQuery("")}><X size={12} /></button>
                : <kbd>/</kbd>
              }
            </div>
            <div className="filters">
              {STATUS_FILTERS.map((f) => (
                <button key={f.id} type="button" className={"chip" + (statusFilter === f.id ? " is-active" : "")} onClick={() => setStatusFilter(f.id)}>
                  {f.dot && <span className="chip-dot" style={{ background: f.dot }} />}
                  {f.label}
                </button>
              ))}
              <span style={{ flex: 1 }} />
              <button type="button" className="icon-btn icon-btn--sm" disabled={refreshingAll}
                title={locale_label("Обновить все", "Refresh all", resolvedLanguage)} onClick={() => void handleRefreshAll()}>
                <RefreshCcw size={14} className={refreshingAll ? "spin" : undefined} />
              </button>
              <button type="button" className="icon-btn icon-btn--sm"
                title={locale_label("Скопировать JSON всех аккаунтов", "Copy JSON of all accounts", resolvedLanguage)} onClick={() => void copyAllJson()}>
                <Share2 size={14} />
              </button>
              {!currentDraft && (
                <button type="button" className="chip chip--add" onClick={() => setAddProvider(activeProvider)} title={t.sidebar.addAccount}>
                  + {locale_label("аккаунт", "account", resolvedLanguage)}
                </button>
              )}
            </div>
            {currentDraft && (
              <button type="button" className="account-draft" onClick={() => setAddProvider(activeProvider)}>
                <FilePenLine size={16} />
                <span className="account-draft-text">
                  <strong>{locale_label("Черновик аккаунта", "Account draft", resolvedLanguage)}</strong>
                  <small>{currentDraft === "signing-in"
                    ? locale_label("Ожидает завершения входа", "Waiting for sign-in", resolvedLanguage)
                    : locale_label("Данные до закрытия приложения", "Kept until you close the app", resolvedLanguage)}</small>
                </span>
                <span className="account-draft-action">{locale_label("Продолжить", "Continue", resolvedLanguage)}</span>
              </button>
            )}
          </div>

          {networkOffline && (
            <div style={{
              display: "flex", alignItems: "center", gap: 8,
              padding: "7px 14px",
              background: "color-mix(in oklab, var(--warn) 13%, transparent)",
              borderBottom: "1px solid color-mix(in oklab, var(--warn) 33%, transparent)",
              color: "var(--warn)",
              fontFamily: "var(--mono)", fontSize: 12,
            }}>
              <WifiOff size={14} style={{ flexShrink: 0 }} />
              <span>{resolvedLanguage === "ru" ? "Ожидание подключения к сети…" : "Waiting for network connection…"}</span>
            </div>
          )}

          <div className="acc-list">
            {loading && accounts.length === 0 ? (
              <div style={{ padding: "32px 16px", textAlign: "center", color: "var(--text-3)", fontFamily: "var(--mono)", fontSize: 12 }}>
                <RefreshCcw size={20} className="spin" style={{ marginBottom: 8 }} />
                <div>{t.states.loadingAccounts}</div>
              </div>
            ) : error ? (
              <div style={{ padding: "24px 16px", textAlign: "center", color: "var(--bad)", fontFamily: "var(--mono)", fontSize: 12 }}>
                <AlertTriangle size={20} style={{ marginBottom: 8 }} />
                <div>{isBackendUnavailable ? t.states.backendDisconnected : error}</div>
              </div>
            ) : sortedListAccounts.length === 0 ? (
              <div style={{ padding: "32px 16px", textAlign: "center", color: "var(--text-3)", fontFamily: "var(--mono)", fontSize: 12 }}>
                {accounts.filter((a) => a.provider === activeProvider).length === 0
                  ? locale_label("нет аккаунтов", "no accounts", resolvedLanguage)
                  : locale_label("ничего не найдено", "no results", resolvedLanguage)
                }
              </div>
            ) : (
              sortedListAccounts.map((account) => (
                <AccountListRow
                  key={account.id}
                  account={account}
                  selected={effectiveSelectedAccount?.id === account.id}
                  isActiveAcc={account.is_active}
                  masked={hideAllEmails || maskedAccounts.has(account.id)}
                  look={accountLooks[account.id]}
                  locale={resolvedLanguage}
                  onClick={() => setSelectedId((prev) => ({ ...prev, [activeProvider]: account.id }))}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setSelectedId((prev) => ({ ...prev, [activeProvider]: account.id }));
                    setContextMenu({ id: account.id, x: event.clientX, y: event.clientY });
                  }}
                />
              ))
            )}
          </div>
        </div>

        {/* Right column: detail panel */}
        <div className="col-detail">
          {effectiveSelectedAccount ? (
            <AccountDetailPanel
              account={effectiveSelectedAccount}
              look={accountLooks[effectiveSelectedAccount.id]}
              masked={hideAllEmails || maskedAccounts.has(effectiveSelectedAccount.id)}
              onToggleMask={() => toggleMask(effectiveSelectedAccount.id)}
              onCopyEmail={() => copyAccountEmail(effectiveSelectedAccount)}
              onCopyJson={() => void copyAccountJson(effectiveSelectedAccount)}
              emailCopied={copiedEmailAccountId === effectiveSelectedAccount.id}
              switching={switchingId === effectiveSelectedAccount.id}
              onSwitch={() => void handleSwitch(effectiveSelectedAccount.id, effectiveSelectedAccount.provider)}
              onRefresh={async () => {
                try {
                  // No refreshMetadata: that rotates the OAuth token from the
                  // (often stale) stored copy and triggers refresh_token_reused.
                  // get_usage already syncs the active account's token from the
                  // live auth.json safely.
                  const usage = await refreshSingleUsage(effectiveSelectedAccount.id, { force: true });
                  reportRefresh(usage, effectiveSelectedAccount);
                } catch {
                  // Backend errors can be a whole HTML page — show a short, fixed message.
                  showWarmupToast(t.toast.refreshFailed, true);
                }
              }}
              onDelete={() => void handleDelete(effectiveSelectedAccount.id)}
              onRename={(newName) => renameAccount(effectiveSelectedAccount.id, newName)}
              onReauthorize={effectiveSelectedAccount.auth_mode === "chat_g_p_t" ? () => setReauthAccount(effectiveSelectedAccount) : undefined}
              onSaveSignIn={saveSignIn}
              signInError={signInErrors[effectiveSelectedAccount.id]}
              onAutoLogin={() => void runAutoLogin(effectiveSelectedAccount)}
              onClearDeactivated={() => {
                const id = effectiveSelectedAccount.id;
                invokeBackend("clear_account_deactivated", { accountId: id })
                  .then(() => loadAccounts())
                  .then((list) => refreshUsage(list))
                  .catch((err) => showWarmupToast(formatWarmupError(err), true));
              }}
              autoLoginBusy={autoLoginId !== null}
              onFetchCode={fetchLoginCode}
              renameRequest={renameRequestId}
              onRenameRequestHandled={() => setRenameRequestId(null)}
              locale={resolvedLanguage}
              t={t}
            />
          ) : (
            <div className="detail-empty">
              <div style={{ textAlign: "center" }}>
                <UserRound size={32} style={{ opacity: .4, marginBottom: 10 }} />
                <div>{locale_label("выберите аккаунт из списка слева", "select an account from the list", resolvedLanguage)}</div>
              </div>
            </div>
          )}
        </div>
      </div>
      )}

      {/* ── Overlays ───────────────────────────────────────────────────────── */}
      {contextMenu && (() => {
        const target = accounts.find((a) => a.id === contextMenu.id);
        if (!target) return null;
        return (
          <AccountContextMenu
            account={target}
            x={contextMenu.x}
            y={contextMenu.y}
            masked={hideAllEmails || maskedAccounts.has(target.id)}
            locale={resolvedLanguage}
            t={t}
            onClose={() => setContextMenu(null)}
            onSwitch={() => void handleSwitch(target.id, target.provider)}
            onRefresh={() => { void refreshSingleUsage(target.id, { force: true }).then((usage) => reportRefresh(usage, target)).catch(() => showWarmupToast(t.toast.refreshFailed, true)); }}
            onRename={() => setRenameRequestId(target.id)}
            onCopyEmail={() => copyAccountEmail(target)}
            onCopyJson={() => void copyAccountJson(target)}
            onToggleMask={() => toggleMask(target.id)}
            onReauthorize={target.auth_mode === "chat_g_p_t" ? () => {
              if (isTauriRuntime() && target.email && (target.mail_address || target.has_login_password || target.has_totp_secret)) {
                void runAutoLogin(target);
              } else {
                setReauthAccount(target);
              }
            } : undefined}
            onDelete={() => void handleDelete(target.id)}
            look={accountLooks[target.id]}
            onLookChange={(next) => updateAccountLook(target.id, next)}
          />
        );
      })()}
      {share && (
        <ShareAccountModal
          account={share.account}
          json={share.json}
          error={share.error}
          copied={share.copied}
          removing={share.removing}
          locale={resolvedLanguage}
          copying={share.copying}
          onCopy={(includeBindings) => void copyShareJson(includeBindings)}
          onGiveAway={() => void giveAccountAway()}
          onClose={() => setShare(null)}
        />
      )}
      {isSettingsOpen && (
        <SettingsPanel
          themePreference={themePreference}
          languagePreference={languagePreference}
          t={t}
          accentPreset={accentPreset}
          palette={palette}
          fontPreset={fontPreset}
          textScale={textScale}
          cardDensity={cardDensity}
          trayModeEnabled={trayModeEnabled}
          isExportingFull={isExportingFull}
          isImportingFull={isImportingFull}
          hasAccounts={providerCounts.codex > 0}
          onThemeChange={setThemePreference}
          onLanguageChange={setLanguagePreference}
          onAccentChange={setAccentPreset}
          onPaletteChange={(p) => { setPalette(p); setAccentPreset(palettes[p].accent); }}
          onFontChange={setFontPreset}
          onTextScaleChange={setTextScale}
          onCardDensityChange={setCardDensity}
          onTrayModeChange={setTrayModeEnabled}
          onClose={() => setIsSettingsOpen(false)}
          onOpenImportSlim={() => { setIsSettingsOpen(false); openImportSlimTextModal(); }}
          onExportSlim={() => { setIsSettingsOpen(false); void handleExportSlimText(); }}
          onImportFull={(passphrase) => void handleImportFullFile(passphrase)}
          onExportFull={(passphrase) => void handleExportFullFile(passphrase)}
          onCopyLog={() => {
            const ru = resolvedLanguage === "ru";
            invokeBackend<string>("read_app_log", { lines: 300 })
              .then((text) => navigator.clipboard.writeText(text))
              .then(() => showWarmupToast(ru ? "Журнал скопирован" : "Log copied"))
              .catch((err) => showWarmupToast(formatWarmupError(err), true));
          }}
          onBackupsRestored={() => { void loadAccounts(); }}
          onToast={(message, isError, ms) => showWarmupToast(message, isError, ms)}
        />
      )}

      {(["codex", "claude"] as const).map((provider) => <AddAccountModal
        key={provider}
        isOpen={addProvider === provider}
        onClose={() => setAddProvider((open) => open === provider ? null : open)}
        onDraftChange={provider === "codex" ? setCodexDraft : setClaudeDraft}
        onImportFile={importFromFile}
        onImportClaudeFile={importClaudeFromFile}
        onAddClaudeFromSession={addClaudeFromActiveSession}
        onClearClaudeSession={clearClaudeActiveSession}
        onStartOAuth={startManualOAuth}
        onOAuthFinished={finishManualOAuth}
        onCompleteOAuth={completeOAuthLogin}
        onCancelOAuth={cancelOAuthLogin}
        onImportJson={handleImportAccountJson}
        onFetchCode={fetchLoginCode}
        onSaveMail={setAccountMail}
        onSaveAccountPassword={(id, accountPassword) => saveSignIn(id, { accountPassword })}
        onCheckMail={checkMailLogin}
        provider={provider}
        locale={resolvedLanguage}
      />)}

      <AddAccountModal
        isOpen={reauthAccount !== null}
        mode="reauthorize"
        lockedAccountName={reauthAccount?.name}
        onClose={() => setReauthAccount(null)}
        onImportFile={importFromFile}
        onImportClaudeFile={importClaudeFromFile}
        onAddClaudeFromSession={addClaudeFromActiveSession}
        onClearClaudeSession={clearClaudeActiveSession}
        onStartOAuth={startManualOAuth}
        onOAuthFinished={finishManualOAuth}
        onCompleteOAuth={() => {
          if (!reauthAccount) return Promise.reject(new Error("No account"));
          return completeOAuthReauth(reauthAccount.id);
        }}
        onCancelOAuth={cancelOAuthLogin}
        onFetchCode={fetchLoginCode}
        onSaveMail={setAccountMail}
        onCheckMail={checkMailLogin}
        mailAccountId={reauthAccount?.id}
        savedMailAddress={reauthAccount?.mail_address}
        locale={resolvedLanguage}
      />

      {isConfigModalOpen && (
        <ConfigModal
          mode={configModalMode}
          payload={configPayload}
          error={configModalError}
          loading={configModalMode === "slim_export" ? isExportingSlim : isImportingSlim}
          copied={configCopied}
          t={t}
          onClose={() => setIsConfigModalOpen(false)}
          onPayloadChange={setConfigPayload}
          onSubmit={() => void handleImportSlimText()}
          onCopy={() => {
            if (!configPayload) return;
            void navigator.clipboard.writeText(configPayload).then(() => {
              setConfigCopied(true);
              setTimeout(() => setConfigCopied(false), 1500);
            }).catch(() => { setConfigModalError(resolvedLanguage === "ru" ? "Буфер обмена недоступен." : "Clipboard unavailable."); });
          }}
        />
      )}

      {/* Toasts */}
      <div className="toast-wrap" aria-live="polite">
        {warmupToast && (
          <div className={"toast" + (warmupToast.isError ? " toast--bad" : " toast--ok")}>
            {warmupToast.isError ? <AlertTriangle size={16} style={{ color: "var(--bad)" }} /> : <Check size={16} style={{ color: "var(--ok)" }} />}
            <span>{warmupToast.message}</span>
          </div>
        )}
        {codexUnknownToast && (() => {
          const ru = resolvedLanguage === "ru";
          const autoName = nextAutoAccountName();
          return (
            <div className="toast toast--warn" style={{ gap: 10 }}>
              <AlertTriangle size={16} style={{ color: "var(--warn)", flexShrink: 0 }} />
              <span style={{ flex: 1, minWidth: 0 }}>
                {ru ? "Найден аккаунт Codex, которого нет в списке" : "Codex is signed into an account that is not in the list"}
              </span>
              <button
                type="button"
                className="ui-action-button"
                style={{ flexShrink: 0 }}
                onClick={() => {
                  setCodexUnknownToast(false);
                  addCodexFromActiveSession(autoName)
                    .then(() => showWarmupToast(ru ? `Добавлен «${autoName}» — переименуй по правому клику` : `Added “${autoName}” — rename it from the right-click menu`))
                    .catch((err) => showWarmupToast(formatWarmupError(err), true));
                }}
              >
                {ru ? `Добавить как «${autoName}»` : `Add as “${autoName}”`}
              </button>
              <button
                type="button"
                style={{ background: "none", border: "none", color: "var(--text-3)", cursor: "pointer", padding: "0 2px", flexShrink: 0 }}
                onClick={() => setCodexUnknownToast(false)}
              >✕</button>
            </div>
          );
        })()}
        {claudeUnknownToast && (() => {
          const activeClaudeName = accounts.find(a => a.provider === "claude" && a.is_active)?.name;
          const ru = resolvedLanguage === "ru";
          return (
            <div className="toast toast--warn" style={{ gap: 10 }}>
              <AlertTriangle size={16} style={{ color: "var(--warn)", flexShrink: 0 }} />
              <span style={{ flex: 1, minWidth: 0 }}>
                {ru ? "Обнаружены новые учётные данные Claude" : "New Claude credentials detected"}
              </span>
              {activeClaudeName && (
                <button
                  type="button"
                  className="ui-action-button"
                  style={{ flexShrink: 0 }}
                  onClick={() => {
                    setClaudeUnknownToast(false);
                    updateActiveClaudeFromFile().catch(console.error);
                  }}
                >
                  {ru ? `Обновить «${activeClaudeName}»` : `Update "${activeClaudeName}"`}
                </button>
              )}
              <button
                type="button"
                className="ui-action-button is-ghost"
                style={{ flexShrink: 0 }}
                onClick={() => { setClaudeUnknownToast(false); setAddProvider("claude"); setActiveProvider("claude"); }}
              >
                {ru ? "Добавить новый" : "Add new"}
              </button>
              <button
                type="button"
                style={{ background: "none", border: "none", color: "var(--text-3)", cursor: "pointer", padding: "0 2px", flexShrink: 0 }}
                onClick={() => setClaudeUnknownToast(false)}
              >✕</button>
            </div>
          );
        })()}
      </div>

      <UpdateChecker locale={resolvedLanguage} />
    </div>
  );
}

function locale_label(ru: string, en: string, locale: Locale): string {
  return locale === "ru" ? ru : en;
}

export default App;
