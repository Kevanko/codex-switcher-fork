import { type AccountWithUsage } from "../types";
import { type AccountLook, colorHex } from "../lib/accountLooks";
import { type Locale, locale_label, type AppText } from "../i18n";
import {
  getAccountHealthTone,
  getRemainingPercent,
  needsCodexSignIn,
  isSubscriptionEnded,
  getDisplayedPlan,
  getDotColor,
  getActiveResetItems,
  getNameTone,
  PlanMark,
  describeFault,
  ResetBadge,
  formatResetCountdown,
  formatLastUsed,
  isRateLimitedUsage,
  shortCountdown,
  getMeterTone,
  formatResetAt,
} from "../lib/accountPresentation";
import { isAccountDead, getAccountFault, getVisibleLimitWindows } from "../lib/usageModel";
import {
  type CSSProperties,
  useRef,
  useState,
  useEffect,
} from "react";
import { LookIcon, LookPicker } from "./AccountLookPicker";
import { useAccountClock } from "../hooks/useAccountClock";
import {
  Ban,
  KeyRound,
  ShieldCheck,
  Mail,
  Zap,
  PencilLine,
  RefreshCcw,
  Copy,
  FileJson,
  Eye,
  EyeOff,
  Trash2,
} from "lucide-react";


// ── Account Row (left panel list item) ────────────────────────────────────────
export function AccountListRow({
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
  useAccountClock();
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
      aria-pressed={selected}
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        const row = event.currentTarget;
        const other = event.key === "ArrowDown" ? row.nextElementSibling : row.previousElementSibling;
        if (!(other instanceof HTMLButtonElement) || !other.classList.contains("acc-row")) return;
        event.preventDefault();
        other.focus();
        other.click();
      }}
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
          <PlanMark locale={locale} plan={planVisual} lapsed={subscriptionEnded} />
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
export function AccountContextMenu({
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
