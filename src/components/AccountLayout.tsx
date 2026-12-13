import type { CSSProperties, MouseEvent, ReactNode, Ref } from "react";
import { Check, Loader2, Plus, RefreshCcw, Search, X } from "lucide-react";
import { type AccountLook, colorHex } from "../lib/accountLooks";
import { LookButton, ProfileMark } from "./AccountLookPicker";

type Appearance = { look?: AccountLook; ru: boolean; active: boolean; unsaved?: boolean; muted?: boolean };

export function AccountRow({ title, subtitle, badges, extra, children, selected, active, ru,
  tier, paid, look, unsaved, muted, className = "", onClick, onContextMenu }: Appearance & {
  title: string; subtitle?: string; badges?: ReactNode; extra?: ReactNode; children?: ReactNode;
  selected: boolean; tier?: string; paid?: boolean; className?: string;
  onClick: () => void; onContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const tint = muted ? undefined : colorHex(look?.color);
  return (
    <button type="button" className={["acc-row", selected && "is-selected", active && "is-active-acc",
      unsaved && "is-unsaved", className].filter(Boolean).join(" ")}
      title={title} data-tier={tier}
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
      <ProfileMark look={look} />
      <span className="acc-main">
        <span className="acc-top">
          <span className="acc-name" data-paid={paid || undefined}>{title}</span>
          {badges}
          {active && <span className="acc-active-tag" title={ru ? "Активный аккаунт" : "Active account"}>
            <Check size={12} aria-hidden="true"/><span>{ru ? "активен" : "active"}</span>
          </span>}
        </span>
        {subtitle && <span className="acc-sub">{subtitle}</span>}
        {extra && <span className="acc-extra">{extra}</span>}
      </span>
      {children && <span className="acc-right">{children}</span>}
    </button>
  );
}

export function AccountCard({ active, ru, look, onLookChange, provider, name, subtitle,
  tags, actions, banners, children, details, footer, unsaved, muted, className = "" }: Appearance & {
  onLookChange?: (next: AccountLook) => void; provider: string; name: ReactNode; subtitle?: ReactNode;
  tags?: ReactNode; actions?: ReactNode; banners?: ReactNode; children: ReactNode;
  details: ReactNode; footer: ReactNode; className?: string;
}) {
  const tint = muted ? undefined : colorHex(look?.color);
  return (
    <div className="detail">
      <div className={["dcard", unsaved && "is-unsaved", className].filter(Boolean).join(" ")}
        data-tinted={tint ? "" : undefined} style={tint ? ({ "--tint": tint } as CSSProperties) : undefined}>
        <div className="dcard-bar" />
        <div className="dhead">
          {onLookChange && <LookButton look={look} ru={ru} onChange={onLookChange} />}
          <div className="dhead-main">
            <div className="dhead-eyebrow">{active
              ? <><Check size={12} />{ru ? "Текущий аккаунт" : "Current account"}</> : provider}</div>
            <div className="dhead-name">{name}</div>
            {subtitle && <div className="dhead-email">{subtitle}</div>}
            {tags && <div className="dhead-tags">{tags}</div>}
          </div>
          <div className="dhead-actions">{actions}</div>
        </div>
        {banners}
        <div className="dbody">
          <div className="dbody-col">{children}</div>
          <div className="dbody-col">{details}</div>
        </div>
        <div className="dfoot">{footer}</div>
      </div>
    </div>
  );
}

export function AccountToolbar<K extends string>({ ru, inputRef, placeholder, query, onQuery,
  filters, filter, onFilter, onRefresh, refreshing, disabled, onAdd, adding, addTitle, progress, children }: {
  ru: boolean; inputRef: Ref<HTMLInputElement>; placeholder: string; query: string; onQuery: (v:string) => void;
  filters: {id:K;label:string;dot?:string}[]; filter: K; onFilter: (id:K) => void;
  onRefresh: () => void; refreshing?: boolean; disabled?: boolean;
  onAdd?: () => void; adding?: boolean; addTitle: string; progress?: ReactNode; children?: ReactNode;
}) {
  return <>
    <div className="list-tools">
      <div className="search">
        <Search size={14} />
        <input ref={inputRef} placeholder={placeholder} aria-label={placeholder} value={query} onChange={e=>onQuery(e.target.value)}/>
        {progress}
        {query ? <button type="button" className="icon-btn icon-btn--xs" aria-label={ru?"Очистить":"Clear"} onClick={()=>onQuery("")}><X size={12}/></button> : <kbd>/</kbd>}
      </div>
      <button type="button" className="icon-btn icon-btn--sm" disabled={disabled || refreshing}
        title={ru?"Обновить все":"Refresh all"} onClick={onRefresh}>
        {refreshing ? <Loader2 size={14} className="spin"/> : <RefreshCcw size={14}/>}
      </button>
      {children}
      {onAdd && <button type="button" className={"chip chip--add"+(adding?" is-active":"")} onClick={onAdd} title={addTitle}>
        {adding ? <X size={12}/> : <Plus size={12}/>} {ru?"аккаунт":"account"}
      </button>}
    </div>
    <div className="filters status-tabs">
      {filters.map(f=><button type="button" key={f.id} className={"chip"+(filter===f.id?" is-active":"")}
        aria-pressed={filter===f.id} onClick={()=>onFilter(f.id)}>
        {f.dot && <span className="chip-dot" style={{background:f.dot}}/>}{f.label}
      </button>)}
    </div>
  </>;
}
