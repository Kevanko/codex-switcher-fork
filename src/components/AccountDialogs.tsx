import { type AppText, type Locale } from "../i18n";
import { ModalDialog } from "./ModalDialog";
import {
  X,
  AlertTriangle,
  Copy,
  Loader2,
  Trash2,
} from "lucide-react";
import { type AccountWithUsage } from "../types";
import { useState } from "react";
import { isTauriRuntime } from "../lib/platform";


export type ConfigModalMode = "slim_export" | "slim_import";

// ── Config Modal (export/import slim) ─────────────────────────────────────────
export function ConfigModal({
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
    <ModalDialog label={isExport ? t.config.exportTitle : t.config.importTitle} onClose={onClose}>
      {(dismiss) => <>
        <div className="config-header">
          <div>
            <h2>{isExport ? t.config.exportTitle : t.config.importTitle}</h2>
            <p>{isExport ? t.config.exportHint : t.config.importHint}</p>
          </div>
          <button type="button" className="icon-btn icon-btn--md" onClick={dismiss} title={t.common.close}><X size={16} /></button>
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
            <button type="button" className="btn btn--ghost btn--md" onClick={dismiss}>{t.common.close}</button>
            {isExport
              ? <button type="button" className="btn btn--primary btn--md" onClick={onCopy} disabled={!payload || loading}><Copy size={14} />{copied ? t.common.copied : t.config.copyPayload}</button>
              : <button type="button" className="btn btn--primary btn--md" onClick={onSubmit} disabled={loading}>{loading ? t.config.importing : t.config.importMissing}</button>
            }
          </div>
        </div>
      </>}
    </ModalDialog>
  );
}

// ── Share account ─────────────────────────────────────────────────────────
// Both copies share one refresh token; whoever refreshes first signs the other
// out. "Give away" removes it here (and the CLI's session file) so only the
// friend's copy stays alive, then opens a fresh sign-in for yourself.
export function ShareAccountModal({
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
    <ModalDialog label={ru ? "Поделиться аккаунтом" : "Share account"} onClose={onClose}>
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
                <button type="button" className="btn btn--ghost btn--md" onClick={() => setConfirming(false)} disabled={removing}>
                  {ru ? "Отмена" : "Cancel"}
                </button>
                <button type="button" className="btn btn--danger btn--md" onClick={onGiveAway} disabled={removing}>
                  {removing ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
                  {ru ? "Да, удалить у себя и войти заново" : "Yes, remove mine and sign in again"}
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
    </ModalDialog>
  );
}
