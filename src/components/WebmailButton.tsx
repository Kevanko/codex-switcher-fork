import { useState } from "react";
import { MailOpen } from "lucide-react";
import { webmailFor } from "../lib/mail";
import { openExternalUrl } from "../lib/platform";

export function WebmailButton({ address, ru }: { address?: string | null; ru: boolean }) {
  const [failed, setFailed] = useState(false);
  const provider = webmailFor(address);
  if (!provider) return null;

  const label = (ru ? "Открыть почту" : "Open webmail") + " · " + provider.name;
  return <>
    <button type="button" className="icon-btn icon-btn--xs webmail-button"
      title={label} aria-label={label} onClick={async () => {
        setFailed(false);
        try { await openExternalUrl(provider.url); }
        catch { setFailed(true); }
      }}>
      <MailOpen size={14} />
    </button>
    {failed && <span role="alert">{ru ? "Не удалось открыть почту" : "Could not open webmail"}</span>}
  </>;
}
