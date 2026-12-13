import { useState } from "react";
import { Plus, Terminal, Trash2 } from "lucide-react";
import { invokeBackend, openExternalUrl } from "../lib/platform";
import { ModalDialog } from "./ModalDialog";

const services = {
  "OpenCode Go":"https://opencode.ai/zen/go/v1", "Z.ai Coding":"https://api.z.ai/api/coding/paas/v4", OpenCode: "", Gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  Grok: "https://api.x.ai/v1", DeepSeek: "https://api.deepseek.com",
  OpenAI: "https://api.openai.com/v1", "Z.ai": "https://api.z.ai/api/paas/v4",
  Local: "http://127.0.0.1:11434/v1", "Gemini CLI": "", Qoder: "", Freebuff: "", olliEcode: "",
};
type Service = keyof typeof services;
export type ClientProfile = { id: string; name: string; provider: Service; endpoint: string; model: string; hasKey: boolean };
const native = (service: Service) => ["Gemini CLI", "Qoder", "Freebuff", "olliEcode"].includes(service);
export function ClientProfiles({ ru, current, reload, adding, onClose, onClaude }: {
  ru: boolean; current?: ClientProfile; reload: () => Promise<void>; adding:boolean;
  onClose:()=>void; onClaude:(create:boolean)=>void;
}) {
  const [service, setService] = useState<Service>("OpenCode");
  const [endpoint, setEndpoint] = useState("");
  const [modal, show] = useState<"add" | "delete" | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, message] = useState("");
  const l = (a: string,b: string) => ru ? a : b;

  const label = (s: Service) => s === "Local" ? l("Локальная модель","Local model") : s === "OpenCode" ? "OpenCode · OpenAI API" : s;
  const add = (s: Service) => { onClose(); setService(s); setEndpoint(services[s]); message(""); show("add"); };
  const close = () => { if (!busy) {show(null);message("");} };
  const action = async (command: string, args: Record<string,unknown>) => {
    if (busy) return;
    setBusy(true); message("");
    try {
      await invokeBackend(command,args);
      if (command === "launch_cli_profile") message(l("Открыт новый терминал","New terminal opened"));
      else {
        show(null); await reload();
      }
    } catch (e) {
      message(String(e) === "invalid" ? l("Проверьте адрес, ключ и ID модели","Check URL, key and model ID") :
        command === "launch_cli_profile" ? l("Не удалось запустить клиент. Проверьте установку и версию CLI.","Could not start client. Check CLI installation and version.") :
          l("Не удалось обновить профили","Could not update profiles"));
    } finally {setBusy(false);}
  };
  const title = l("Добавить ключ","Add key");
  const remove = l("Удалить ключ?","Delete key?");
  return <>
    {current && <div className="detail"><section className="dcard">
      <div className="dcard-bar"/>
      <div className="dhead"><div className="dhead-main">
        <div className="dhead-eyebrow">{label(current.provider)}</div>
        <div className="dhead-name native-name">{current.name}</div>
        <div className="dhead-email"><Terminal size={14}/><span>{current.model || current.provider}</span></div>
      </div>
      <button disabled={busy} className="btn btn--primary btn--md" onClick={()=>void action("launch_cli_profile",{id:current.id})}>
        <Terminal size={14}/>{l("Запустить","Launch")} {native(current.provider)?current.provider:"OpenCode"}
      </button></div>
      <div className="cli-token-facts">
        {current.endpoint && <div className="meta-row"><span className="meta-key">API URL</span><code className="key-url">{current.endpoint}</code></div>}
        <div className="meta-row"><span className="meta-key">{l("Ключ","API key")}</span><span className="meta-val">{current.hasKey?"••••••••":l("Не требуется","Not required")}</span></div>
        {notice && !modal && <p role="status">{notice}</p>}
      </div>
      <div className="dfoot"><span className="dfoot-spacer"/><button className="btn btn--ghost btn--md" disabled={busy} onClick={()=>{message("");show("delete");}}><Trash2 size={14}/>{l("Удалить","Delete")}</button></div>
    </section></div>}
    {adding && <ModalDialog label={title} onClose={onClose}>
      <div className="config-header"><h2>{title}</h2></div>
      <div className="config-body key-picker">
        <h3>{l("Ключи API и локальные модели","API keys and local models")}</h3>
        <div className="service-grid">{(Object.keys(services) as Service[]).filter(s=>!native(s)).map(s=>
          <button key={s} className="btn btn--ghost btn--md" onClick={()=>add(s)}><Plus size={13}/>{label(s)}</button>)}</div>
        <h3>{l("Токены и приложения","Tokens and apps")}</h3>
        <div className="service-grid">
          <button type="button" className="btn btn--ghost btn--md" onClick={()=>onClaude(false)}><Plus size={13}/>Claude</button>
          <button type="button" className="btn btn--ghost btn--md" onClick={()=>onClaude(true)}>{l("Создать токен Claude","Create Claude token")}</button>
        {(Object.keys(services) as Service[]).filter(native).map(s=>
          <button key={s} className="btn btn--ghost btn--md" onClick={()=>add(s)}><Terminal size={13}/>{s}</button>)}</div>
        <div className="modal-footer"><button type="button" className="btn btn--ghost btn--md" onClick={onClose}>{l("Отмена","Cancel")}</button></div>
      </div>
    </ModalDialog>}
    {modal && <ModalDialog label={modal==="add"?title:remove} onClose={close}>
      <div className="config-header"><h2>{modal==="add"?title:remove}</h2></div>
      <form className="config-body profile-form" onSubmit={e=>{
        e.preventDefault();
        if (modal==="delete" && current) return void action("delete_cli_profile",{id:current.id});
        if (service==="olliEcode") return;
        const f=new FormData(e.currentTarget);
        void action("save_cli_profile",{provider:service,name:f.get("name"),endpoint,model:f.get("model")||"",key:f.get("secret")||""});
      }}>
        {modal==="delete" ? <strong>{current?.name}</strong> : <>
          <label>{l("Сервис","Service")}<select className="ui-input" value={service} onChange={e=>add(e.target.value as Service)}>
            {(Object.keys(services) as Service[]).map(s=><option key={s} value={s}>{label(s)}</option>)}
          </select></label>
          {service==="olliEcode" ? <p>{l("Доступен переход на сайт. Синхронизация входа не подключена.","Website only. Sign-in sync is unavailable.")}</p> :
          <div className="profile-form" key={service}>
            <label>{l("Название","Name")}<input name="name" className="ui-input" required defaultValue={label(service)}/></label>
            {!native(service) && <>
              <label>API URL<input className="ui-input" required type="url" placeholder="https://…/v1" readOnly={service==="OpenCode Go" || service==="Z.ai Coding"} value={endpoint} onChange={e=>setEndpoint(e.target.value)}/></label>
              <label>{l("ID модели","Model ID")}<input name="model" className="ui-input" required placeholder={service==="Local"?"qwen3:8b":l("Из каталога сервиса","From the provider catalog")}/></label>
              <span className="token-hint">{l("Нужен OpenCode 2.4.3 и совместимый с OpenAI сервер. Проверьте адрес перед вводом ключа.","Requires OpenCode 2.4.3 and an OpenAI-compatible server. Verify the URL before entering a key.")}</span>
            </>}
            {service==="Freebuff" ? <p>{l("Запуск установленного Freebuff с его текущим входом.","Launch installed Freebuff with its current login.")}</p> :
              <label>{service==="Qoder"?"Qoder PAT":l("Ключ API","API key")}{service==="Local" && l(" · необязательно"," · optional")}<input name="secret" className="ui-input" required={service!=="Local"} type="password" autoComplete="new-password"/></label>}
          </div>}
        </>}
        {notice && <span role="alert">{notice}</span>}
        <div className="modal-footer">
          <button type="button" className="btn btn--ghost btn--md" onClick={close}>{l("Отмена","Cancel")}</button>
          {modal==="add" && service==="olliEcode" ? <button type="button" className="btn btn--primary btn--md" onClick={()=>void openExternalUrl("https://ojailbreaks.com/olliEcode/")}>{l("Открыть сайт","Open website")}</button> :
          <button disabled={busy} type="submit" className="btn btn--primary btn--md">{modal==="delete"?l("Удалить","Delete"):l("Сохранить","Save")}</button>}
        </div>
      </form>
    </ModalDialog>}
  </>;
}
