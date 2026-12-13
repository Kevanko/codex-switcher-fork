import { ClientProfiles, type ClientProfile } from "./ClientProfiles";
import { AccountRow } from "./AccountLayout";
import { LookButton, lookStyle } from "./AccountLookPicker";
import type { AccountLook } from "../lib/accountLooks";
import { ActionDialog, ModalDialog, type DialogAction } from "./ModalDialog";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  KeyRound, Plus, Check, Copy, Trash2, AlertTriangle, Loader2, PencilLine, X, Power, Search, Zap,
} from "lucide-react";
import { invokeBackend } from "../lib/platform";
import type { ClaudeTokenAccountInfo } from "../types";

type Lang = "ru" | "en";
const L = (lang: Lang, ru: string, en: string) => (lang === "ru" ? ru : en);

/** Whole days until `iso`; negative if already expired. */
function daysUntil(iso: string): number {
  const ms = new Date(iso).getTime() - Date.now();
  return Math.floor(ms / 86_400_000);
}

interface Props {
  clients: ClientProfile[];
  reloadClients: () => Promise<ClientProfile[]>;
  looks: Record<string, AccountLook>;
  onLookChange: (id: string, look: AccountLook) => void;
  language: Lang;
  backupRevision: number;
  /** Reports the current token list up to the parent (tab badge + stats). */
  onTokensChange?: (tokens: ClaudeTokenAccountInfo[]) => void;
}

export function ClaudeTokenPanel({ clients, reloadClients, looks, onLookChange, language, backupRevision, onTokensChange }: Props) {
  const lang = language;
  const [accounts, setAccounts] = useState<ClaudeTokenAccountInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [action, setAction] = useState<DialogAction | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const onTokensRef = useRef(onTokensChange);
  onTokensRef.current = onTokensChange;

  const load = useCallback(async () => {
    try {
      const list = await invokeBackend<ClaudeTokenAccountInfo[]>("list_claude_token_accounts");
      setAccounts(list);
      setError(null);
      onTokensRef.current?.(list);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load, backupRevision]);

  const run = useCallback(async (id: string, fn: () => Promise<unknown>) => {
    setBusyId(id);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyId(null);
    }
  }, [load]);

  const activate = (id: string) => run(id, () => invokeBackend("activate_claude_token_account", { id }));
  const deactivate = () => run("__off__", () => invokeBackend("deactivate_claude_token"));

  const remove = (id: string, name: string) => {
    setAction({
      title: L(lang, `Удалить токен «${name}»?`, `Delete token “${name}”?`),
      confirm: L(lang, "Удалить", "Delete"),
      danger: true,
      run: () => void run(id, () => invokeBackend("delete_claude_token_account", { id })),
    });
  };

  const rename = (id: string, current: string) => {
    setAction({
      title: L(lang, "Переименовать токен", "Rename token"),
      confirm: L(lang, "Сохранить", "Save"),
      field: { label: L(lang, "Имя", "Name"), initial: current },
      run: (name) => { if (name !== current) void run(id, () => invokeBackend("rename_claude_token_account", { id, name })); },
    });
  };

  const copyExport = useCallback(async (id: string) => {
    try {
      const token = await invokeBackend<string>("get_claude_token_secret", { id });
      const isWin = navigator.userAgent.includes("Windows");
      const line = isWin
        ? `set CLAUDE_CODE_OAUTH_TOKEN=${token}`
        : `export CLAUDE_CODE_OAUTH_TOKEN=${token}`;
      await navigator.clipboard.writeText(line);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((c) => (c === id ? null : c)), 1500);
    } catch (e) {
      setError(String(e));
    }
  }, []);

  const search = query.trim().toLocaleLowerCase();
  const filtered = clients.filter(p=>[p.name,p.provider,p.model].join(" ").toLowerCase().includes(search));
  const shown = accounts.filter(({ name, plan_label }) =>
    [name, plan_label, "Claude"].some((value) => value?.toLocaleLowerCase().includes(search))
  );
  const currentProfile = filtered.find(p=>p.id===selectedId)
    ?? (!shown.some(a=>a.id===selectedId) && !shown.some(a=>a.is_active) ? filtered[0] : undefined);
  const current = currentProfile ? undefined : shown.find(({id})=>id===selectedId)
    ?? shown.find(({is_active})=>is_active) ?? shown[0];
  const [adding,setAdding]=useState(false);
  const ru=lang==="ru";
  const formatExpiry = (value: string) => !value || !Number.isFinite(Date.parse(value)) ? "—" : new Date(value).toLocaleDateString(lang === "ru" ? "ru-RU" : "en-GB");
  const addLabel = L(lang, "Добавить токен Claude", "Add Claude token");

  return (
    <div className="workbench">
      <div className="col-list">
        <div className="list-head">
          <div className="list-tools">
            <label className="search"><Search size={14}/>
              <input value={query} onChange={event=>setQuery(event.target.value)}
                placeholder={L(lang,"Название, сервис или модель","Name, service or model")} aria-label={L(lang,"Поиск ключей","Search keys")}/>
              {query && <button className="icon-btn icon-btn--xs" type="button" onClick={()=>setQuery("")}><X size={12}/></button>}
            </label>
            <button type="button" className="chip chip--add" onClick={()=>setAdding(true)}><Plus size={14}/>{L(lang,"Ключ","Key")}</button>
          </div>
        </div>
        <div className="acc-list">
          {loading && <div className="token-empty"><Loader2 size={18} className="spin"/></div>}
          {!loading && !shown.length && !filtered.length && <p className="token-empty">
            {search ? L(lang,"Нет совпадений","No matches") : L(lang,"Добавьте ключ API, токен Claude или локальную модель.","Add an API key, Claude token or local model.")}</p>}
          {filtered.map(p=><AccountRow key={p.id} title={p.name} subtitle={[p.provider,p.model].filter(Boolean).join(" · ")}
            selected={currentProfile?.id===p.id} active={false} ru={ru} onClick={()=>setSelectedId(p.id)}>
            <span className="acc-sub">{p.hasKey?"API":p.provider==="Local"?"Local":p.provider}</span>
          </AccountRow>)}
          {shown.map(account=><AccountRow key={account.id} title={account.name} subtitle={"Claude · "+(account.plan_label||account.token_masked)}
            selected={current?.id===account.id} active={account.is_active} ru={ru} look={looks[account.id]} onClick={()=>setSelectedId(account.id)}>
              <span className="acc-win-r" title={formatExpiry(account.expires_at)}>{!account.expires_at || !Number.isFinite(daysUntil(account.expires_at)) ? "—" : daysUntil(account.expires_at)<0 ? L(lang,"Истёк","Expired") : daysUntil(account.expires_at)+L(lang," дн"," d")}</span>
          </AccountRow>)}
        </div>
      </div>
      <div className="col-detail">
        <ClientProfiles current={currentProfile} ru={ru} adding={adding} onClose={()=>setAdding(false)}
          onClaude={create=>{ setAdding(false); setError(null); if(create)setShowCreate(true);else setShowAdd(true); }}
          reload={async()=>{setQuery(""); const next=await reloadClients(); setSelectedId(next[0]?.id??null);}}/>
        {error && !showAdd && !showCreate && (
          <div className="inline-alert is-danger cli-error" role="alert">
            <AlertTriangle size={16} /><span>{error}</span>
            <button type="button" className="icon-btn icon-btn--sm" aria-label={L(lang, "Закрыть", "Close")} onClick={() => setError(null)}><X size={15} /></button>
          </div>
        )}
        {current ? (
          <div className="detail">
            <section className="dcard" data-tinted={looks[current.id]?.color ? "" : undefined} style={lookStyle(looks[current.id])}>
              <div className="dcard-bar" />
              <div className="dhead">
                <LookButton key={current.id} look={looks[current.id]} ru={lang === "ru"} onChange={next => onLookChange(current.id, next)} />
                <div className="dhead-main">
                  <div className="dhead-eyebrow">{current.is_active ? L(lang, "Активный токен", "Active token") : "Claude · token"}</div>
                  <h2 className="dhead-name cli-token-name">{current.name}</h2>
                  <div className="dhead-email"><KeyRound size={14} /><span>{current.token_masked}</span></div>
                </div>
                <div className="dhead-actions">
                  <button type="button" className={`btn btn--md ${current.is_active ? "btn--ghost" : "btn--primary"}`}
                    disabled={busyId !== null || (!current.is_active && daysUntil(current.expires_at) < 0)}
                    onClick={() => void (current.is_active ? deactivate() : activate(current.id))}>
                    {busyId === current.id || busyId === "__off__"
                      ? <Loader2 className="spin" size={15} />
                      : current.is_active ? <Power size={15} /> : <Zap size={15} />}
                    {current.is_active ? L(lang, "Отключить", "Turn off") : L(lang, "Активировать", "Activate")}
                  </button>
                </div>
              </div>

              <dl className="cli-token-facts">
                {current.plan_label && <div className="meta-row"><dt className="meta-key">{L(lang, "Тариф", "Plan")}</dt><dd className="meta-val">{current.plan_label}</dd></div>}
                <div className="meta-row"><dt className="meta-key">{L(lang, "Действует до", "Expires on")}</dt><dd className="meta-val">{formatExpiry(current.expires_at)}</dd></div>
              </dl>
              <div className="cli-detail-actions">
                <button type="button" className="btn btn--ghost btn--md" onClick={() => void copyExport(current.id)}>
                  {copiedId === current.id ? <Check size={15} /> : <Copy size={15} />}
                  {copiedId === current.id ? L(lang, "Скопировано", "Copied") : L(lang, "Скопировать команду", "Copy command")}
                </button>
                <button type="button" className="icon-btn icon-btn--md" disabled={busyId !== null}
                  aria-label={L(lang, "Переименовать", "Rename")} onClick={() => void rename(current.id, current.name)}><PencilLine size={15} /></button>
                <button type="button" className="icon-btn icon-btn--md cli-delete" disabled={busyId !== null}
                  aria-label={L(lang, "Удалить", "Delete")} onClick={() => remove(current.id, current.name)}><Trash2 size={15} /></button>
              </div>
            </section>
          </div>
        ) : !currentProfile && !loading && (
          <div className="detail"><section className="dcard"><div className="dcard-bar"/><div className="dhead">
            <KeyRound size={25}/><div className="dhead-main">
              <div className="dhead-name">{L(lang,"Ключи","Keys")}</div>
              <p className="token-hint">{L(lang,"API, Claude и локальные модели в одном списке.","API keys, Claude tokens and local models in one list.")}</p>
              <button className="btn btn--primary btn--md" onClick={()=>setAdding(true)}><Plus size={14}/>{L(lang,"Добавить ключ","Add key")}</button>
            </div></div></section></div>
        )}
      </div>

      {action && <ActionDialog action={action} cancel={L(lang, "Отмена", "Cancel")} onClose={() => setAction(null)} />}
      {showAdd && (
        <ModalDialog label={addLabel} onClose={() => setShowAdd(false)}>
          <div className="config-header"><h2>{addLabel}</h2></div>
          <div className="config-body">
            {error && <div className="inline-alert is-danger" role="alert">{error}</div>}
            <AddExistingForm bare lang={lang} onClose={() => setShowAdd(false)} onAdded={() => { setShowAdd(false); void load(); }} onError={setError} />
          </div>
        </ModalDialog>
      )}
      {showCreate && (
        <CreateTokenModal lang={lang} onClose={() => setShowCreate(false)}
          onAdded={() => { setShowCreate(false); void load(); }} onError={setError} />
      )}
    </div>
  );
}

function AddExistingForm({
  lang, onClose, onAdded, onError, bare = false,
}: {
  lang: Lang;
  onClose: () => void;
  onAdded: () => void;
  onError: (e: string) => void;
  /** Drop the outer card styling when embedded inside a modal. */
  bare?: boolean;
}) {
  const [name, setName] = useState("");
  const [token, setToken] = useState("");
  const [plan, setPlan] = useState("");
  const [saving, setSaving] = useState(false);

  const submit = useCallback(async () => {
    if (!name.trim() || !token.trim()) return;
    setSaving(true);
    try {
      await invokeBackend("add_claude_token_account", {
        name: name.trim(),
        token: token.trim(),
        planLabel: plan.trim() || null,
      });
      onAdded();
    } catch (e) {
      onError(String(e));
    } finally {
      setSaving(false);
    }
  }, [name, token, plan, onAdded, onError]);

  return (
    <div style={bare
      ? { display: "flex", flexDirection: "column", gap: 8 }
      : {
          display: "flex", flexDirection: "column", gap: 8, padding: 12,
          border: "1px solid var(--border)", borderRadius: 10, background: "var(--bg-2)",
        }}>
      <div style={{ display: "flex", gap: 8 }}>
        <input className="ui-input" placeholder={L(lang, "Имя (напр. Work)", "Name (e.g. Work)")}
          value={name} onChange={(e) => setName(e.target.value)} style={{ flex: 2 }} />
        <input className="ui-input" placeholder={L(lang, "План (напр. Max)", "Plan (e.g. Max)")}
          value={plan} onChange={(e) => setPlan(e.target.value)} style={{ flex: 1 }} />
      </div>
      <textarea className="ui-input" placeholder={L(lang, "Вставь токен из «claude setup-token» (sk-ant-…)", "Paste the token from “claude setup-token” (sk-ant-…)")}
        value={token} onChange={(e) => setToken(e.target.value)} rows={3}
        style={{ fontFamily: "var(--mono)", fontSize: "calc(12px * var(--fz, 1))", resize: "vertical" }} />
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
        <button type="button" className="chip" onClick={onClose}>{L(lang, "Отмена", "Cancel")}</button>
        <button type="button" className="chip chip--add" disabled={saving || !name.trim() || !token.trim()} onClick={() => void submit()}>
          {saving ? <Loader2 size={13} className="spin" /> : <Plus size={13} />}{" "}
          {bare ? L(lang, "Сохранить токен", "Save token") : L(lang, "Добавить", "Add")}
        </button>
      </div>
    </div>
  );
}

/**
 * "Create token" flow: instead of spawning `claude setup-token` ourselves (which
 * has no TTY in a GUI and was failing), show a short how-to and let the user paste
 * the token the CLI prints. The paste path is the reliable, store-only backend call.
 */
function CreateTokenModal({
  lang, onClose, onAdded, onError,
}: {
  lang: Lang;
  onClose: () => void;
  onAdded: () => void;
  onError: (e: string) => void;
}) {
  const [cmdCopied, setCmdCopied] = useState(false);

  const copyCmd = async () => {
    try {
      await navigator.clipboard.writeText("claude setup-token");
      setCmdCopied(true);
      window.setTimeout(() => setCmdCopied(false), 1500);
    } catch {
      /* clipboard unavailable — the command is shown for manual copy anyway */
    }
  };

  return (
    <ModalDialog label={L(lang, "Создать токен Claude CLI", "Create a Claude CLI token")} onClose={onClose}>
        <div className="config-header">
          <div>
            <h2>{L(lang, "Создать токен Claude CLI", "Create a Claude CLI token")}</h2>
            <p>{L(lang,
              "Сгенерируйте долгоживущий токен командой и вставьте его сюда.",
              "Generate a long-lived token with the CLI, then paste it here.")}</p>
          </div>
          <button type="button" className="icon-btn icon-btn--md" onClick={onClose} title={L(lang, "Закрыть", "Close")}>
            <X size={16} />
          </button>
        </div>
        <div className="config-body">
          <ol className="token-steps">
            <li>
              {L(lang, "Откройте терминал и выполните:", "Open a terminal and run:")}
              <div className="token-cmd">
                <code>claude setup-token</code>
                <button type="button" className="icon-btn icon-btn--xs" onClick={() => void copyCmd()} title={L(lang, "Копировать", "Copy")}>
                  {cmdCopied ? <Check size={13} /> : <Copy size={13} />}
                </button>
              </div>
            </li>
            <li>{L(lang, "Войдите в аккаунт Claude (нужен Pro или Max).", "Sign in to Claude (Pro or Max required).")}</li>
            <li>{L(lang, "Скопируйте выданный токен (начинается с sk-ant-).", "Copy the token it prints (starts with sk-ant-).")}</li>
            <li>{L(lang, "Вставьте его ниже и задайте имя.", "Paste it below and give it a name.")}</li>
          </ol>
          <AddExistingForm lang={lang} bare onClose={onClose} onAdded={onAdded} onError={onError} />
        </div>
    </ModalDialog>
  );
}
