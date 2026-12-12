import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
let timer: number | undefined;
let tick = 0;

function notifyClock() {
  tick += 1;
  for (const notify of listeners) notify();
}

function syncClock() {
  window.clearInterval(timer);
  timer = undefined;
  if (!document.hidden && document.hasFocus() && listeners.size) {
    notifyClock();
    timer = window.setInterval(notifyClock, 30_000);
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("focus", syncClock);
    window.addEventListener("blur", syncClock);
    document.addEventListener("visibilitychange", syncClock);
    syncClock();
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.removeEventListener("focus", syncClock);
      window.removeEventListener("blur", syncClock);
      document.removeEventListener("visibilitychange", syncClock);
      window.clearInterval(timer);
      timer = undefined;
    }
  };
}

function currentTick() {
  return tick;
}

export function useAccountClock() {
  useSyncExternalStore(subscribe, currentTick, currentTick);
}
