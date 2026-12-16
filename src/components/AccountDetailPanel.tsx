import { WebmailButton } from "./WebmailButton";
import { AccountCard } from "./AccountLayout";
import { savedMethod, changeMode, modeFor, paidProfile, promptEnabled, changePrompt } from "../lib/background";
import { warmWindow } from "../lib/usageModel";
import { type AccountWithUsage, type MailCode } from "../types";
import {
  useState,
  useEffect,
  useRef,
} from "react";
import {
  PencilLine,
  Mail,
  Copy,
  Check,
  Loader2,
  KeyRound,
  UserRound,
  Eye,
  EyeOff,
  ShieldCheck,
  RefreshCcw,
  Zap,
  AlertTriangle,
  RotateCcw,
  Clock,
  Database,
  Share2,
  Trash2,
} from "lucide-react";
import { invokeBackend, isTauriRuntime } from "../lib/platform";
import { type AccountLook } from "../lib/accountLooks";
import { type Locale, type AppText, locale_label } from "../i18n";
import {
  getRemainingPercent,
  canAutoSignIn,
  needsCodexSignIn,
  getDisplayedPlan,
  describeFault,
  isSubscriptionEnded,
  getActiveResetItems,
  formatAuthTokenCountdown,
  resetColor,
  WarmMark,
  getMeterTone,
  PlanMark,
  isRateLimitedUsage,
  isStaleLogin,
  formatResetCountdown,
  formatResetAt,
  formatSubscriptionRenewal,
  formatLastUsed,
} from "../lib/accountPresentation";
import { isAccountDead, getAccountFault, hasRecoverableAuthError } from "../lib/usageModel";
import { ModalDialog } from "./ModalDialog";
import type { useQuotaActions } from "../hooks/useQuotaActions";
import { Flame } from "lucide-react";
import { useAccountClock } from "../hooks/useAccountClock";


// ── Mailbox for login codes ───────────────────────────────────────────────────
export type SignInDetails = {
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
      <div className="meta-row signin-heading">
        <span className="meta-key">{ru ? "Данные для входа" : "Sign-in details"}</span>
        <span className="meta-val mail-val">
          <button type="button" className="btn btn--ghost btn--sm" aria-expanded={editing}
            disabled={busy} onClick={() => { setEditing(!editing); setFields({}); }}>
            <PencilLine size={12} /> {editing ? (ru ? "Закрыть" : "Close") : (ru ? "Изменить" : "Edit")}
          </button>
          {account.mail_address && (
            <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => void getCode()}>
              <Mail size={12} /> {ru ? "Код из почты" : "Get code"}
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
            <div key={key} className="signin-field">
              <label>
                {label}
                <input className="ui-input" type="password" autoComplete="new-password" spellCheck={false}
                  value={fields[key] ?? ""} placeholder={fields[key] === "" ? (ru ? "Будет удалено" : "Will be removed") : saved ? "••••••••" : (ru ? "Не задано" : "Not set")}
                  onChange={(event) => {
                    const value = event.target.value;
                    setFields((previous) => ({ ...previous, [key]: value || undefined }));
                  }} />
              </label>
              {saved && (
                <button type="button" className="signin-remove" aria-pressed={fields[key] === ""} title={ru ? "Убрать при сохранении" : "Remove on save"} aria-label={label + (ru ? " · удалить" : " · remove")}
                  onClick={() => setFields((previous) => ({ ...previous, [key]: previous[key] === "" ? undefined : "" }))}>
                  {fields[key] === "" ? (ru ? "Вернуть" : "Undo") : <Trash2 size={13} />}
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
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!hasKey) {
      setCode(null);
      return;
    }
    let generation = 0;
    let timer: number | undefined;
    let ticker: number | undefined;
    const stop = () => {
      generation++;
      window.clearTimeout(timer);
      window.clearInterval(ticker);
    };
    const sync = () => {
      stop();
      setNow(Date.now());
      if (document.hidden || !document.hasFocus()) {
        setCode(null);
        return;
      }
      const current = generation;
      const load = () => {
        invokeBackend<{ code: string; remaining: number }>("get_totp_code", { accountId: account.id })
          .then(next => {
            if (current !== generation) return;
            setCode({ value: next.code, until: Date.now() + next.remaining * 1000 });
            timer = window.setTimeout(load, next.remaining * 1000 + 200);
          })
          .catch(error => {
            if (current === generation) setMsg(String(error));
          });
      };
      load();
      ticker = window.setInterval(() => setNow(Date.now()), 1000);
    };
    sync();
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      stop();
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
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
                title={copiedCode === code.value ? (ru ? "Скопировано" : "Copied") : (ru ? "Скопировать код" : "Copy code")}
                disabled={left === 0}
                onClick={() => void navigator.clipboard.writeText(code.value).then(() => { setCopiedCode(code.value); setMsg(null); }).catch(() => setMsg(ru ? "Буфер обмена недоступен" : "Clipboard unavailable"))}
              >
                {copiedCode === code.value ? <Check size={12} /> : <Copy size={12} />}
              </button>
              <span className="sr-only" role="status">{copiedCode === code.value ? (ru ? "Код скопирован" : "Code copied") : ""}</span>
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
export function AccountDetailPanel({
  account,
  look,
  onLookChange,
  masked,
  onToggleMask,
  onCopyEmail,
  onCopyJson,
  emailCopied,
  switching,
  onSwitch,
  onRefresh,
  quota,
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
  onLookChange: (look: AccountLook) => void;
  masked: boolean;
  onToggleMask: () => void;
  onCopyEmail: () => void;
  onCopyJson: () => void;
  emailCopied: boolean;
  switching: boolean;
  onSwitch: () => void;
  onRefresh: () => void | Promise<void>;
  quota: ReturnType<typeof useQuotaActions>;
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
  useAccountClock();
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(account.name);
  const [dialog, setDialog] = useState<"warm" | "reset" | null>(null);
  const ru = locale === "ru";
  const warm = quota.enabled(account.id);
  const recheckAt = quota.recheckAt(account);
  const [mode, setMode] = useState(() => modeFor(account.id));
  const [prompt, setPrompt] = useState(() => promptEnabled(account.id));
  const [modeError, setModeError] = useState(false);
  const available = account.usage?.reset_credits ?? 0;
  const quotaBusy = !!quota.pending || switching || !!account.usageLoading;
  const eligible = account.usage?.reset_credits_applicable;
  const canReset = account.is_active && available > 0 && eligible !== 0 && !account.usageWarning;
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

  const remaining = getRemainingPercent(account);
  const signInNeeded = needsCodexSignIn(account);
  const method = signInNeeded ? null : savedMethod(account);
  const planVisual = getDisplayedPlan(account, signInNeeded);
  const isCodex = account.provider === "codex";
  const dead = isAccountDead(account);
  const fault = getAccountFault(account);
  const faultText = fault ? describeFault(fault, locale) : null;
  const subscriptionEnded = isSubscriptionEnded(account);
  const resetItems = signInNeeded ? [] : getActiveResetItems(account, locale);
  const exhausted = resetItems.filter(item => item.remaining === 0);
  const resetAt = exhausted.length && exhausted.every(item => item.resetsAt)
    ? Math.max(...exhausted.map(item => item.resetsAt!)) : null;
  const tokenExpiry = formatAuthTokenCountdown(account.auth_token_expires_at, locale);
  const needsReauth = account.auth_mode === "chat_g_p_t" && hasRecoverableAuthError(account.usage);
  const canStartSignIn = canAutoSignIn(account);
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


  const limitLevel = account.claude_rate_limit_tier;

  const orgValue = account.claude_organization_uuid;

  return (
    <>
      <AccountCard active={account.is_active} provider={isCodex ? "Codex" : "Claude"} ru={ru}
        look={look} onLookChange={onLookChange} muted={signInNeeded}
        className={[dead && !signInNeeded && "is-dead", fault === "deactivated" && "is-deactivated", signInNeeded && "is-signin-needed"].filter(Boolean).join(" ")}
        name={<>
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
                  <button
                    type="button"
                    className="dhead-name-btn"
                    onClick={() => setEditingName(true)}
                    title={t.account.rename}
                  >
                    <span data-paid={planVisual.premium && !subscriptionEnded && !dead && !signInNeeded || undefined}>{account.name}</span>
                    <PencilLine size={15} className="edit-pencil" />
                  </button>
                </span>
              )}
        </>}
        subtitle={(account.email || account.mail_address) && <>
                <UserRound size={13} />
                <span>{maskEmail(account.email || account.mail_address!)}</span>
                <WebmailButton address={account.mail_address || account.email} ru={ru} />
                {account.email && <button type="button" className="icon-btn icon-btn--xs" title={t.account.copyEmail} onClick={onCopyEmail}>
                  {emailCopied ? <Check size={12} /> : <Copy size={12} />}
                </button>}
                <button type="button" className="icon-btn icon-btn--xs" title={masked ? locale_label("Показать", "Show", locale) : locale_label("Скрыть", "Hide", locale)} onClick={onToggleMask}>
                  {masked ? <Eye size={12} /> : <EyeOff size={12} />}
                </button>
        </>}
        tags={<>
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
                <PlanMark locale={locale} plan={planVisual} lapsed={subscriptionEnded} size={11} />
                {planVisual.label}
              </span>
              {isCodex && account.auth_mode === "chat_g_p_t" && (
                <span className={"tag " + (method === "totp" ? "tag--2fa" : method === "mail" ? "tag--ok" : "login-unconfirmed")}>
                  {method === "totp" ? <ShieldCheck size={11} /> : method === "mail" ? <Mail size={11} /> : <KeyRound size={11} />}
                  {signInNeeded ? (ru ? "Нужен вход" : "Sign-in required") :
                    method === "totp" ? (ru ? "2FA настроена" : "2FA configured") :
                    method === "mail" ? (ru ? "Почта привязана" : "Mailbox linked") :
                    method === "password" ? (ru ? "Пароль сохранён" : "Password saved") :
                    (ru ? "Вход через браузер" : "Browser sign-in")}
                </span>
              )}
              {!signInNeeded && account.auth_mode === "chat_g_p_t" && tokenExpiry.tone !== "muted" && (
                <span className={"tag tag--" + (tokenExpiry.tone === "danger" ? "red" : "amber")}>
                  <KeyRound size={11} /> {tokenExpiry.label}
                </span>
              )}
        </>}
        actions={<>
            {!account.is_active && (
                <button type="button" className={"btn btn--md " + (signInNeeded ? "btn--ghost" : "btn--primary")} onClick={onSwitch} disabled={switching}>
                  {switching ? <Loader2 size={15} className="spin" /> : <Zap size={15} />}
                  {switching ? t.sidebar.switching : t.sidebar.switch}
                </button>
              )}
            {!account.is_active && !isCodex && (
              <span className="dhead-action-hint">
                {locale_label("перезапустите Claude Code после смены", "restart Claude Code after switch", locale)}
              </span>
            )}
        </>}
        banners={<>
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
            <div className="banner-txt">{locale_label("Лимит исчерпан", "Limit reached", locale)}
              {resetAt && locale_label(" · сброс через ", " · resets in ", locale) + formatResetCountdown(resetAt, locale)}
            </div>
          </div>
        )}
        </>}
        details={<>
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
              {!isCodex && !signInNeeded && limitLevel && limitLevel.toLowerCase() !== planVisual.label.toLowerCase() && <div className="meta-row">
                <span className="meta-key">{locale_label("Уровень лимита", "Limit tier", locale)}</span>
                <span className="meta-val">{limitLevel}</span>
              </div>}
              {/* Codex exposes no organisation, and echoing the plan here just
                  repeated the row above it. */}
              {!isCodex && orgValue && (
                <div className="meta-row">
                  <span className="meta-key">{locale_label("Организация", "Organisation", locale)}</span>
                  <span className="meta-val">{orgValue}</span>
                </div>
              )}
              <div className="meta-row">
                <span className="meta-key">{locale_label("Был активен", "Last used", locale)}</span>
                <span className="meta-val">{formatLastUsed(account.last_used_at, locale)}</span>
              </div>
              {isCodex && account.auth_mode === "chat_g_p_t" && (
                <section className="poll-settings">
                  <label className="meta-key" htmlFor="login-mode">{ru ? "Если вход истёк" : "When sign-in expires"}</label>
                  <select id="login-mode" className="ui-input" value={prompt ? "prompt" : "manual"} onChange={event => {
                    const enabled = event.currentTarget.value === "prompt";
                    try { changePrompt(account.id, enabled); setPrompt(enabled); setModeError(false); }
                    catch { setModeError(true); }
                  }}>
                    <option value="manual">{ru ? "Вручную по кнопке" : "Manual sign-in"}</option>
                    <option value="prompt">{ru ? "Автоматически открыть форму" : "Open sign-in form automatically"}</option>
                  </select>
                  {prompt && <span className="setting-hint">{ru ? "Заверши вход в браузере." : "Finish signing in in your browser."}</span>}
                  <label className="poll-check">
                    <input type="checkbox" checked={mode === "paid" ? paidProfile(account) : mode !== "off"}
                      onChange={event => {
                        const next = event.currentTarget.checked ? "always" : "off";
                        try { changeMode(account.id, next); setMode(next); setModeError(false); }
                        catch { setModeError(true); }
                      }} />
                    {ru ? "Проверять лимиты" : "Check quota automatically"}
                  </label>
                  <div className="setting-hint">
                    {mode === "paid" ? (ru ? "По тарифу · только с подпиской" : "Default · paid plans only") :
                      <button type="button" className="link-btn" onClick={() => {
                        try { changeMode(account.id, "paid"); setMode("paid"); setModeError(false); }
                        catch { setModeError(true); }
                      }}>{ru ? "Вернуть проверку по тарифу" : "Use plan default"}</button>}
                    {mode === "active" ? (ru ? " · только активный" : " · active only") :
                      mode !== "off" && (mode !== "paid" || paidProfile(account)) &&
                      (ru ? " · ≈ 5 мин активно, 15 мин в фоне" : " · ≈ 5 min active, 15 min inactive")}
                  </div>
                  {modeError && <span role="alert">{ru ? "Не удалось сохранить" : "Could not save setting"}</span>}
                  {recheckAt > 0 && <span className="setting-hint" role="status">
                    {ru ? "Прогрев не подтверждён · проверка в " : "Warm-up unconfirmed · check at "}
                    {new Date(recheckAt).toLocaleTimeString(ru ? "ru-RU" : "en-GB", { hour: "2-digit", minute: "2-digit" })}
                  </span>}
                </section>
              )}
              {isCodex && (
                <MailRow key={account.id} account={account} locale={locale} onSave={onSaveSignIn} onFetch={onFetchCode} />
              )}
              {isCodex && (
                <TotpRow key={`totp-${account.id}`} account={account} locale={locale} />
              )}
            </div>
        </>}
        footer={<>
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
          {isTauriRuntime() && isCodex && account.auth_mode === "chat_g_p_t" &&
            (warm || (!signInNeeded && !fault && !!warmWindow(account.usage))) && (
            <button type="button" aria-pressed={warm} className="btn btn--ghost btn--md quota-warm"
              disabled={quotaBusy && !warm}
              title={ru ? "Автопрогрев при полном лимите, в том числе в фоне" : "Auto warm-up at full quota, including while inactive"}
              onClick={() => warm ? quota.toggle(account.id) : setDialog("warm")}>
              <Flame size={14} /> {ru ? "Автопрогрев" : "Auto warm-up"} {warm && <Check size={12} />}
            </button>
          )}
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
        </>}>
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
                    <span className="limit-label">{item.label}
                      {(quota.marked(account) || quota.checking.has(account.id)) && item.warmTarget && Math.round(item.remaining ?? 0) === 100 &&
                        <WarmMark active={!!item.resetsAt} checking={quota.checking.has(account.id)} locale={locale} />}
                    </span>
                    <span className="limit-pct">
                      {item.remaining !== null ? `${Math.round(item.remaining)}%` : "—"}
                      <span className="limit-pct-sub">{locale_label("осталось", "left", locale)}</span>
                    </span>
                  </div>
                  <span className="meter" style={{ height: 6 }}>
                    {/* Fill = remaining (drains as used), matching the % label and the list-row meter. */}
                    {item.remaining !== null && <span
                      className={"meter-fill meter-fill--" + getMeterTone(item.remaining)}
                      style={{ width: Math.min(100, Math.max(2, item.remaining)) + "%" }}
                    />}
                  </span>
                  {remaining !== null && remaining <= 0 && (item.remaining ?? 0) > 0 && (
                    <div className="limit-blocked">{locale_label("Недоступно: другой лимит исчерпан", "Unavailable: another limit is used up", locale)}</div>
                  )}
                  {item.elapsed !== null && (
                    <span className="reset-line reset-line--lg" title={locale_label("время до сброса", "time until reset", locale)}>
                      <i style={{ width: Math.max(2, item.elapsed) + "%" }} />
                    </span>
                  )}
                  {item.idle && <div className="limit-eta"><Clock size={12} />
                    {quota.checking.has(account.id)
                      ? item.fullTime + (ru ? " · проверка" : " · checking")
                      : item.fullTime + (ru ? " с первого запроса" : " from first request")}
                  </div>}
                  {item.resetsAt && (
                    <div className="limit-eta" style={{ color: resetColor(item.remaining) }}>
                      <Clock size={12} /> {locale_label("сброс через", "resets in", locale)} {formatResetCountdown(item.resetsAt, locale)}
                      <span className="limit-eta-at">· {formatResetAt(item.resetsAt, locale)}</span>
                    </div>
                  )}
                </div>
              )) : (
                <div style={{ color: "var(--text-3)", fontFamily: "var(--mono)", fontSize: "calc(12px * var(--fz, 1))" }}>
                  {t.account.waitingUsage}
                </div>
              )}
            </div>
            </>}
            <div className="meta">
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
              {isCodex && !signInNeeded && account.usage?.reset_credits != null && (
                <div className="meta-row">
                  <span className="meta-key">{locale_label("Сбросы лимита", "Limit resets", locale)}</span>
                  <button type="button" className="btn btn--ghost btn--sm" disabled={quotaBusy || !isTauriRuntime() || !available}
                    onClick={() => setDialog("reset")}>
                    <RotateCcw size={13} /> {available ? (ru ? "Сбросить" : "Use reset") : (ru ? "Нет сбросов" : "No resets")} · {available}
                  </button>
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
      </AccountCard>
        {dialog && <ModalDialog label={dialog === "warm" ? (ru ? "Автопрогрев" : "Auto warm-up") : (ru ? "Сброс лимитов" : "Reset limits")} onClose={() => setDialog(null)}>
          <div className="config-header"><h2>{dialog === "warm" ? (ru ? "Включить прогрев?" : "Enable warm-up?") : (ru ? "Сбросить лимиты?" : "Reset limits?")}</h2></div>
          <div className="config-body quota-confirm">
            <strong>{account.name}</strong>
            {dialog === "warm" ? <p>{ru
              ? "Когда лимит полный и отсчёт ещё не начался, Switcher отправит короткий запрос модели. Это расходует лимит. Прогрев работает и после переключения на другой аккаунт, независимо от автопроверки. Один запрос за период."
              : "When the allowance is full and idle, Switcher sends a short model request. This uses quota even after switching away, independently of automatic checks. Runs at most once per window while Switcher is open."}</p>
              : <>
                <p>{ru ? "Будет использован один сохранённый сброс. Покупки не будет." : "Uses one saved reset. No purchase will be made."}</p>
                <p>{ru ? "Лимиты по тарифу" : "Plan limits"} · {resetItems.map(item => item.label).join(" · ") || (ru ? "определяет Codex" : "determined by Codex")}</p>
                {!canReset && <p role="status">{!account.is_active
                  ? (ru ? "Сначала переключитесь на этот аккаунт." : "Switch to this account first.")
                  : (ru ? "Сейчас сброс недоступен. Обновите лимиты." : "Reset unavailable. Refresh limits.")}</p>}
              </>}
            <div className="modal-footer">
              <button type="button" autoFocus className="btn btn--ghost btn--md" onClick={() => setDialog(null)}>{ru ? "Отмена" : "Cancel"}</button>
              <button type="button" className="btn btn--primary btn--md"
                disabled={quotaBusy || !!fault || signInNeeded || (dialog === "reset" && !canReset)}
                onClick={() => {
                  setDialog(null);
                  if (dialog === "warm") quota.toggle(account.id);
                  else void quota.reset(account.id);
                }}>{dialog === "warm" ? (ru ? "Включить" : "Enable") : (ru ? "Использовать 1 сброс" : "Use 1 reset")}</button>
            </div>
          </div>
        </ModalDialog>}
    </>
  );
}
