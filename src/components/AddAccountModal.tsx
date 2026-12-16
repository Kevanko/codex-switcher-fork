import { WebmailButton } from "./WebmailButton";
import { useEffect, useRef, useState } from "react";
import { ModalDialog } from "./ModalDialog";
import {
  ArrowUpFromLine,
  ClipboardPaste,
  Check,
  Copy,
  ExternalLink,
  Mail,
  Minus,
  FolderOpen,
  KeyRound,
  ShieldCheck,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import {
  describeFileSource,
  isTauriRuntime,
  openExternalUrl,
  pickAuthJsonFile,
  pickClaudeCredentialsFile,
  type FileSource,
} from "../lib/platform";
import { translations, type Locale } from "../i18n";
import type { MailCode } from "../types";
import { OPENAI_PHONE_URL, splitMailInput } from "../lib/mail";

interface AddAccountModalProps {
  isOpen: boolean;
  notification?: { message: string; isError: boolean } | null;
  onNotificationOutlet?: (element: HTMLDivElement | null) => void;
  onClose: () => void;
  onImportFile: (source: FileSource, name: string) => Promise<void>;
  onImportClaudeFile: (source: FileSource, name: string) => Promise<void>;
  onAddClaudeFromSession: (name: string) => Promise<unknown>;
  onClearClaudeSession: () => Promise<void>;
  onStartOAuth: (name: string) => Promise<{ auth_url: string; expires_at_ms: number }>;
  onCompleteOAuth: () => Promise<unknown>;
  onCancelOAuth: () => Promise<void>;
  onOAuthFinished: () => void;
  onDraftChange?: (draft: AddAccountDraftStatus | null) => void;
  /** Paste an account someone shared (Copy as JSON) or a raw auth.json / .credentials.json. */
  onImportJson?: (contents: string, name: string) => Promise<unknown>;
  /** Fetch the newest login code from a mailbox (saved on the account, or typed in). */
  onFetchCode?: (args: { accountId?: string; address?: string; password?: string; since?: number }) => Promise<MailCode | null>;
  /** Remember the mailbox on the account once it exists. */
  onSaveMail?: (accountId: string, address: string, password: string) => Promise<unknown>;
  onSaveAccountPassword?: (accountId: string, password: string) => Promise<unknown>;
  /** Real mailbox sign-in; rejects with a readable reason. */
  onCheckMail?: (address: string, password: string) => Promise<unknown>;
  /** Re-login of an account that already has a mailbox saved. */
  mailAccountId?: string;
  savedMailAddress?: string | null;
  locale?: Locale;
  mode?: "add" | "reauthorize";
  provider?: "codex" | "claude";
  lockedAccountName?: string;
}

type Tab = "oauth" | "import" | "auto" | "paste";
export type AddAccountDraftStatus = "editing" | "signing-in";
const MAIL_CODE_LIFETIME = 10 * 60 * 1000;

export function AddAccountModal({
  isOpen,
  notification,
  onNotificationOutlet,
  onClose,
  onImportFile,
  onImportClaudeFile,
  onAddClaudeFromSession,
  onClearClaudeSession,
  onStartOAuth,
  onCompleteOAuth,
  onCancelOAuth,
  onOAuthFinished,
  onDraftChange,
  onImportJson,
  onFetchCode,
  onSaveMail,
  onSaveAccountPassword,
  onCheckMail,
  mailAccountId,
  savedMailAddress,
  locale = "en",
  mode = "add",
  provider = "codex",
  lockedAccountName,
}: AddAccountModalProps) {
  const isReauthorize = mode === "reauthorize";
  const isClaude = provider === "claude" && !isReauthorize;
  const initialTab = isClaude ? "auto" : "oauth";
  const [activeTab, setActiveTab] = useState<Tab>(initialTab);


  const [name, setName] = useState("");
  const [fileSource, setFileSource] = useState<FileSource | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signInCompleted, setSignInCompleted] = useState(false);
  const [oauthPending, setOauthPending] = useState(false);
  const [authUrl, setAuthUrl] = useState("");
  const [deadline, setDeadline] = useState(0);
  const [browserFailed, setBrowserFailed] = useState(false);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!oauthPending || !deadline) return;
    const update = () => setSeconds(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [oauthPending, deadline]);
  const [copied, setCopied] = useState(false);
  const [sessionCleared, setSessionCleared] = useState(false);
  const [confirmClearSession, setConfirmClearSession] = useState(false);
  const [pasted, setPasted] = useState("");
  const [mailAddr, setMailAddr] = useState("");
  const [mailPass, setMailPass] = useState("");
  const [accountPass, setAccountPass] = useState("");
  const [loginCode, setLoginCode] = useState<MailCode | null>(null);
  const [codeCopied, setCodeCopied] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const cancelRequested = useRef(false);
  const loginStartedAt = useRef(0);
  const useSavedMail = Boolean(mailAccountId && savedMailAddress);
  const canFetchCode = Boolean(onFetchCode) && (useSavedMail || (mailAddr.trim() && mailPass));
  const busy = loading || oauthPending || cancelling;
  const hasDraft = Boolean(name.trim() || fileSource || pasted.trim() || mailAddr.trim() || mailPass || accountPass || busy);
  const draftStatus = hasDraft ? (oauthPending ? "signing-in" : "editing") : null;

  useEffect(() => { onDraftChange?.(draftStatus); }, [draftStatus, onDraftChange]);

  useEffect(() => {
    if (!loginCode?.received_at) return;
    const remaining = loginCode.received_at * 1000 + MAIL_CODE_LIFETIME - Date.now();
    const id = window.setTimeout(() => setLoginCode(null), Math.max(0, remaining));
    return () => window.clearTimeout(id);
  }, [loginCode]);

  // While the browser login is open, watch the mailbox for the code OpenAI sends.
  useEffect(() => {
    if (!oauthPending || cancelling || !canFetchCode || !onFetchCode) return;
    let stop = false;
    let timer: number | undefined;
    let lastCode: string | undefined;
    const tick = async () => {
      try {
        const c = await onFetchCode({
          accountId: useSavedMail ? mailAccountId : undefined,
          address: mailAddr.trim(),
          password: mailPass,
          since: loginStartedAt.current - 60,
        });
        if (stop || !c?.received_at || c.received_at * 1000 + MAIL_CODE_LIFETIME <= Date.now()) return;
        const key = `${c.received_at}:${c.code}`;
        if (key === lastCode) return;
        lastCode = key;
        setLoginCode(c);
        setCodeCopied(false);
        void navigator.clipboard.writeText(c.code).then(() => { if (!stop) setCodeCopied(true); }).catch(() => {});
      } catch { /* Retry temporary mailbox failures. */ }
      finally { if (!stop) timer = window.setTimeout(() => void tick(), 4000); }
    };
    void tick();
    return () => { stop = true; window.clearTimeout(timer); };
  }, [oauthPending, cancelling, canFetchCode, onFetchCode, useSavedMail, mailAccountId, mailAddr, mailPass]);
  const tauriRuntime = isTauriRuntime();
  const t = translations[locale];
  const ru = locale === "ru";

  useEffect(() => {
    if (isOpen && isReauthorize && lockedAccountName) {
      setActiveTab("oauth");
      setName(lockedAccountName);
      setFileSource(null);
      setError(null);
      setAuthUrl("");
      setOauthPending(false);
      setCopied(false);
      setMailAddr("");
      setMailPass("");
      setAccountPass("");
      setLoginCode(null);
      setCodeCopied(false);
      setSignInCompleted(false);
    }
  }, [isOpen, isReauthorize, lockedAccountName, mailAccountId]);

  const resetForm = () => {
    setActiveTab(initialTab);
    setName(isReauthorize && lockedAccountName ? lockedAccountName : "");
    setFileSource(null);
    setError(null);
    setLoading(false);
    setOauthPending(false);
    setAuthUrl("");
    setCopied(false);
    setSignInCompleted(false);
    setSessionCleared(false);
    setPasted("");
    setMailAddr("");
    setMailPass("");
    setAccountPass("");
    setLoginCode(null);
    setCodeCopied(false);
    setConfirmDiscard(false);
  };

  const finishForm = () => {
    resetForm();
    onClose();
  };

  const minimize = () => {
    setConfirmDiscard(false);
    onClose();
  };

  const discard = () => {
    if (loading || cancelling) return;
    if (oauthPending) {
      cancelRequested.current = true;
      setCancelling(true);
      void onCancelOAuth();
      return;
    }
    finishForm();
  };

  const dismiss = () => {
    if (confirmClearSession) { if (!loading) setConfirmClearSession(false); return; }
    if (signInCompleted) { finishForm(); return; }
    if (!isReauthorize) minimize();
    else if (!loading && !cancelling) discard();
  };

  const selectTab = (tab: Tab) => {
    setActiveTab(tab);
    setError(null);
    setConfirmDiscard(false);
    setConfirmClearSession(false);
  };

  const handleOAuthLogin = async () => {
    const accountName = (isReauthorize && lockedAccountName ? lockedAccountName : name).trim();
    if (!accountName) { setError(t.addAccount.enterName); return; }
    let ownsOAuth = false;
    try {
      setLoading(true);
      setError(null);
      // A mailbox that does not sign in is reported now, before the browser opens.
      if (!useSavedMail && mailAddr.trim() && mailPass && onCheckMail) {
        try { await onCheckMail(mailAddr.trim(), mailPass); }
        catch (e) {
          setError((ru ? "Почта: " : "Mailbox: ") + (e instanceof Error ? e.message : String(e)));
          setLoading(false);
          return;
        }
      }
      const info = await onStartOAuth(accountName);
      ownsOAuth = true;
      setAuthUrl(info.auth_url);
      setBrowserFailed(false);
      const end = info.expires_at_ms || Date.now() + 300000;
      setDeadline(end);
      setSeconds(Math.max(0, Math.ceil((end - Date.now()) / 1000)));
      if (tauriRuntime) void openExternalUrl(info.auth_url).catch(() => setBrowserFailed(true));
      loginStartedAt.current = Math.floor(Date.now() / 1000);
      setLoginCode(null);
      setCodeCopied(false);
      setOauthPending(true);
      setLoading(false);
      const done = (await onCompleteOAuth()) as { id?: string; email?: string | null } | undefined;
      setSignInCompleted(true);
      if (accountPass && done?.id && onSaveAccountPassword) {
        if (mailAddr.trim().toLowerCase() !== done.email?.toLowerCase()) {
          setOauthPending(false);
          setError(ru ? "Аккаунт добавлен. Адрес вошедшего аккаунта отличается от указанного, поэтому пароль не сохранён."
            : "Account added. The sign-in email differs from the entered email, so the password was not saved.");
          return;
        }
        await onSaveAccountPassword(done.id, accountPass);
      }
      if (!useSavedMail && mailAddr.trim() && mailPass && done?.id && onSaveMail) {
        try { await onSaveMail(done.id, mailAddr.trim(), mailPass); }
        catch (e) {
          setOauthPending(false);
          setError((ru ? "Аккаунт добавлен, но почту привязать не вышло: " : "Account added, but the mailbox was not linked: ") + (e instanceof Error ? e.message : String(e)));
          return;
        }
      }
      finishForm();
    } catch (err) {
      if (cancelRequested.current) finishForm();
      else {
        const message = err instanceof Error ? err.message : String(err);
        setError(message.includes("OAuth login timed out")
          ? (ru ? "Время ожидания истекло. Создай новую ссылку. Заполненные поля сохранены." : "The sign-in wait timed out. Generate a new link to continue with the same details.")
          : message);
      }
    } finally {
      if (ownsOAuth) onOAuthFinished();
      cancelRequested.current = false;
      setCancelling(false);
      setLoading(false);
      setOauthPending(false);
      setAuthUrl("");
      setCopied(false);
      setLoginCode(null);
    }
  };

  const handleSelectFile = async () => {
    try {
      const selected = isClaude ? await pickClaudeCredentialsFile() : await pickAuthJsonFile();
      if (selected) setFileSource(selected);
    } catch (err) {
      console.error("Failed to open file dialog:", err);
    }
  };

  const handleImportFile = async () => {
    if (!name.trim()) { setError(t.addAccount.enterName); return; }
    if (!fileSource) {
      setError(isClaude ? t.addAccount.selectClaudeFile : t.addAccount.selectFile);
      return;
    }
    try {
      setLoading(true);
      setError(null);
      if (isClaude) {
        await onImportClaudeFile(fileSource, name.trim());
      } else {
        await onImportFile(fileSource, name.trim());
      }
      finishForm();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setLoading(false);
    }
  };

  const handleAddFromSession = async () => {
    if (!name.trim()) { setError(t.addAccount.enterName); return; }
    try {
      setLoading(true);
      setError(null);
      await onAddClaudeFromSession(name.trim());
      finishForm();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setLoading(false);
    }
  };

  const handleImportJson = async () => {
    if (!onImportJson) return;
    if (!pasted.trim()) { setError(ru ? "Вставь JSON аккаунта." : "Paste the account JSON."); return; }
    try {
      setLoading(true);
      setError(null);
      await onImportJson(pasted, name.trim());
      finishForm();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setLoading(false);
    }
  };

  if (!isOpen) return null;

  const handleSubmit = () => {
    if (signInCompleted) { finishForm(); return; }
    if (activeTab === "paste") { void handleImportJson(); return; }
    if (isClaude) {
      void (activeTab === "auto" ? handleAddFromSession() : handleImportFile());
    } else {
      void (activeTab === "oauth" && !isClaude ? handleOAuthLogin() : handleImportFile());
    }
  };

  const submitLabel = () => {
    if (signInCompleted) return ru ? "Готово" : "Done";
    if (loading) return t.common.working;
    if (activeTab === "paste") return ru ? "Добавить аккаунт" : "Add account";
    if (isClaude) return activeTab === "auto"
      ? (ru ? "Добавить аккаунт" : "Add account")
      : t.addAccount.importAccount;
    if (activeTab === "oauth") return isReauthorize ? t.addAccount.refreshLogin : t.addAccount.generateLink;
    return t.addAccount.importAccount;
  };

  const submitDisabled = busy || confirmDiscard;

  return (
    <ModalDialog account label={isReauthorize ? t.addAccount.reauthTitle : isClaude ? t.addAccount.claudeTitle : t.addAccount.title} onClose={dismiss}>
        <div className="config-header">
          <div>
            <h2>
              {isReauthorize
                ? t.addAccount.reauthTitle
                : isClaude
                  ? t.addAccount.claudeTitle
                  : t.addAccount.title}
            </h2>
            <p>
              {isReauthorize
                ? t.addAccount.reauthSubtitle
                : isClaude
                  ? t.addAccount.claudeSubtitle
                  : t.addAccount.subtitle}
            </p>
          </div>
          <button type="button" className="icon-btn icon-btn--md" onClick={dismiss}
            disabled={isReauthorize && (loading || cancelling)}
            title={!isReauthorize && hasDraft ? (ru ? "Свернуть" : "Minimize") : t.common.close}>
            {!isReauthorize && hasDraft ? <Minus size={16} /> : <X size={16} />}
          </button>
        </div>

        <div className="config-body">
          {/* Codex tabs */}
          {!isReauthorize && !isClaude && (
            <div className="add-account-tabs">
              <button
                type="button"
                className={`ui-segment-button add-account-tab ${activeTab === "oauth" ? "is-selected" : ""}`}
                onClick={() => selectTab("oauth")}
                disabled={busy}
              >
                <ShieldCheck size={16} /><span>{t.addAccount.oauthTab}</span>
              </button>
              <button
                type="button"
                className={`ui-segment-button add-account-tab ${activeTab === "import" ? "is-selected" : ""}`}
                onClick={() => selectTab("import")}
                disabled={busy}
              >
                <ArrowUpFromLine size={16} /><span>{t.addAccount.importTab}</span>
              </button>
              {onImportJson && (
                <button
                  type="button"
                  className={`ui-segment-button add-account-tab ${activeTab === "paste" ? "is-selected" : ""}`}
                  onClick={() => selectTab("paste")}
                  disabled={busy}
                >
                  <ClipboardPaste size={16} /><span>{ru ? "Вставить JSON" : "Paste JSON"}</span>
                </button>
              )}
            </div>
          )}

          {/* Claude tabs */}
          {isClaude && (
            <div className="add-account-tabs">
              <button
                type="button"
                className={`ui-segment-button add-account-tab ${activeTab === "auto" ? "is-selected" : ""}`}
                onClick={() => selectTab("auto")}
                disabled={busy}
              >
                <Zap size={16} /><span>{ru ? "Авто" : "Auto"}</span>
              </button>
              <button
                type="button"
                className={`ui-segment-button add-account-tab ${activeTab === "import" ? "is-selected" : ""}`}
                onClick={() => selectTab("import")}
                disabled={busy}
              >
                <ArrowUpFromLine size={16} /><span>{ru ? "Из файла" : "From file"}</span>
              </button>
              {onImportJson && (
                <button
                  type="button"
                  className={`ui-segment-button add-account-tab ${activeTab === "paste" ? "is-selected" : ""}`}
                  onClick={() => selectTab("paste")}
                  disabled={busy}
                >
                  <ClipboardPaste size={16} /><span>{ru ? "Вставить JSON" : "Paste JSON"}</span>
                </button>
              )}
            </div>
          )}

          {/* Name field */}
          <label className={`settings-section ${isReauthorize ? "is-readonly-section" : ""}`}>
            <div>
              <h3>{isReauthorize ? t.addAccount.reauthAccount : t.addAccount.name}</h3>
              <p>
                {isReauthorize
                  ? t.addAccount.reauthHint
                  : activeTab === "paste"
                    ? (ru ? "Необязательно — иначе возьмём имя из JSON." : "Optional — the name from the JSON is used otherwise.")
                    : t.addAccount.nameHint}
              </p>
            </div>
            <input
              type="text"
              value={isReauthorize && lockedAccountName ? lockedAccountName : name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t.addAccount.namePlaceholder}
              className="ui-input"
              readOnly={isReauthorize || busy}
            />
          </label>

          {/* Claude — Auto tab */}
          {isClaude && activeTab === "auto" && (
            <div className="settings-section">
              <div>
                <h3><Sparkles size={14} style={{ display: "inline", marginRight: 6 }} />{ru ? "Текущий сеанс" : "Current session"}</h3>
                <p>
                  {ru
                    ? "Считывает токен из ~/.claude/.credentials.json и сохраняет в switcher. Файл остаётся нетронутым."
                    : "Reads the token from ~/.claude/.credentials.json and stores it in the switcher. The file is left untouched."}
                </p>
              </div>
              {sessionCleared ? (
                <div className="inline-alert">
                  <Zap size={16} />
                  {ru
                    ? "Сессия удалена. Войдите через «claude login», затем нажмите «Добавить аккаунт»."
                    : "Session cleared. Log in via «claude login», then click «Add account»."}
                </div>
              ) : (
                <div className="inline-alert">
                  <Zap size={16} />
                  {ru
                    ? "Уже вошли? Введите имя и нажмите «Добавить аккаунт». Хотите войти в другой — сначала удалите активную сессию."
                    : "Already logged in? Enter a name and click «Add account». Want a different account — clear the active session first."}
                </div>
              )}
              {!confirmClearSession ? <button
                type="button"
                className="btn btn--md btn--ghost"
                style={{ alignSelf: "flex-start", color: "var(--bad)" }}
                disabled={loading || sessionCleared}
                onClick={() => setConfirmClearSession(true)}
              >
                {ru ? "Удалить активную сессию" : "Clear active session"}
              </button> : <div className="confirm-session">
                <p className="setting-hint" role="status">{ru ? "Выйти из активной сессии Claude Code?" : "Sign out of the active Claude Code session?"}</p>
                <div className="modal-footer">
                  <button type="button" className="btn btn--ghost btn--md" autoFocus disabled={loading} onClick={() => setConfirmClearSession(false)}>{t.common.cancel}</button>
                  <button type="button" className="btn btn--danger btn--md" disabled={loading} onClick={async () => {
                  try {
                    setLoading(true);
                    setError(null);
                    await onClearClaudeSession();
                    setSessionCleared(true);
                    setConfirmClearSession(false);
                  } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                  } finally {
                    setLoading(false);
                  }
                  }}>{ru ? "Выйти" : "Sign out"}</button>
                </div>
              </div>}
            </div>
          )}

          {/* Claude — From file tab */}
          {isClaude && activeTab === "import" && (
            <div className="settings-section">
              <div>
                <h3>{t.addAccount.importClaude}</h3>
                <p>{t.addAccount.importClaudeHint}</p>
              </div>
              <div className="sidebar-search" style={{ height: "auto", minHeight: 56 }}>
                <input
                  type="text"
                  readOnly
                  value={describeFileSource(fileSource)}
                  aria-label={t.addAccount.selectedClaudeFile}
                />
                <button
                  type="button"
                  className="btn btn--md"
                  onClick={() => void handleSelectFile()}
                >
                  <FolderOpen size={16} />{t.addAccount.browse}
                </button>
              </div>
            </div>
          )}

          {/* Codex — OAuth tab */}
          {!isClaude && activeTab === "oauth" && (
            <div className="settings-section">
              <div>
                <h3>{t.addAccount.secureLogin}</h3>
                <p>{t.addAccount.secureHint}</p>
              </div>
              {oauthPending ? (
                <>
                  <div className="inline-alert">
                    <KeyRound size={16} />
                    {ru ? "Ожидание входа в браузере" : "Waiting for browser sign-in"}
                    <strong className="oauth-clock" data-urgent={seconds <= 60} role="timer">
                      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
                    </strong>
                  </div>
                  {browserFailed && <div role="alert" className="setting-hint">{ru
                    ? "Браузер не открылся. Скопируй ссылку или открой её кнопкой справа."
                    : "Browser did not open. Copy the link or use the button on the right."}</div>}
                  <div className="sidebar-search" style={{ height: "auto", minHeight: 56 }}>
                    <input type="text" readOnly value={authUrl} aria-label={t.addAccount.authUrl} />
                    <button
                      type="button"
                      className="icon-btn icon-btn--md"
                      onClick={() => {
                        void navigator.clipboard.writeText(authUrl).then(() => {
                          setCopied(true); setTimeout(() => setCopied(false), 1800);
                        }).catch(() => setError(t.addAccount.clipboardUnavailable));
                      }}
                      title={copied ? t.addAccount.copiedLink : t.addAccount.copyLink}
                    >
                      <Copy size={16} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn--md"
                      onClick={() => void openExternalUrl(authUrl).catch(() => setBrowserFailed(true))}
                      title={t.addAccount.openLink}
                    >
                      <ExternalLink size={16} />
                    </button>
                  </div>
                  {!tauriRuntime && (
                    <div className="inline-alert is-warning">
                      <KeyRound size={16} />{t.addAccount.oauthHostWarning}
                    </div>
                  )}
                </>
              ) : (
                <div className="inline-alert">
                  <ShieldCheck size={16} />
                  {isReauthorize ? t.addAccount.willRefreshLogin : t.addAccount.willCreateUrl}
                </div>
              )}

              {/* Optional mailbox: the one-time code OpenAI mails is fetched and copied for you. */}
              {onFetchCode && (useSavedMail ? (
                <div className="inline-alert">
                  <Mail size={16} />
                  {ru ? `Код входа возьмём из почты ${savedMailAddress}` : `The login code will be read from ${savedMailAddress}`}
                </div>
              ) : !oauthPending && (
                <div className="mail-box">
                  <div className="mail-box-title"><Mail size={14} />{ru ? "Данные для входа (необязательно)" : "Sign-in details (optional)"}<WebmailButton address={mailAddr} ru={ru} /></div>
                  <input type="text" className="ui-input" value={mailAddr} onChange={(e) => { const sp = splitMailInput(e.target.value); if (sp) { setMailAddr(sp.address); setMailPass(sp.password); } else setMailAddr(e.target.value); }}
                    placeholder={ru ? "Логин (email аккаунта)" : "Account email"} aria-label={ru ? "Логин аккаунта" : "Account email"} autoComplete="off" spellCheck={false} readOnly={busy} />
                  {onSaveAccountPassword && (
                    <input type="password" className="ui-input" value={accountPass} onChange={(e) => setAccountPass(e.target.value)}
                      placeholder={ru ? "Пароль аккаунта OpenAI" : "OpenAI account password"}
                      aria-label={ru ? "Пароль аккаунта OpenAI" : "OpenAI account password"} autoComplete="new-password" readOnly={busy} />
                  )}
                  <input type="password" className="ui-input" value={mailPass} onChange={(e) => setMailPass(e.target.value)}
                    placeholder={ru ? "Пароль почты для кодов" : "Mailbox password for codes"}
                    aria-label={ru ? "Пароль почты для кодов" : "Mailbox password for codes"} autoComplete="new-password" readOnly={busy} />
                  <p>{ru ? "Код придёт сам и скопируется в буфер. Почта и пароль хранятся только на этом компьютере." : "The code is fetched and copied for you. Mailbox and password stay on this computer."}</p>
                </div>
              ))}
              {oauthPending && (
                <div className="inline-alert is-warning phone-hint">
                  <KeyRound size={16} />
                  <span>
                    {ru ? "Если OpenAI просит подтвердить телефон — сделай это на их странице, вход в программе продолжится сам." : "If OpenAI asks you to verify a phone, do it on their page; sign-in here continues by itself."}
                    {" "}
                    <button type="button" className="link-btn" onClick={() => void openExternalUrl(OPENAI_PHONE_URL)}>
                      {ru ? "Открыть страницу телефона" : "Open the phone page"}
                    </button>
                  </span>
                </div>
              )}
              {oauthPending && (useSavedMail ? savedMailAddress : mailAddr.trim()) && (
                <div className="setting-hint dhead-email"><span>{useSavedMail ? savedMailAddress : mailAddr.trim()}</span>
                  <WebmailButton address={useSavedMail ? savedMailAddress : mailAddr} ru={ru} />
                </div>
              )}
              {oauthPending && canFetchCode && (
                <div className={"mail-code" + (loginCode ? " is-ready" : "")}>
                  {loginCode ? (
                    <>
                      <span className="mail-code-n">{loginCode.code}</span>
                      <span className="mail-code-h">{codeCopied ? <><Check size={13} />{ru ? "скопирован" : "copied"}</> : (ru ? "из письма" : "from the email")}</span>
                      <button type="button" className="icon-btn icon-btn--md" title={ru ? "Скопировать" : "Copy"}
                        onClick={() => {
                          if ((loginCode.received_at ?? 0) * 1000 + MAIL_CODE_LIFETIME <= Date.now()) return;
                          void navigator.clipboard.writeText(loginCode.code).then(() => setCodeCopied(true)).catch(() => {});
                        }}>
                        <Copy size={15} />
                      </button>
                    </>
                  ) : (
                    <span className="mail-code-h"><Mail size={13} />{ru ? "Жду письмо с кодом…" : "Waiting for the code email…"}</span>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Codex — Import tab */}
          {!isClaude && activeTab === "import" && (
            <div className="settings-section">
              <div>
                <h3>{t.addAccount.importExisting}</h3>
                <p>{t.addAccount.importHint}</p>
              </div>
              <div className="sidebar-search" style={{ height: "auto", minHeight: 56 }}>
                <input
                  type="text"
                  readOnly
                  value={describeFileSource(fileSource)}
                  aria-label={t.addAccount.selectedFile}
                />
                <button
                  type="button"
                  className="btn btn--md"
                  onClick={() => void handleSelectFile()}
                >
                  <FolderOpen size={16} />{t.addAccount.browse}
                </button>
              </div>
            </div>
          )}

          {activeTab === "paste" && (
            <div className="settings-section">
              <div>
                <h3><ClipboardPaste size={14} style={{ display: "inline", marginRight: 6 }} />{ru ? "JSON аккаунта" : "Account JSON"}</h3>
                <p>
                  {ru
                    ? "То, что скопировали кнопкой «Копировать как JSON», или содержимое auth.json / .credentials.json. Codex или Claude определится сам."
                    : "What “Copy as JSON” produced, or the contents of auth.json / .credentials.json. Codex vs Claude is detected automatically."}
                </p>
              </div>
              <textarea
                className="config-textarea"
                style={{ minHeight: 140 }}
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                placeholder='{ "codex_switcher_account": 1, ... }'
                spellCheck={false}
                autoFocus
              />
              <div className="inline-alert is-warning">
                <KeyRound size={16} />
                {ru
                  ? "Внутри — живые токены входа. Передавай только тому, кому доверяешь, как пароль."
                  : "This holds live sign-in tokens. Share it only with someone you trust, like a password."}
              </div>
            </div>
          )}

          {error && (
            <div className="inline-alert is-danger">
              <X size={16} />{error}
            </div>
          )}
        </div>

        <div className="dialog-notifications" aria-live="polite" ref={onNotificationOutlet}>
          {notification && <div className={"toast" + (notification.isError ? " toast--bad" : " toast--ok")}>
            {notification.message}
          </div>}
        </div>
        <div className="add-account-actions">
          {!isReauthorize && confirmDiscard && (
            <div className="inline-alert is-warning" role="status">
              {ru ? "Удалить введённые данные и закрыть черновик?" : "Discard the entered details and close the draft?"}
            </div>
          )}
          <div className="modal-footer add-account-footer">
            {!isReauthorize && hasDraft && !confirmDiscard && (
              <button type="button" className="btn btn--md btn--ghost discard-draft" onClick={() => setConfirmDiscard(true)} disabled={loading || cancelling}>
                {ru ? "Удалить черновик" : "Discard draft"}
              </button>
            )}
            <button type="button" className="btn btn--md btn--ghost" onClick={confirmDiscard ? () => setConfirmDiscard(false) : dismiss}
              disabled={isReauthorize && (loading || cancelling)}>
              {confirmDiscard ? (ru ? "Оставить черновик" : "Keep draft") : !isReauthorize && hasDraft ? (ru ? "Свернуть" : "Minimize") : t.common.cancel}
            </button>
            <button
              type="button"
              className="btn btn--md btn--primary"
              onClick={confirmDiscard ? discard : handleSubmit}
              disabled={signInCompleted ? loading || cancelling : confirmDiscard ? loading || cancelling : submitDisabled}
            >
              {confirmDiscard ? (ru ? "Удалить" : "Discard") : submitLabel()}
            </button>
          </div>
        </div>
    </ModalDialog>
  );
}
