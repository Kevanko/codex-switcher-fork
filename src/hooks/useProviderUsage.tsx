import { WebmailButton } from "../components/WebmailButton";
import { useEffect, useRef, useState } from "react";
import { Copy, Eye, EyeOff, Flame, Loader2, PencilLine, UserRound } from "lucide-react";
import { invokeBackend, isTauriRuntime } from "../lib/platform";
import { getMeterTone, shortCountdown, WarmMark } from "../lib/accountPresentation";
import type { ZcodeAccountInfo } from "../types";
import { ModalDialog, type DialogAction } from "../components/ModalDialog";
import type { ClientProfile } from "../components/ClientProfiles";
import { useAccountClock } from "./useAccountClock";

type Row=ZcodeAccountInfo & {link?:{email?:string;native?:NativeLimit[];saved:boolean;integration:string;available:boolean}};
export type NativeLimit={name:string;left:number|null;reset?:number|null};
type Limit=NativeLimit;
type Details={email:string;keyId:string;rows?:Limit[];checked?:number};
const saved=(a:Row)=>!a.link || a.link.saved;
const service=(a:Row)=>!a.link?"Z.ai Coding":a.id.startsWith("oc:") && /^(opencode|opencode-go|go)$/i.test(a.link.integration)?"OpenCode Go":"";
const empty:Limit={name:"—",left:null};

export function useProviderUsage(ru:boolean,clients:ClientProfile[],openKeys:()=>void,confirm:(a:DialogAction)=>void,revision:number) {
  useAccountClock();
  const l=(a:string,b:string)=>ru?a:b;
  const locale=ru?"ru":"en";
  const [data,setData]=useState<Record<string,Details>>({});
  const [edit,setEdit]=useState<Row>();
  const [hidden,hide]=useState(false);
  const [message,msg]=useState("");
  const [pending,setPending]=useState("");
  const [warming,setWarming]=useState(false);
  const [hot,setHot]=useState("");
  const [failed,fail]=useState<Record<string,boolean>>({});
  const timer=useRef<number | undefined>(undefined);
  const running=useRef(false);
  const alive=useRef(false);
  useEffect(()=>{
    alive.current=true;
    let valid=true;
    if(isTauriRuntime())void invokeBackend<Record<string,Details>>("list_other_details").then(d=>{if(valid)setData(d)}).catch(()=>msg(l("Ошибка чтения данных","Could not read settings")));
    return ()=>{valid=false;alive.current=false;window.clearTimeout(timer.current)};
  },[revision,ru]);
  const key=(a:Row)=>clients.find(p=>p.id===data[a.id]?.keyId && p.provider===service(a));
  const email=(a:Row)=>data[a.id]?.email || a.link?.email || a.plan?.email || (/^[^@\s]+@[^@\s]+$/.test(a.name)?a.name:"");
  function rows(a:Row):Limit[]{
    if(a.link?.native?.length)return a.link.native;
    if(!a.plan?.balances.length && key(a) && data[a.id]?.rows?.length)return data[a.id].rows!;
    return (a.plan?.balances??[]).map(b=>{
      const total=b.total_units;
      const left=b.remaining_units??(total && b.used_units!=null?total-b.used_units:null);
      return {name:b.show_name||"GLM",left:total && total>0 && left!=null?Math.min(100,Math.max(0,left/total*100)):null};
    });
  }
  function status(a:Row){
    if(failed[a.id] || (a.link && !a.link.available))return "error";
    if(rows(a).some(w=>w.left===0))return "limit";
    return saved(a)?"ready":"new";
  }
  function setup(a:Row){msg("");setEdit(a)}
  async function run(list:Row[],warm:boolean){
    if(running.current || !list.length)return;
    running.current=true;setWarming(warm);setHot("");
    let count=0;
    try{
      for(const a of list){
        const p=key(a);
        if(!alive.current || !p)break;
        setPending(a.id);msg(a.name+" · "+l("Проверка лимитов","Checking limits"));
        try{
          const result=await invokeBackend<{details:Details;sent:boolean;warning:string}>("read_other_usage",{id:a.id,profileId:p.id,warm});
          setData(old=>({...old,[a.id]:result.details}));
          if(result.sent){
            count++;
            setHot(a.id);window.clearTimeout(timer.current);timer.current=window.setTimeout(()=>setHot(""),10000);
          }
          if(result.warning)throw new Error(result.warning);
          fail(old=>({...old,[a.id]:false}));
          msg(warm?l("Запросов прогрева отправлено","Warm-up requests sent")+" · "+count+" / "+list.length:l("Лимиты обновлены","Limits refreshed"));
        }catch(e){
          const reason=String(e);
          if(!/cooldown|busy|429/.test(reason))fail(old=>({...old,[a.id]:true}));
          msg(a.name+" · "+(/cooldown|busy|429/.test(reason)?l("Пауза между запросами. Попробуйте позже.","Rate limit. Try again later."):l("Проверьте ключ и модель. Показаны последние данные.","Check key and model. Showing last known data.")));
          break;
        }
        if(a!==list[list.length-1]){
          setPending("pause");
          await new Promise(r=>window.setTimeout(r,warm?15000:2500));
        }
      }
    }finally{setPending("");running.current=false;setWarming(false)}
  }
  function warmUp(list:Row[]){
    if(running.current)return;
    const linked=list.filter(a=>saved(a)&&key(a));
    if(!linked.length){
      const target=list.find(a=>saved(a)&&service(a));
      if(target)setup(target);else openKeys();
      return;
    }
    confirm({title:l("До одного платного запроса на каждый ключ при 100% без таймера. Ключей","Up to one billable request per key at 100% without a timer. Keys")+" · "+linked.length+" — "+linked.map(a=>key(a)?.name).slice(0,3).join(", "),
      confirm:l("Прогреть","Warm up"),run:()=>void run(linked,true)});
  }
  function warm(list:Row[],bulk=false){
    const text=bulk?l("Прогреть все","Warm up all"):l("Прогрев","Warm-up");
    const enabled=bulk || (saved(list[0])&&service(list[0]));
    return <button type="button" className={bulk?"icon-btn icon-btn--sm":"btn btn--ghost btn--md"} disabled={!enabled||!!pending} title={enabled?text:l("Нет поддержки прогрева для этого входа","Warm-up unavailable for this sign-in")} aria-label={text} onClick={()=>warmUp(list)}>
      {pending && list.some(a=>a.id===pending)?<Loader2 size={14} className="spin"/>:<Flame size={14}/>}{!bulk&&text}</button>
  }
  function subtitle(a:Row,fallback:string){
    const address=email(a);
    return <><UserRound size={13}/>{address?<><span>{hidden?"••••••••":address}</span>
      <WebmailButton address={address} ru={ru}/>
      <button className="icon-btn icon-btn--xs" title={l("Скопировать","Copy")} onClick={()=>void navigator.clipboard.writeText(address).then(()=>msg(l("Почта скопирована","Email copied"))).catch(()=>msg(l("Ошибка копирования","Copy failed")))}><Copy size={13}/></button>
      <button className="icon-btn icon-btn--xs" title={l("Видимость","Visibility")} onClick={()=>hide(!hidden)}>{hidden?<Eye size={13}/>:<EyeOff size={13}/>}</button></>:saved(a)?<button className="btn btn--ghost btn--sm" onClick={()=>setup(a)}>{l("Добавить почту","Add email")}</button>:fallback}</>
  }
  function limits(a:Row,mini=false){
    const list=rows(a);
    const windows=list.length?list:[empty];
    const label=(w:Limit)=>({rolling:l("Лимит на 5 часов","5-hour limit"),weekly:l("Недельный лимит","Weekly limit"),monthly:l("Месячный лимит","Monthly limit")}[w.name]??w.name);
    const bar=(w:Limit)=><span style={mini?undefined:{height:6}} className={"meter"+(mini?" acc-win-m":"")}>{w.left!=null&&<span className={"meter-fill meter-fill--"+getMeterTone(w.left)} style={{width:w.left+"%"}}/>}</span>;
    const percent=(w:Limit)=>w.left==null?"—":Math.round(w.left)+"%";
    if(mini)return <span className="acc-wins">{windows.slice(0,3).map((w,i)=><span key={i} className="acc-win" title={label(w)}>
      <span className="acc-win-l">{!i&&w.left===100&&((warming&&pending===a.id)||hot===a.id)&&<WarmMark active={hot===a.id} checking={pending===a.id} locale={locale}/>}{({rolling:ru?"5ч":"5h",weekly:ru?"нед":"wk",monthly:ru?"мес":"mo"}[w.name]??(w===empty?(a.link?"API":"GLM"):w.name.slice(0,3)))}</span>
      <span className="acc-win-bars">{bar(w)}</span><span className="acc-win-p">{percent(w)}</span><span className="acc-win-r">{shortCountdown(w.reset,locale)}</span></span>)}</span>
    return <div className="limit-block">{windows.map((w,i)=><div className="limit-item" key={i}>
      <div className="limit-top"><span className="limit-label">{w===empty?service(a)||l("Остаток","Remaining"):label(w)}</span><span className="limit-pct">{percent(w)}{w.left!=null&&<span className="limit-pct-sub">{l("осталось","left")}</span>}</span></div>{bar(w)}
      {w.reset && <div className="limit-eta">{l("Сброс через ","Resets in ")}{shortCountdown(w.reset,locale)}</div>}
    </div>)}
    {!list.length&&<p className="token-hint">{
      !a.link ? (a.is_active ? l("Ждём данные о балансе от ZCode","Waiting for ZCode balance") : l("Нет сохранённых данных ZCode","No saved ZCode balance"))
      : a.link.integration==="opencode" && a.is_active && !a.link.native ? l("Проверяем лимиты OpenCode…","Checking OpenCode limits…")
      : a.link.integration==="opencode" && !a.is_active ? l("Лимиты доступны для активного входа","Limits are available for the active sign-in")
      : l("Клиент не передал лимиты","Client did not report any limits")
    }</p>}
    {a.plan?.captured_at && <div className="limit-eta">ZCode · {new Date(a.plan.captured_at).toLocaleString()}</div>}
    {!a.link?.native?.length && !a.plan?.balances.length && key(a)&&data[a.id]?.checked&&<div className="limit-eta">{key(a)?.name} · {new Date(data[a.id].checked!*1000).toLocaleString()}</div>}</div>
  }
  function details(a:Row){
    return <>{saved(a)&&<div className="meta"><div className="meta-row"><span className="meta-key">{l("Данные входа","Sign-in details")}</span><button className="btn btn--ghost btn--sm" onClick={()=>setup(a)}><PencilLine size={13}/>{l("Изменить","Edit")}</button></div>
      {key(a)&&<div className="meta-row"><span className="meta-key">{service(a)}</span><span className="meta-val">{key(a)?.name||"—"}</span></div>}</div>}
      {message&&<div className="token-hint" role="status">{message}</div>}</>
  }
  const title=l("Данные входа","Sign-in details");
  const modal=edit&&<ModalDialog label={title} onClose={()=>setEdit(undefined)}>
    <div className="config-header"><h2>{title} · {edit.name}</h2></div>
    <form className="config-body profile-form" onSubmit={async e=>{
      e.preventDefault();const f=new FormData(e.currentTarget);
      const d={email:String(f.get("email")).trim(),keyId:String(f.get("key")||"")};
      try{
        await invokeBackend("save_other_details",{id:edit.id,email:d.email,profileId:d.keyId});
        setData(old=>({...old,[edit.id]:{...(old[edit.id]?.keyId===d.keyId?old[edit.id]:{}),...d}}));
        setEdit(undefined);fail(old=>({...old,[edit.id]:false}));msg("");
      }catch{msg(l("Ошибка сохранения. Проверьте привязку ключа.","Save failed. Check key association."))}
    }}>
      <label>Email<input className="ui-input" type="email" name="email" maxLength={320} defaultValue={email(edit)}/></label>
      {service(edit)&&<><label>{service(edit)}<select className="ui-input" name="key" defaultValue={key(edit)?.id||""}><option value="">{l("Без ключа","No key")}</option>
        {clients.filter(p=>p.provider===service(edit)&&!Object.entries(data).some(([id,d])=>id!==edit.id&&d.keyId===p.id)).map(p=><option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}</select></label>
        <p className="token-hint">{l("Ключ необязателен. Он нужен для прогрева и резервной проверки лимитов.","Optional key for warm-up and fallback quota checks.")}</p></>}
      {message&&<p role="alert">{message}</p>}
      <div className="modal-footer">{service(edit)&&<button type="button" className="btn btn--ghost btn--md" onClick={openKeys}>{l("Ключи","Keys")}</button>}<button type="submit" className="btn btn--primary btn--md">{l("Сохранить","Save")}</button></div>
    </form></ModalDialog>;
  return {modal,details,limits,email,status,warm,subtitle,refresh:(list:Row[])=>run(list.filter(a=>saved(a)&&key(a)&&!a.link?.native?.length&&!a.plan?.balances.length),false)};
}
