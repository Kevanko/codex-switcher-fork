// Protect provider routing and prevent disclosure of account details in links.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { webmailFor } = await vite.ssrLoadModule("/src/lib/mail.ts");

test("webmail uses a fixed provider URL for exact domains only", () => {
  for (const domain of ["DUROVMAIL.COM", "firstmail.ltd", "microversemail.com", "firstmailprime.com", "firstmailmorty.com", "otpzmail.com"]) {
    assert.equal(webmailFor(" test+alias@" + domain + " ").url, "https://firstmail.ltd/webmail/");
  }
  for (const domain of ["gmail.com", "outlook.com", "ya.ru", "mail.ru", "proton.me", "icloud.com", "yahoo.com"]) {
    const url = new URL(webmailFor("test@" + domain).url);
    assert.equal(url.protocol, "https:");
    assert.equal(url.search + url.username + url.password + url.hash, "");
  }
  for (const address of [null, "", "test@unknown.example", "a@b@gmail.com", "x@gmail.com:secret", "x@sub.durovmail.com", "x@gmail.com.example"]) {
    assert.equal(webmailFor(address), null);
  }
});
