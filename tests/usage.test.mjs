// Regression coverage for rolling quota resets and single-window accounts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { getVisibleLimitWindows: windows, getEffectiveRemainingPercent: left, nextQuotaRefreshAt: due, confirmedDeadline, confirmedWarmReset, legacyRecheck } =
  await vite.ssrLoadModule("/src/lib/usageModel.ts");

const { allowsPoll, lastCheck, savedMethod, allowsWarmup, needsPrompt } = await vite.ssrLoadModule("/src/lib/background.ts");

test("background scope excludes paused, signed-out and inactive profiles unless enabled", () => {
  const active = { ...account, is_active: true };
  assert.equal(allowsPoll(active, "off"), false);
  assert.equal(allowsPoll(active, "active"), true);
  assert.equal(allowsPoll({ ...active, is_active: false }, "active"), false);
  assert.equal(allowsPoll({ ...active, is_active: false }, "always"), true);
  assert.equal(allowsPoll({ ...active, deactivated: true }, "always"), false);
  assert.equal(allowsPoll({ ...active, last_sign_in_issue: "stale" }, "always"), false);
  assert.equal(allowsPoll({ ...active, provider: "claude" }, "always"), false);
  assert.equal(lastCheck({cached_usage_updated_at: new Date(5000).toISOString()}, 1), 5000);
  assert.equal(lastCheck({cached_usage_updated_at: "invalid"}, 100), 100);
});

test("default quota checks respect current paid plan, expiry and explicit overrides", () => {
  const a = { ...account, is_active: false };
  assert.equal(allowsPoll(a, "paid"), true);
  assert.equal(allowsPoll({...a, subscription_expires_at:"2020-01-01"}, "paid"), false);
  assert.equal(allowsPoll({...a, usage:{plan_type:"free"}}, "paid"), false);
  assert.equal(allowsPoll({...a, usage:undefined, cached_usage:{plan_type:"free"}}, "paid"), false);
  assert.equal(allowsPoll({...a, plan_type:"free"}, "always"), true);
  assert.equal(allowsPoll(a, "off"), false);
});

test("only sign-in failures can prompt, never a network failure", () => {
  for (const issue of ["stale","auth_expired","auth_revoked"]) assert.equal(needsPrompt({...account,last_sign_in_issue:issue}), true);
  for (const issue of ["unreachable","forbidden",null]) assert.equal(needsPrompt({...account,last_sign_in_issue:issue}), false);
});

test("saved methods survive restart and 2FA takes priority over a mailbox", () => {
  const a = { has_login_password: true };
  assert.equal(savedMethod({}), null);
  assert.equal(savedMethod(a), "password");
  assert.equal(savedMethod({ ...a, mail_address: "test@example.org" }), "mail");
  assert.equal(savedMethod({ ...a, mail_address: "test@example.org", has_totp_secret: true }), "totp");
  assert.equal(savedMethod({ ...a, last_sign_in_issue: "stale" }), null);
});

test("warm-up on active and inactive profiles requires explicit opt-in independent of polling", () => {
  const a = {provider:"codex", is_active:true};
  assert.equal(allowsPoll(a, "off"), false);
  assert.equal(allowsWarmup(a, true), true);
  assert.equal(allowsWarmup(a, false), false);
  assert.equal(allowsWarmup({...a, is_active:false}, true), true);
  assert.equal(allowsWarmup({...a, is_active:false}, false), false);
  assert.equal(allowsWarmup({...a, is_active:false, last_sign_in_issue:"stale"}, true), false);
  assert.equal(allowsWarmup({...a, provider:"claude"}, true), false);
  assert.equal(allowsWarmup({...a, deactivated:true}, true), false);
});

test("unconfirmed attempts expire after 15 min, confirmed windows use server time", () => {
  const t = 1800000000000;
  const window = { minutes: 300, secondary: false, used: 0, at: t / 1000 + 18000 };
  assert.equal(legacyRecheck(t + 18000000, 300, t), t + 900000);
  assert.ok(legacyRecheck(t + 18000000, 300, t + 3600000) < t + 3600000);
  assert.equal(confirmedWarmReset(window, {...window, at:window.at+6}, 6500, t), 0);
  assert.equal(confirmedWarmReset(window, window, 0, t), 0);
  assert.equal(confirmedWarmReset(window, window, 6500, t), window.at*1000);
  assert.equal(confirmedWarmReset(window, {...window, used:1}, 0, t), window.at*1000);
  assert.equal(confirmedWarmReset(window, {...window, used:1, at:0}, 0, t), 0);
});

const now = Math.floor(Date.now() / 1000);
const account = {
  provider: "codex", auth_mode: "chat_g_p_t", plan_type: "plus",
  usage: {
    primary_window_minutes: 300, primary_used_percent: 100, primary_resets_at: now - 10,
    secondary_window_minutes: 10080, secondary_used_percent: 15, secondary_resets_at: now + 86400,
  },
};

test("a reset preserves the 5h slot without claiming 100% or losing weekly data", () => {
  assert.deepEqual(windows(account).map(w => [w.windowMinutes, w.usedPercent]), [[300, null], [10080, 15]]);
  assert.equal(left(account), null);
  const updated = { ...account, usage: { ...account.usage, primary_used_percent: 4, primary_resets_at: now + 18000 } };
  assert.equal(windows(updated)[0].usedPercent, 4);
  assert.equal(left(updated), 85);
  assert.equal(left({ ...account, usage: { ...account.usage, secondary_used_percent: 100 } }), 0);
});

test("weekly-only API data never gains a synthetic 5h row", () => {
  const weekly = { ...account, usage: { primary_window_minutes: 10080, primary_used_percent: 20, primary_resets_at: now + 86400 } };
  assert.deepEqual(windows(weekly).map(w => w.windowMinutes), [10080]);
  assert.equal(left(weekly), 80);
});

test("one request per reset, respecting cooldowns and parked or invalid sessions", () => {
  const first = due(account, 0, 0);
  assert.equal(first, (now - 8) * 1000);
  assert.equal(due(account, first, 0), (now + 86402) * 1000);
  assert.equal(due(account, 0, first + 60000), first + 60000);
  for (const flags of [{ deactivated: true }, { last_sign_in_issue: "stale" }, { provider: "claude" },
    { usageLoading: true }, { usage: { ...account.usage, from_cache: true } }]) {
    assert.equal(due({ ...account, ...flags }, 0, 0), Infinity);
  }
  assert.deepEqual(windows({ ...account, last_sign_in_issue: "stale" }), []);
});

test("idle 100% stays at 5h while a confirmed countdown still refreshes at zero", () => {
  const full = { ...account, cached_usage_updated_at: new Date(now * 1000).toISOString(),
    usage: { ...account.usage, primary_used_percent: 0, primary_resets_at: now + 18002 } };
  assert.equal(windows(full)[0].idle, true);
  assert.equal(windows(full)[0].resetsAt, null);
  assert.equal(due(full, 0, 0), (now + 86402) * 1000);
  const later = (now + 6) * 1000;
  const at = confirmedDeadline(full, full.usage, later);
  assert.equal(at, now + 18002);
  const fixed = { ...full, confirmedWindowReset: at };
  assert.equal(windows(fixed)[0].idle, false);
  assert.equal(due(fixed, 0, 0), (at + 2) * 1000);
  for (const change of [{ primary_resets_at: at + 6 }, { from_cache: true }, { rate_limited: true }]) {
    assert.equal(confirmedDeadline(full, { ...full.usage, ...change }, later), undefined);
  }
  const started = { ...full, usage: { ...full.usage, primary_resets_at: now + 14000 } };
  assert.equal(windows(started)[0].idle, false);
  assert.equal(due(started, 0, 0), (now + 14002) * 1000);
});

test("free weekly and monthly windows only warm when idle and refresh after confirmation", () => {
  for (const minutes of [10080, 43200]) {
    const at = now + minutes * 60 + 2;
    const full = { ...account, plan_type: "free", cached_usage_updated_at: new Date(now*1000).toISOString(),
      usage: { primary_window_minutes: minutes, primary_used_percent: 0, primary_resets_at: at } };
    assert.equal(windows(full)[0].idle, true);
    assert.equal(due(full, 0, 0), Infinity);
    const fixed = { ...full, confirmedWindowReset: confirmedDeadline(full, full.usage, (now+6)*1000) };
    assert.equal(windows(fixed)[0].resetsAt, at);
    assert.equal(due(fixed, 0, 0), (at+2)*1000);
    for (const change of [{primary_used_percent:0.1},{primary_resets_at:at-300},{rate_limited:true}]) {
      assert.ok(!windows({...full,usage:{...full.usage,...change}})[0].idle);
    }
  }
});
