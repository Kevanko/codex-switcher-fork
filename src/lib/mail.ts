/** "name@host:password" pasted into the address field → address + password. */
export function splitMailInput(value: string): { address: string; password: string } | null {
  const m = value.trim().match(/^([^\s:@]+@[^\s:]+):(.+)$/);
  return m ? { address: m[1], password: m[2] } : null;
}

/** Where OpenAI asks for a phone number — opened when sign-in stops on "verify your phone". */
export const OPENAI_PHONE_URL = "https://auth.openai.com/add-phone";

// Only open fixed provider URLs. No mailbox, password or code in the URL.
const webmailProviders = [
  ["Firstmail", "https://firstmail.ltd/webmail/", "firstmail.ltd durovmail.com microversemail.com firstmailprime.com firstmailmorty.com otpzmail.com"],
  ["Gmail", "https://mail.google.com/", "gmail.com googlemail.com"],
  ["Outlook", "https://outlook.live.com/mail/", "outlook.com hotmail.com live.com msn.com"],
  ["Яндекс Почта", "https://mail.yandex.ru/", "ya.ru yandex.ru yandex.com yandex.by yandex.kz"],
  ["Mail.ru", "https://mail.ru/", "mail.ru inbox.ru bk.ru list.ru internet.ru"],
  ["Proton Mail", "https://mail.proton.me/", "proton.me protonmail.com pm.me protonmail.ch"],
  ["iCloud Mail", "https://www.icloud.com/mail/", "icloud.com me.com mac.com"],
  ["Yahoo Mail", "https://mail.yahoo.com/", "yahoo.com ymail.com rocketmail.com"],
] as const;

export function webmailFor(address?: string | null) {
  const match = address?.trim().match(/^[^\s@:]+@([^\s@:]+)$/);
  if (!match) return null;
  const provider = webmailProviders.find(([, , domains]) => domains.split(" ").includes(match[1].toLowerCase()));
  return provider ? { name: provider[0], url: provider[1] } : null;
}
