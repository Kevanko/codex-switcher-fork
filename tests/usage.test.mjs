// Regression coverage for rolling quota resets and single-window accounts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

const vite = await createServer({
  configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { getVisibleLimitWindows: windows, getEffectiveRemainingPercent: left, nextQuotaRefreshAt: due } =
  await vite.ssrLoadModule("/src/lib/usageModel.ts");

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
