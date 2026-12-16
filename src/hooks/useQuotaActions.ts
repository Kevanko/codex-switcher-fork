import { useEffect, useRef, useState } from "react";
import type { AccountWithUsage, UsageInfo } from "../types";
import { invokeBackend, isTauriRuntime } from "../lib/platform";
import { isIdleWindow, warmWindow, confirmedWarmReset, legacyRecheck, WARM_RECHECK_MS } from "../lib/usageModel";

import { allowsWarmup } from "../lib/background";

const key = "switcher.quota-warmup.v1";
const stateKey = (id: string) => "switcher.warm-state.v2." + id;
type Guard = { until: number; confirmed: boolean };
type Preferences = Record<string, number>;
function readPreferences(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
    return Object.fromEntries(Object.entries(saved).filter(([,v]) =>
      typeof v === "number" && Number.isFinite(v) && v >= 0)) as Preferences;
  } catch { return {}; }
}

export function useQuotaActions(accounts: AccountWithUsage[], ru: boolean,
  refresh: (id: string) => Promise<UsageInfo | undefined>,
  toast: (message: string, error?: boolean, ms?: number) => void) {
  const [prefs, setPrefs] = useState(readPreferences);
  const [pending, setPending] = useState<string | null>(null);
  const lock = useRef(false);
  const resetKeys = useRef(new Map<string, string>());
  const [checking, setChecking] = useState<Set<string>>(new Set());
  const [litUntil, setLitUntil] = useState<Record<string, number>>({});
  const [queue, setQueue] = useState<string[]>([]);
  const [pause, setPause] = useState(() => Number(localStorage.getItem(key + ".pause")) || 0);
  const recent = useRef<Record<string, Guard>>({});
  const cancelled = useRef(false);
  const [wake, tick] = useState(0);
  const save = (next: Preferences) => {
    setPrefs(next);
    localStorage.setItem(key, JSON.stringify(next));
  };
  const enabled = (id: string) => Object.prototype.hasOwnProperty.call(prefs, id);
  const marked = (a: AccountWithUsage) => litUntil[a.id] > Date.now();
  useEffect(() => {
    const next = Math.min(...Object.values(litUntil));
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => {
      setLitUntil(prev => Object.fromEntries(Object.entries(prev).filter(([, until]) => until > Date.now())));
    }, Math.max(0, next - Date.now()));
    return () => clearTimeout(timer);
  }, [litUntil]);
  const toggle = (id: string) => {
    const next = { ...prefs };
    if (enabled(id)) delete next[id];
    try {
      if (!enabled(id)) next[id] = 0;
      save(next);
    }
    catch { toast(ru ? "Не удалось сохранить настройку" : "Cannot save preference", true); }
  };

  const eligible = accounts.filter(a => isIdleWindow(a) && !a.usageLoading && !a.usageWarning &&
    (a.usage?.secondary_used_percent ?? 0) < 100);
  const state = (id: string): Guard => {
    if (recent.current[id]) return recent.current[id];
    try {
      const raw = localStorage.getItem(stateKey(id));
      if (raw) {
        const saved = JSON.parse(raw);
        if (Number.isFinite(saved?.until) && typeof saved.confirmed === "boolean") return saved;
      }
    } catch { /* Fall back to the old attempt timestamp. */ }
    const legacy = Math.max(prefs[id] || 0, Number(localStorage.getItem(key + "." + id)) || 0);
    const minutes = warmWindow(accounts.find(a => a.id === id)?.usage)?.minutes;
    return { confirmed: false, until: minutes ? legacyRecheck(legacy, minutes, Date.now()) : 0 };
  };
  const guard = (id: string) => state(id).until;
  const recheckAt = (a: AccountWithUsage) => {
    const saved = state(a.id);
    return enabled(a.id) && !saved.confirmed && saved.until > Date.now() && !pending &&
      !a.last_sign_in_issue && !a.deactivated ? saved.until : 0;
  };
  const candidates = eligible.filter(a => guard(a.id) <= Date.now()).map(a => a.id);
  const cancel = () => { cancelled.current = true; setQueue([]); };
  const once = (ids: string[]) => {
    if (pending || queue.length) return;
    cancelled.current = false;
    setQueue(ids.filter(id => candidates.includes(id)));
  };

  useEffect(() => {
    if (!isTauriRuntime() || lock.current || pending || !navigator.onLine) return;
    const now = Date.now();
    const next = queue.length ? eligible.find(a => a.id === queue[0]) :
      eligible.filter(a => allowsWarmup(a, enabled(a.id))).sort((a,b) => guard(a.id) - guard(b.id))[0];
    if (queue.length && (!next || guard(next.id) > now)) {
      setQueue(q => q.slice(1));
      return;
    }
    const w = warmWindow(next?.usage);
    if (!next || !w) return;
    const id = next.id;
    const due = Math.max(guard(id), pause);
    if (due > now) {
      const timer = window.setTimeout(() => tick(n => n + 1), Math.min(2147483647, due - now));
      return () => clearTimeout(timer);
    }
    lock.current = true;
    setPending(id);
    setChecking(new Set([id]));
    void (async () => {
      const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
      const check = async () => {
        const u = await refresh(id);
        const result = warmWindow(u);
        if (!u || u.error || u.rate_limited || u.from_cache || result?.minutes !== w.minutes) throw Error();
        return result;
      };
      const defer = (ms: number) => {
        const until = Date.now() + ms;
        setPause(until);
        localStorage.setItem(key + ".pause", String(until));
      };
      const remember = (until: number, confirmed = false) => {
        const saved = { until, confirmed };
        recent.current[id] = saved;
        localStorage.setItem(stateKey(id), JSON.stringify(saved));
      };
      try {
        // A crash or uncertain response only delays the next preflight.
        remember(now + WARM_RECHECK_MS);
        defer(15000);
        let sent: boolean;
        try {
          sent = await invokeBackend<boolean>("start_quota_window", { accountId: id, minutes: w.minutes });
        } catch (error) {
          if (String(error) !== "rejected") throw error;
          // The stream may have ended before completion. Check usage, never replay here.
          sent = false;
        }
        if (sent) await wait(3000);
        const first = await check();
        const observed = Date.now();
        let last = first;
        if (first.used === 0 && first.at) {
          await wait(6500);
          last = await check();
        }
        const reset = confirmedWarmReset(first, last, Date.now() - observed, Date.now());
        if (reset) {
          remember(reset, true);
          const until = Date.now() + 10000;
          setLitUntil(prev => ({ ...prev, [id]: until }));
          toast(ru ? "Таймер запущен" : "Timer started");
        } else {
          remember(Date.now() + WARM_RECHECK_MS);
          toast(ru ? "Старт не подтверждён. Повторная проверка через 15 мин." :
            "Start unconfirmed. Recheck in 15 min.", true);
        }
      } catch {
        setQueue([]);
        defer(900000);
        toast(ru ? "Не удалось проверить прогрев. Пауза 15 мин." :
          "Warm-up check failed. Paused for 15 min.", true, 6000);
      } finally {
        if (queue.length && !cancelled.current) setQueue(q => q.slice(1));
        setChecking(new Set());
        lock.current = false;
        setPending(null);
      }
    })();
  }, [accounts, prefs, pending, refresh, toast, ru, wake, queue, pause]);

  async function reset(id: string) {
    if (lock.current) return;
    lock.current = true;
    setPending(id);
    try {
      const requestId = resetKeys.current.get(id) ?? crypto.randomUUID();
      resetKeys.current.set(id, requestId);
      const outcome = await invokeBackend<string>("redeem_quota_reset", { accountId: id, requestId });
      const success = outcome === "reset" || outcome === "alreadyRedeemed";
      if (outcome !== "unknown") resetKeys.current.delete(id);
      const message = success ? (ru ? "Сброс применён" : "Reset applied")
        : outcome === "noCredit" ? (ru ? "Доступных сбросов нет" : "No resets available")
        : outcome === "nothingToReset" ? (ru ? "Сейчас сброс недоступен" : "Nothing to reset")
        : outcome === "inactive" ? (ru ? "Аккаунт в Codex изменился" : "Codex account changed")
        : (ru ? "Сброс не подтверждён" : "Reset unconfirmed");
      toast(message, !success, 5000);
    } catch (e) {
      toast(String(e) === "cli" ? (ru ? "Откройте Codex для сброса" : "Open Codex to reset")
        : (ru ? "Сброс не подтверждён. Проверьте лимиты в Codex." : "Reset unconfirmed. Check usage in Codex."), true, 5000);
    } finally {
      try { await refresh(id); } catch { /* The refresh warning is on the card. */ }
      lock.current = false;
      setPending(null);
    }
  }

  return { recheckAt, marked, candidates, once, cancel, queue, pause, enabled, checking, pending, toggle, reset };
}
