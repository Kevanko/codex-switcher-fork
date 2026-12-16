import { useEffect, useRef, useState } from "react";
import { Archive, ChevronLeft, ChevronRight, RotateCcw, Trash2 } from "lucide-react";
import { invokeBackend, isTauriRuntime } from "../lib/platform";

const PAGE = 10;

export interface BackupItem {
  id: string;
  created: string;
  reason: string;
  accounts: number;
  boundAccounts?: number | null;
}

interface Props {
  ru: boolean;
  /** Called after a restore, when accounts.json has changed. */
  onRestored: () => void;
  onToast: (message: string, isError?: boolean, ms?: number) => void;
}

// Read by screen readers, not shown: the toast already shows the message.
const VISUALLY_HIDDEN = { position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" } as const;

const REASONS:Record<string, [string, string]> = {
  automatic: ["автоматически", "automatic"],
  manual: ["вручную", "manual"],
  "before-restore": ["перед восстановлением", "before a restore"],
  "before-delete": ["перед удалением", "before a delete"],
  "before-import": ["перед импортом", "before an import"],
};

function reasonLabel(reason: string, ru: boolean) {
  const label = REASONS[reason];
  return label ? label[ru ? 0 : 1] : reason;
}

// The id starts with the local time it was made: YYYYMMDD-HHMMSS-mmm.
function createdLabel(item: BackupItem, ru: boolean) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(item.id);
  if (!m) return item.created;
  const [y, mo, d, h, mi, sec] = m.slice(1).map(Number);
  return new Date(y, mo - 1, d, h, mi, sec).toLocaleString(ru ? "ru-RU" : "en-US");
}

function pages(count: number, size: number) {
  return Math.max(1, Math.ceil(count / size));
}

function Pager({ page, total, onChange, ru }: { page: number; total: number; onChange: (page: number) => void; ru: boolean }) {
  if (total <= 1) return null;
  return (
    <div className="backup-pager">
      <button type="button" className="icon-btn icon-btn--sm" disabled={page <= 0} onClick={() => onChange(page - 1)} title={ru ? "Назад" : "Previous"} aria-label={ru ? "Назад" : "Previous"}>
        <ChevronLeft size={14} />
      </button>
      <span>{ru ? `стр. ${page + 1} / ${total}` : `page ${page + 1} / ${total}`}</span>
      <button type="button" className="icon-btn icon-btn--sm" disabled={page >= total - 1} onClick={() => onChange(page + 1)} title={ru ? "Вперёд" : "Next"} aria-label={ru ? "Вперёд" : "Next"}>
        <ChevronRight size={14} />
      </button>
    </div>
  );
}

interface DeletedProfile {
  id: string;
  name: string;
  service: string;
  deleted: number;
  expires: number;
  present: boolean;
}

function Trash({ ru, onRestored, onToast, revision }: Props & { revision: number }) {
  const [rows, setRows] = useState<DeletedProfile[]>([]);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState("");
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const date = (seconds: number) => new Date(seconds * 1000).toLocaleDateString(ru ? "ru-RU" : "en-US", { day: "numeric", month: "short" });

  useEffect(() => {
    let current = true;
    invokeBackend<DeletedProfile[]>("list_trash").then(items => {
      if (current) { setRows(items); setFailed(false); }
    }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [open, revision]);

  const change = async (id: string, restore: boolean) => {
    setBusy(true);
    try {
      await invokeBackend(restore ? "restore_trashed" : "forget_trashed", { id });
      setRows(items => items.filter(item => item.id !== id));
      if (restore) {
        onRestored();
        onToast(ru ? "Профиль восстановлен" : "Profile restored");
      }
    } catch {
      onToast(ru ? "Не удалось изменить корзину. Проверь, не восстановлен ли профиль." : "Could not update trash. Check whether the profile is already restored.", true);
    } finally { setBusy(false); setConfirm(""); }
  };

  return <details className="recovery-group" onToggle={event => { setOpen(event.currentTarget.open); setConfirm(""); }}>
    <summary><Trash2 size={15} />{ru ? "Корзина" : "Trash"}<span>{failed ? "!" : rows.length}</span></summary>
    <div className="backup-section">
      <div className="setting-hint">{ru ? "Удалённые профили хранятся 30 дней. Восстановление вернёт сохранённые данные входа и не переключит текущий аккаунт." : "Deleted profiles stay here for 30 days. Restore includes saved sign-in data and keeps the current account active."}</div>
      {failed ? <div role="alert">{ru ? "Не удалось прочитать корзину" : "Could not read trash"}</div> :
        !rows.length && <div className="setting-hint">{ru ? "Корзина пуста" : "Trash is empty"}</div>}
      {rows.map(item => <div key={item.id} className="backup-row">
        <div className="backup-main">
          <strong className="backup-name">{item.name}</strong>
          <span className="backup-meta">{item.service} · {date(item.deleted)} → {date(item.expires)}</span>
        </div>
        {confirm === item.id ? <div className="backup-confirm">
          <span className="backup-confirm-text">{ru ? "Убрать из корзины? Снимки останутся." : "Remove from trash? Snapshots will remain."}</span>
          <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => setConfirm("")}>{ru ? "Отмена" : "Cancel"}</button>
          <button type="button" className="btn btn--danger btn--sm" disabled={busy} onClick={() => void change(item.id, false)}>{ru ? "Удалить" : "Remove"}</button>
        </div> : <div className="backup-actions">
          <button type="button" className="btn btn--ghost btn--sm" disabled={busy || item.present} onClick={() => void change(item.id, true)}>
            <RotateCcw size={13} />{item.present ? (ru ? "Уже в списке" : "Already saved") : (ru ? "Восстановить" : "Restore")}
          </button>
          <button type="button" className="icon-btn icon-btn--sm" disabled={busy} aria-label={ru ? "Убрать из корзины" : "Remove from trash"} onClick={() => setConfirm(item.id)}><Trash2 size={13} /></button>
        </div>}
      </div>)}
    </div>
  </details>;
}

export function BackupsList(props: Props) {
  const [revision, setRevision] = useState(0);
  const [history, setHistory] = useState(false);
  if (!isTauriRuntime()) return null;
  const refresh = () => { setRevision(n => n + 1); props.onRestored(); };
  return <div className="backup-section">
    <Trash revision={revision} {...props} onRestored={refresh} />
    <details className="recovery-group" onToggle={event => setHistory(event.currentTarget.open)}>
      <summary><Archive size={15} />{props.ru ? "Резервные копии" : "Backups"}</summary>
      {history && <Snapshots key={revision} {...props} onRestored={refresh} />}
    </details>
  </div>;
}
function Snapshots({ ru, onRestored, onToast }: Props) {
  const [backups, setBackups] = useState<BackupItem[]>([]);
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<{ id: string; action: "restore" | "delete" } | null>(null);
  const [status, setStatus] = useState("");
  const yesRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (confirm) yesRef.current?.focus();
  }, [confirm]);

  const say = (message: string, ms?: number) => {
    setStatus(message);
    onToast(message, false, ms);
  };

  const reportError = (err: unknown) => onToast(String(err), true, 6000);

  useEffect(() => {
    invokeBackend<BackupItem[]>("list_backups").then(setBackups).catch(reportError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const createBackup = async () => {
    setBusy(true);
    try {
      setBackups(await invokeBackend<BackupItem[]>("create_backup"));
      setPage(0);
      say(ru ? "Бэкап создан" : "Backup created");
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(false);
    }
  };

  const restore = async (id: string) => {
    setBusy(true);
    setConfirm(null);
    try {
      setBackups(await invokeBackend<BackupItem[]>("restore_backup", { id }));
      onRestored();
      say(ru ? "Недостающие аккаунты и привязки восстановлены" : "Missing accounts and credentials restored", 5000);
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    setBusy(true);
    setConfirm(null);
    try {
      const list = await invokeBackend<BackupItem[]>("delete_backup", { id });
      setBackups(list);
      setPage((current) => Math.min(current, pages(list.length, PAGE) - 1));
      say(ru ? "Бэкап удалён" : "Backup deleted");
    } catch (err) {
      reportError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="backup-section">
      <button type="button" className="btn btn--ghost btn--md btn--full" disabled={busy} onClick={() => void createBackup()}>
        <Archive size={14} /> {ru ? "Создать локальный снимок" : "Create a local snapshot"}
      </button>
      <div className="setting-hint">
        {ru
          ? "Проверка при запуске и каждые 6 часов. Изменения паролей, почты и 2FA сохраняются сразу. Хранятся 10 автокопий. Восстановление добавит все недостающие профили и привязки."
          : "Checked on startup and every 6 hours. Password, mailbox and 2FA changes are saved immediately. The last 10 automatic copies are kept. Restore adds all missing profiles and credentials."}
      </div>
      <div className="setting-hint" role="note">
        {ru
          ? "Снимки содержат данные для входа. На Windows новые снимки защищают сохранённые пароли и 2FA для текущего пользователя. Для переноса используй файл копии с паролем."
          : "Snapshots contain sign-in data. On Windows, new snapshots protect saved passwords and 2FA for the current user. Use a password-protected backup file for transfer."}
      </div>
      <div aria-live="polite" role="status" style={VISUALLY_HIDDEN}>{status}</div>
      {backups.length === 0 && <div className="setting-hint">{ru ? "Бэкапов пока нет." : "No backups yet."}</div>}
      <div className="backup-list">
        {backups.slice(page * PAGE, page * PAGE + PAGE).map((item) => (
          <div className="backup-row" key={item.id}>
            <div className="backup-main">
              <span className="backup-name">{createdLabel(item, ru)}</span>
              <span className="backup-meta">
                {ru ? `аккаунтов ${item.accounts}` : `accounts ${item.accounts}`} · {reasonLabel(item.reason, ru)}
                {item.boundAccounts != null && (ru ? ` · с привязками ${item.boundAccounts}` : ` · with credentials ${item.boundAccounts}`)}
              </span>
            </div>
            {confirm?.id === item.id ? (
              <span className="backup-confirm">
                <span className="backup-confirm-text">
                  {confirm.action === "restore"
                    ? ru ? "Добавить недостающие данные?" : "Restore missing data?"
                    : ru ? "Удалить бэкап?" : "Delete this backup?"}
                </span>
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => setConfirm(null)}>
                  {ru ? "Нет" : "No"}
                </button>
                <button
                  ref={yesRef}
                  type="button"
                  className={"btn btn--sm " + (confirm.action === "restore" ? "btn--primary" : "btn--danger")}
                  disabled={busy}
                  onClick={() => void (confirm.action === "restore" ? restore(item.id) : remove(item.id))}
                >
                  {ru ? "Да" : "Yes"}
                </button>
              </span>
            ) : (
              <span className="backup-actions">
                <button type="button" className="btn btn--ghost btn--sm" disabled={busy} onClick={() => setConfirm({ id: item.id, action: "restore" })}>
                  <RotateCcw size={12} /> {ru ? "Восстановить" : "Restore"}
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn--sm"
                  disabled={busy}
                  onClick={() => setConfirm({ id: item.id, action: "delete" })}
                  title={ru ? "Удалить бэкап" : "Delete backup"}
                  aria-label={ru ? "Удалить бэкап" : "Delete backup"}
                >
                  <Trash2 size={13} />
                </button>
              </span>
            )}
          </div>
        ))}
      </div>
      <Pager page={page} total={pages(backups.length, PAGE)} onChange={setPage} ru={ru} />
    </div>
  );
}
