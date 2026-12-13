import { useProviderUsage, type NativeLimit } from "../hooks/useProviderUsage";
import type { ClientProfile } from "./ClientProfiles";
import { AccountCard, AccountRow, AccountToolbar } from "./AccountLayout";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ModalDialog, ActionDialog, type DialogAction } from "./ModalDialog";
import {
  Boxes,
  Check,
  Clock,
  Coins,
  Crown,
  Minus,
  Loader2,
  PencilLine,
  Plus,
  RefreshCcw,
  Trash2,

  X,
  Zap,
} from "lucide-react";
import { invokeBackend, isTauriRuntime } from "../lib/platform";
import { type AccountLook } from "../lib/accountLooks";
import { LookPicker } from "./AccountLookPicker";
import type { ZcodeAccountInfo, ZcodeEntitlement } from "../types";

const LIVE_ZCODE = "zcode:current";
type LinkedLogin = { email?:string; native?:NativeLimit[]; id: string; integration: string; name: string; saved: boolean;
  available: boolean; is_active: boolean; last_active: number | null };
type OtherRow = ZcodeAccountInfo & { link?: LinkedLogin };
function clientName(a: LinkedLogin) {
  if (!a.id.startsWith("oc:")) return a.integration;
  return a.integration.toLowerCase() === "opencode" ? "OpenCode" : "OpenCode · " + a.integration;
}
function loginLabel(a: LinkedLogin) {
  const title = clientName(a);
  return a.name.toLowerCase() === a.integration.toLowerCase() ? title : title + " · " + a.name;
}

const ru_en = (ru: boolean, r: string, e: string) => (ru ? r : e);

function formatDate(iso: string, ru: boolean): string {
  const at = new Date(iso).getTime();
  if (!Number.isFinite(at)) return "—";
  return new Date(at).toLocaleDateString(ru ? "ru-RU" : "en-GB");
}


/** 53 564 538 -> "53.5M". Token grants run to nine digits; raw numbers are noise. */
function formatUnits(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1) + "M";
  if (value >= 1_000) return Math.round(value / 1_000) + "K";
  return String(value);
}

function formatEndsAt(endsAt: number | null | undefined, ru: boolean): string {
  if (!endsAt) return ru ? "без срока" : "no end date";
  const at = endsAt * 1000;
  // Absolute first, because "4 days left" alone is unactionable, and with the
  // hour because these plans expire at a specific time of day.
  const stamp = new Date(at).toLocaleString(ru ? "ru-RU" : "en-GB", {
    day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit",
  });
  const left = at - Date.now();
  if (left < 0) return ru ? `истёк ${stamp}` : `ended ${stamp}`;
  const days = Math.floor(left / 86_400_000);
  const hours = Math.floor((left % 86_400_000) / 3_600_000);
  const rest = days > 0
    ? (ru ? `${days} дн ${hours} ч` : `${days}d ${hours}h`)
    : (ru ? `${hours} ч` : `${hours}h`);
  return ru ? `${stamp} · осталось ${rest}` : `${stamp} · ${rest} left`;
}

/**
 * A paid Coding Plan wears the same glacier crown as a Codex Plus; the free
 * Start Plan and a bare account wear nothing, exactly like a Free Codex one.
 *
 * ponytail: the crown is on/off, not per tier. Lite/Pro/Max is shown only by a
 * z.ai-hosted webview, so no local file distinguishes them — inventing a
 * distinction here is how a free account ended up wearing "Lite".
 */
function zcodeTierName(entitlement: ZcodeEntitlement | undefined): "plus" | undefined {
  return entitlement === "coding" ? "plus" : undefined;
}

function planName(entitlement: ZcodeEntitlement | undefined, ru: boolean): string {
  if (entitlement === "coding") return "Coding Plan";
  if (entitlement === "start") return ru ? "Start Plan (бесплатный)" : "Start Plan (free)";
  return ru ? "без плана" : "no plan";
}

function ZcodeMark({ entitlement, size = 13 }: { entitlement: ZcodeEntitlement | undefined; size?: number }) {
  if (entitlement !== "coding") return null;
  return (
    <span className="acc-mark" style={{ color: "var(--tier-plus)" }} title="Z.ai Coding Plan">
      <Crown size={size} />
    </span>
  );
}

export function ZcodePanel({
  clients, openKeys, draftName, setDraftName,
  language,
  onAccountsChange,
  onLinksChange,
  backupRevision,
  looks,
  onLookChange,
}: {
  draftName:string; setDraftName:(value:string)=>void;
  clients: ClientProfile[]; openKeys:()=>void;
  language: "ru" | "en";
  backupRevision: number;
  onLinksChange: (rows: {is_active:boolean}[]) => void;
  onAccountsChange?: (accounts: ZcodeAccountInfo[]) => void;
  /** Shared with the Codex and Claude lists so one store owns every mark. */
  looks: Record<string, AccountLook>;
  onLookChange: (accountId: string, next: AccountLook) => void;
}) {
  const ru = language === "ru";
  const [items, setItems] = useState<ZcodeAccountInfo[]>([]);
  const [links, setLinks] = useState<LinkedLogin[]>([]);
  const [liveZcode, setLiveZcode] = useState(false);
  const [filter, setFilter] = useState<"all"|"ready"|"limit"|"error">("all");
  const [adding, setAdding] = useState(false);
  const loadSeq = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<DialogAction | null>(null);
  const [notice, setNotice] = useState<string | null>(null);


  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!menu || !element) return;
    const place = () => {
      const { width, height } = element.getBoundingClientRect();
      element.style.left = `${Math.max(8, Math.min(menu.x, innerWidth - width - 8))}px`;
      element.style.top = `${Math.max(8, Math.min(menu.y, innerHeight - height - 8))}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [menu]);
  useEffect(() => {
    if (!menu) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(null);
    };
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [menu]);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const nameInputRef = useRef<HTMLInputElement>(null);
  const cancelNameRef = useRef(false);

  const load = useCallback(async () => {
    const request = ++loadSeq.current;
    try {
      const [list, detected, hasLogin] = await Promise.all([
        invokeBackend<ZcodeAccountInfo[]>("list_zcode_accounts"),
        isTauriRuntime() ? invokeBackend<LinkedLogin[]>("list_linked_accounts").catch(() => null) : [],
        isTauriRuntime() ? invokeBackend<boolean>("has_zcode_login").catch(() => false) : false,
      ]);
      if (request !== loadSeq.current) return false;
      setItems(list);
      setLiveZcode(hasLogin);
      onAccountsChange?.(list);
      setLinks(previous=>(detected??[]).map(row=>({...row,
        native:row.is_active?previous.find(p=>p.id===row.id && p.is_active)?.native:undefined
      })));
      const go=detected?.find(row=>row.is_active && row.integration==="opencode" && row.id.startsWith("oc:"));
      if(go && isTauriRuntime()){
        void invokeBackend<NativeLimit[]>("native_opencode_limits",{id:go.id}).then(native=>{
          if(request!==loadSeq.current)return;
          setLinks(list=>list.map(row=>row.id===go.id && row.is_active?{...row,native}:row));
        }).catch(()=>{
          if(request===loadSeq.current)setLinks(list=>list.map(row=>row.id===go.id?{...row,native:[]}:row));
        });
      }
      onLinksChange([
        ...(detected ?? []),
        ...(hasLogin && !list.some(a=>a.is_active) ? [{is_active:true}] : []),
      ]);
      setError(detected ? null : ru_en(ru, "Не удалось прочитать входы OpenCode", "Could not read OpenCode sign-ins"));
      return true;
    } catch (e) {
      if (request === loadSeq.current) setError(String(e));
      return false;
    }
  }, [onAccountsChange, onLinksChange, ru]);

  useEffect(() => {
    void load();
    const refresh = () => { if (!document.hidden) void load(); };
    const focusSearch = (event: KeyboardEvent) => {
      if (event.key === "/" && !event.ctrlKey && !event.altKey && !event.metaKey &&
        !(event.target instanceof HTMLInputElement) && !document.querySelector("dialog[open]")) {
        event.preventDefault(); searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", focusSearch);
    window.addEventListener("focus", refresh);
    return () => {
      ++loadSeq.current;
      window.removeEventListener("focus", refresh);
      window.removeEventListener("keydown", focusSearch);
    };
  }, [load, backupRevision]);

  const run = async (key: string, f: () => Promise<unknown>) => {
    setBusy(key);
    setNotice(null);
    setError(null);
    try {
      await f();
      return await load();
    } catch (e) {
      // The store may have committed even if the new application did not start.
      await load();
      setError(String(e).replace(/^Error: /, ""));
      return false;
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const activate = async (id: string) => {
    setSelectedId(id);
    let started = false;
    const ok = await run(id, async () => {
      started = await invokeBackend<boolean>("activate_zcode_account", { id });
    });
    if (ok) setNotice(started
      ? ru_en(ru, "Профиль выбран, ZCode запущен.", "Profile selected and ZCode started.")
      : ru_en(ru, "Профиль выбран. Запусти ZCode вручную.", "Profile selected. Start ZCode manually."));
  };

  const search = query.trim().toLocaleLowerCase();
  const newZcode = liveZcode && !items.some(a => a.is_active);
  const all: OtherRow[] = [...items, ...links.map(link => ({
    id:link.id,name:link.name,is_active:link.is_active,plan:null,created_at:"",entitlement:"none" as const,link
  }))];
  if (newZcode) all.unshift({
    id:LIVE_ZCODE,name:"ZCode",is_active:true,plan:null,created_at:"",entitlement:"none",
    link:{id:LIVE_ZCODE,name:"ZCode",integration:"ZCode",is_active:true,saved:false,available:true,last_active:null}
  });
  const usage=useProviderUsage(ru,clients,openKeys,setAction,backupRevision);
  const shown = all.filter(a => {
    if(filter!=="all" && usage.status(a)!==filter)return false;
    return [a.name,usage.email(a), a.link ? clientName(a.link) : "Z.ai ZCode"].some(v => v.toLocaleLowerCase().includes(search));
  }).sort((a,b) => Number(b.is_active)-Number(a.is_active));
  const saveLink = async (item:LinkedLogin, save:boolean) => {
    if (await run(item.id, () => invokeBackend("set_account_link", {id:item.id,save}))) {
      setSelectedId(item.id); setAdding(false); setFilter("all"); setQuery("");
    }
  };
  const stateLabel = (item:LinkedLogin) => item.is_active ? ru_en(ru,"Активен","Active")
    : !item.available ? ru_en(ru,"Вход не найден","Sign-in missing")
    : item.last_active ? ru_en(ru,"Был активен","Previously active")
    : ru_en(ru,"Доступен","Available");
  const selected = shown.find((a) => a.id === selectedId) ?? shown.find((a) => a.is_active) ?? shown[0] ?? null;

  useEffect(() => {
    setNameDraft(selected?.name ?? "");
    setEditingName(false);
  }, [selected?.id, selected?.name]);

  useEffect(() => {
    if (editingName) {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    }
  }, [editingName]);

  const commitName = () => {
    setEditingName(false);
    if (!selected) return;
    if (cancelNameRef.current) {
      cancelNameRef.current = false;
      setNameDraft(selected.name);
      return;
    }
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === selected.name) {
      setNameDraft(selected.name);
      return;
    }
    void run(selected.id, () => invokeBackend("rename_zcode_account", { id: selected.id, name: trimmed }));
  };

  const remove = (account: ZcodeAccountInfo) => {
    setAction({
      title: ru_en(ru, `Удалить «${account.name}»?`, `Delete “${account.name}”?`),
      confirm: ru_en(ru, "Удалить", "Delete"),
      danger: true,
      run: () => void run(account.id, () => invokeBackend("delete_zcode_account", { id: account.id })),
    });
  };

  const capture = async () => {
    const name = draftName.trim();
    if (!name) return;
    const ok = await run("capture", () => invokeBackend("capture_zcode_account", { name }));
    if (ok) {
      setDraftName("");
      setAdding(false); setFilter("all"); setQuery(""); setSelectedId(null);
    }
  };

  const menuTarget = menu ? items.find((a) => a.id === menu.id) ?? null : null;

  return (
    <div className="workbench">
      {usage.modal}
      {menuTarget && menu && (
        <>
          <div className="ctx-scrim" onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }} />
          <div
            className="ctx"
            ref={menuRef}
            role="menu"
            style={{ maxHeight: "calc(100vh - 16px)", overflowY: "auto" }}
          >
            <div className="ctx-head">{menuTarget.name}</div>
            <button
              type="button"
              className="ctx-item"
              role="menuitem"
              disabled={menuTarget.is_active || busy !== null}
              onClick={() => {
                setMenu(null);
                void activate(menuTarget.id);
              }}
            >
              <Zap size={14} /> {menuTarget.is_active ? ru_en(ru, "Активен", "Active") : ru_en(ru, "Переключить", "Switch")}
            </button>
            <button type="button" className="ctx-item" role="menuitem" onClick={() => { setMenu(null); setSelectedId(menuTarget.id); setEditingName(true); }}>
              <PencilLine size={14} /> {ru_en(ru, "Переименовать", "Rename")}
            </button>
            <button
              type="button"
              className="ctx-item"
              role="menuitem"
              disabled={busy !== null}
              onClick={() => {
                setMenu(null);
                void run(menuTarget.id, () => invokeBackend("capture_zcode_account", { name: `${menuTarget.name} ${new Date().toLocaleTimeString(ru ? "ru-RU" : "en-GB", { hour: "2-digit", minute: "2-digit" })}` }));
              }}
              title={ru_en(ru, "Сохранить текущий вход ZCode как новый снимок", "Save the current ZCode sign-in as a new snapshot")}
            >
              <Plus size={14} /> {ru_en(ru, "Снять текущий вход", "Capture current sign-in")}
            </button>
            <div className="ctx-sep" />
            <button type="button" className="ctx-item" role="menuitem" onClick={() => { setMenu(null); void load(); }}>
              <RefreshCcw size={14} /> {ru_en(ru, "Обновить", "Refresh")}
            </button>
            <div className="ctx-sep" />
            <LookPicker
              look={looks[menuTarget.id]}
              ru={ru}
              onChange={(next) => onLookChange(menuTarget.id, next)}
            />
            <div className="ctx-sep" />
            <button
              type="button"
              className="ctx-item ctx-item--danger"
              role="menuitem"
              onClick={() => {
                setMenu(null);
                remove(menuTarget);
              }}
            >
              <Trash2 size={14} /> {ru_en(ru, "Удалить", "Delete")}
            </button>
          </div>
        </>
      )}
      {/* Left column: snapshot list */}
      <div className="col-list">
        <div className="list-head">
          <AccountToolbar ru={ru} inputRef={searchRef} placeholder={ru_en(ru, "Имя или почта", "Name or email")}
            query={query} onQuery={setQuery} onRefresh={()=>{void load();void usage.refresh(all)}} disabled={!!busy}
            onAdd={()=>setAdding(true)}
            addTitle={ru_en(ru,"Добавить текущий аккаунт","Add current account")}
            filters={[
              {id:"all",label:ru_en(ru,"Все","All")},
              {id:"ready",label:ru_en(ru,"Готов","Ready"),dot:"var(--ok)"},
              {id:"limit",label:ru_en(ru,"Лимит","Limit"),dot:"var(--warn)"},
              {id:"error",label:ru_en(ru,"Сбой","Error"),dot:"var(--bad)"},
            ]} filter={filter} onFilter={setFilter}>
            {usage.warm(all,true)}
          </AccountToolbar>
          {draftName.trim() && <button className="account-draft" onClick={()=>setAdding(true)}>
            <PencilLine size={14}/><span className="account-draft-text"><strong>ZCode · {draftName}</strong>
              <small>{ru_en(ru,"Добавление не завершено","Unfinished account")}</small></span>
            <span className="account-draft-action">{ru_en(ru,"Продолжить","Resume")}</span>
          </button>}
          {adding && <ModalDialog account label={ru_en(ru,"Добавить аккаунт","Add account")} onClose={()=>setAdding(false)}>
            <div className="config-header">
              <div><h2>{ru_en(ru,"Добавить аккаунт","Add account")}</h2>
                <p>{ru_en(ru,"Выберите текущий вход на этом компьютере.","Choose a sign-in on this computer.")}</p>
              </div>
              <button type="button" className="icon-btn icon-btn--md" onClick={()=>setAdding(false)}
                title={draftName.trim()?ru_en(ru,"Свернуть","Minimize"):ru_en(ru,"Закрыть","Close")}>
                {draftName.trim()?<Minus size={16}/>:<X size={16}/>}
              </button>
            </div>
            <div className="config-body">
              {newZcode && <form className="profile-form" onSubmit={e=>{e.preventDefault();if(!busy)void capture()}}>
                <label>{ru_en(ru,"Имя аккаунта ZCode","ZCode account name")}
                  <input className="ui-input" value={draftName} onChange={e=>setDraftName(e.target.value)} placeholder="ZCode" maxLength={160}/>
                </label>
                <button className="btn btn--primary btn--md" disabled={!draftName.trim()||!!busy}>
                  <Plus size={14}/>{ru_en(ru,"Добавить текущий ZCode","Add current ZCode")}
                </button>
              </form>}
              {links.filter(a=>a.available && !a.saved).map(a=><button type="button" key={a.id}
                className="btn btn--ghost btn--md native-choice" disabled={!!busy} onClick={()=>void saveLink(a,true)}>
                <Plus size={14}/>{loginLabel(a)}{a.is_active&&<Check size={14}/>}
              </button>)}
              {!newZcode && <p className="setting-hint">{liveZcode?ru_en(ru,"Текущий ZCode уже добавлен","Current ZCode already saved"):ru_en(ru,"Войдите в ZCode для добавления","Sign in to ZCode to add it")}</p>}
              {links.every(a=>a.saved||!a.available)&&<p className="setting-hint">{ru_en(ru,"Нет новых входов OpenCode","No new OpenCode sign-ins")}</p>}
              {error&&<p role="alert" className="banner banner--warn">{error}</p>}
            </div>
            <div className="add-account-actions"><div className="modal-footer add-account-footer">
              {draftName.trim()&&<button className="btn btn--ghost btn--md discard-draft" disabled={!!busy} onClick={()=>setDraftName("")}>{ru_en(ru,"Удалить черновик","Discard draft")}</button>}
              <button className="btn btn--ghost btn--md" disabled={!!busy} onClick={()=>void load()}><RefreshCcw size={14}/>{ru_en(ru,"Обновить","Refresh")}</button>
              <button className="btn btn--ghost btn--md" onClick={()=>setAdding(false)}>{draftName.trim()?ru_en(ru,"Свернуть","Minimize"):ru_en(ru,"Закрыть","Close")}</button>
            </div></div>
          </ModalDialog>}
        </div>

        <div className="acc-list">
          {error && !selected && (
            <div className="zcode-list-copy is-error" role="alert">
              {error}
            </div>
          )}
          {shown.length === 0 ? (
            <div className="token-empty">{all.length ? ru_en(ru,"Нет совпадений","No matches") :
              ru_en(ru,"Войдите в ZCode или OpenCode, затем обновите список.","Sign in to ZCode or OpenCode, then refresh.")}</div>
          ) : (
            shown.map((a) => {
              const unsaved = !!a.link && !a.link.saved;

              const source = a.link ? clientName(a.link) : "ZCode";
              const subtitle = a.id === LIVE_ZCODE ? ru_en(ru,"Текущий вход","Current sign-in")
                : a.link ? (a.id.startsWith("env:") ? ru_en(ru,"Ключ окружения","Environment key") : source)
                : source + " · " + planName(a.entitlement, ru);
              return (
                <AccountRow key={a.id} title={a.name} subtitle={usage.email(a)||subtitle}
                  ru={ru} selected={a.id === selected?.id} active={a.is_active}
                  unsaved={unsaved} look={looks[a.id]} tier={zcodeTierName(a.entitlement)}
                  paid={a.entitlement === "coding"}
                  className={[a.entitlement !== "coding" && "is-free", usage.status(a)==="error" && "is-dead", usage.status(a)==="limit" && "is-exhausted"].filter(Boolean).join(" ")}
                  badges={<><ZcodeMark entitlement={a.entitlement}/>{unsaved && !!a.link?.native?.length && <Plus size={12} aria-label={ru_en(ru,"Не добавлен","Not added")}/>}</>}
                  onClick={()=>setSelectedId(a.id)}
                  onContextMenu={a.link ? undefined : event => {
                    event.preventDefault();
                    setSelectedId(a.id);
                    setMenu({ id:a.id, x:event.clientX, y:event.clientY });
                  }}>
                  {unsaved && !a.link?.native?.length ? <span className="unsaved-label"><Plus size={12}/>{ru_en(ru,"Не добавлен","Not added")}</span>
                    : usage.limits(a,true)}
                </AccountRow>
              );
            })
          )}
        </div>
      </div>

      {/* Right column: detail card */}
      <div className="col-detail">
        {selected?.link ? (
          <AccountCard key={selected.id} active={selected.is_active} ru={ru}
            provider={clientName(selected.link)} unsaved={!selected.link.saved}
            look={looks[selected.id]} onLookChange={selected.id === LIVE_ZCODE ? undefined : next=>onLookChange(selected.id,next)}
            name={<span className="dhead-name-row"><span className="native-name">{selected.name}</span></span>}
            subtitle={usage.subtitle(selected,clientName(selected.link))}
            tags={<span className={"tag " + (selected.link.saved ? "tag--neutral" : "tag--amber")}>
              {selected.link.saved ? ru_en(ru,"В списке","Saved") : ru_en(ru,"Не добавлен","Not added")}
            </span>}
            actions={<>
                {!selected.link.saved ? <button className="btn btn--primary btn--md" disabled={!!busy}
                  onClick={()=>{ if(selected.id===LIVE_ZCODE) { setAdding(true); } else void saveLink(selected.link!,true); }}><Plus size={14}/>{selected.is_active ? ru_en(ru,"Добавить текущий","Add current account") : ru_en(ru,"Добавить","Add account")}</button>
                  : !selected.is_active && selected.link.available && selected.id.startsWith("oc:") &&
                    <button className="btn btn--primary btn--md" disabled={!!busy} onClick={()=>void run(selected.id,()=>invokeBackend("switch_opencode_login",{id:selected.id}))}><Zap size={14}/>{ru_en(ru,"Переключить","Switch")}</button>}
            </>}
            banners={<>
            {error && <div role="alert" className="banner banner--warn">{error}</div>}
            </>}
            details={<>
              <div className="sec-label"><span className="sec-label-txt"><span className="sec-label-mark">//</span>{ru_en(ru,"Параметры","Details")}</span><span className="sec-label-rule"/></div>
              <div className="meta">
                <div className="meta-row"><span className="meta-key">{ru_en(ru,"Статус","Status")}</span><span className="meta-val">{stateLabel(selected.link)}</span></div>
                <div className="meta-row"><span className="meta-key">{ru_en(ru,"Сервис","Service")}</span><span className="meta-val">{selected.link.integration}</span></div>
              </div>
              {usage.details(selected)}
            </>}
            footer={<>
              <button className="btn btn--ghost btn--md" onClick={()=>{void load();void usage.refresh([selected])}}><RefreshCcw size={14}/>{ru_en(ru,"Обновить","Refresh")}</button>
              {usage.warm([selected])}
              <span className="dfoot-spacer"/>
              {selected.link.saved && <button className="btn btn--ghost btn--md" disabled={!!busy} onClick={()=>setAction({
                title:ru_en(ru,"Убрать из Switcher?","Remove from Switcher?"),confirm:ru_en(ru,"Убрать","Remove"),danger:true,
                run:()=>void saveLink(selected.link!,false)})}><Trash2 size={14}/>{ru_en(ru,"Убрать","Remove")}</button>}
            </>}>
                <div className="sec-label"><span className="sec-label-txt"><span className="sec-label-mark">//</span>{ru_en(ru,"Лимиты использования","Usage limits")}</span><span className="sec-label-rule"/></div>
              {usage.limits(selected)}
              {selected.link.native?.length ? null : selected.id===LIVE_ZCODE
                ? <p className="token-hint">{ru_en(ru,"Добавьте текущий вход перед переключением.","Save this sign-in before switching.")}</p>
                :
                <p className="token-hint">{selected.id.startsWith("oc:") ? ru_en(ru,"Вход хранится в OpenCode. Switcher сохраняет только ссылку на него.","OpenCode manages this sign-in. Switcher saves only a reference.") : ru_en(ru,"Ключ доступен через окружение. Текущий вход клиента не подтверждён.","Key available in the environment. Client sign-in unconfirmed.")}</p>
              }
          </AccountCard>
        ) : !selected ? (

          <div className="detail-empty">
            <div style={{ textAlign: "center" }}>
              <Boxes size={32} style={{ opacity: 0.4, marginBottom: 10 }} />
              <div>
                {ru_en(
                  ru,
                  "Выберите аккаунт или добавьте текущий вход",
                  "Select an account or add your current sign-in"
                )}
              </div>
            </div>
          </div>
        ) : (
          <AccountCard key={selected.id} active={selected.is_active} ru={ru} provider="ZCode"
            look={looks[selected.id]} onLookChange={next=>onLookChange(selected.id,next)}
            name={<span className="dhead-name-row">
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
                      <>
                        <button type="button" className="dhead-name-btn" onClick={() => setEditingName(true)} title={ru_en(ru, "Переименовать", "Rename")}>
                          <span data-paid={selected.entitlement==="coding" || undefined}>{selected.name}</span>
                          <PencilLine size={15} className="edit-pencil" />
                        </button>
                      </>
                    )}
            </span>}
            subtitle={usage.subtitle(selected,"Z.ai / ZCode")}
            tags={<span className={"tag " + (selected.entitlement==="coding" ? "tag--plan-native" : "tag--neutral")}>
              <ZcodeMark entitlement={selected.entitlement}/> {planName(selected.entitlement,ru)}
            </span>}
            actions={<>
                  {!selected.is_active && (
                    <button
                      type="button"
                      className="btn btn--primary btn--md"
                      disabled={busy !== null}
                      onClick={() => void activate(selected.id)}
                    >
                      {busy === selected.id ? <Loader2 size={15} className="spin" /> : <Zap size={15} />}
                      {busy === selected.id ? ru_en(ru, "Переключение…", "Switching…") : ru_en(ru, "Переключить", "Switch")}
                    </button>
                  )}
            </>}
            banners={<>
              {error && (
                <div className="banner banner--bad" role="alert">
                  <X size={17} />
                  <div className="banner-txt">{error}</div>
                </div>
              )}
              {notice && !error && (
                <div className="banner zcode-notice" role="status">
                  <Check size={17} />
                  <div className="banner-txt">{notice}</div>
                </div>
              )}
            </>}
            details={<>
                  <div className="sec-label">
                    <span className="sec-label-txt"><span className="sec-label-mark">//</span>{ru_en(ru, "Параметры", "Details")}</span>
                    <span className="sec-label-rule" />
                  </div>
                  <div className="meta">
                    <div className="meta-row">
                      <span className="meta-key">{ru_en(ru, "Статус", "Status")}</span>
                      <span className="meta-val" style={{ color: selected.is_active ? "var(--accent)" : undefined }}>
                        {selected.is_active ? ru_en(ru, "активен", "active") : ru_en(ru, "припаркован", "parked")}
                      </span>
                    </div>
                    <div className="meta-row">
                      <span className="meta-key">{ru_en(ru, "Снимок создан", "Captured")}</span>
                      <span className="meta-val">{formatDate(selected.created_at, ru)}</span>
                    </div>
                  </div>
              {usage.details(selected)}
            </>}
            footer={<>
                <button type="button" className="btn btn--ghost btn--md" disabled={busy !== null} onClick={() => {void load();void usage.refresh([selected])}}>
                  <RefreshCcw size={14} /> {ru_en(ru, "Обновить", "Refresh")}
                </button>
                {usage.warm([selected])}
              <span className="dfoot-spacer" />
                <button
                  type="button"
                  className="icon-btn icon-btn--md"
                  title={ru_en(ru, "Удалить", "Delete")}
                  disabled={busy !== null}
                  onClick={() => remove(selected)}
                >
                  <Trash2 size={16} />
                </button>
            </>}>
                  <div className="sec-label">
                    <span className="sec-label-txt"><span className="sec-label-mark">//</span>{ru_en(ru, "Лимиты использования", "Usage limits")}</span>
                    <span className="sec-label-rule" />
                  </div>
                  {usage.limits(selected)}
                  <div className="limit-block">
                    {selected.plan?.plans?.length || selected.plan?.balances?.length ? (
                      <>
                      {selected.plan.plans.map((plan) => (
                        <div className="limit-item" key={plan.name + String(plan.ends_at)}>
                          <div className="limit-top">
                            <span className="limit-label">{plan.name}</span>
                            <span className="limit-pct" style={{ color: plan.status === "active" ? "var(--ok)" : "var(--text-3)" }}>
                              {plan.status === "active" ? ru_en(ru, "активна", "active") : plan.status}
                            </span>
                          </div>
                          <div className="limit-eta">
                            <Clock size={12} /> {formatEndsAt(plan.ends_at, ru)}
                          </div>
                        </div>
                      ))}
                      {selected.plan.balances.map((balance) => {
                        const left = balance.remaining_units ?? (balance.total_units!=null && balance.used_units!=null ? balance.total_units-balance.used_units : null);
                        return (
                          <div className="limit-item" key={balance.show_name + String(balance.total_units)}>
                            <div className="limit-top">
                              <span className="limit-label">{balance.show_name}</span>
                              <span className="limit-pct">
                                {formatUnits(left)}
                              </span>
                            </div>
                            <div className="limit-eta">
                              <Coins size={12} /> {formatUnits(left)} / {formatUnits(balance.total_units)}
                            </div>
                          </div>
                        );
                      })}
                      </>
                    ) : (
                      null
                    )}
                  </div>
          </AccountCard>
        )}
      </div>
      {action && <ActionDialog action={action} cancel={ru_en(ru, "Отмена", "Cancel")} onClose={() => setAction(null)} />}
    </div>
  );
}
