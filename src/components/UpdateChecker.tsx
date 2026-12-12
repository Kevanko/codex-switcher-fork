import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Update } from "@tauri-apps/plugin-updater";
import { ArrowUpCircle, Download, Loader2, RefreshCcw, X } from "lucide-react";
import { isTauriRuntime } from "../lib/platform";
import { translations, type Locale } from "../i18n";
import { dismissAfterFade } from "./ModalDialog";

type UpdateStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "available"; update: Update }
  | { kind: "downloading"; downloaded: number; total: number | null }
  | { kind: "installing" }
  | { kind: "ready" }
  | { kind: "error"; message: string };

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function UpdateChecker({ locale = "en", outlet }: { locale?: Locale; outlet?: HTMLElement | null }) {
  const [status, setStatus] = useState<UpdateStatus>({ kind: "idle" });
  const [dismissed, setDismissed] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartError, setRestartError] = useState(false);
  const t = translations[locale].update;
  const operation = useRef<"checking" | "installing" | "ready" | null>(null);
  const availableUpdate = useRef<Update | null>(null);
  const toast = useRef<HTMLDivElement>(null);
  const dismiss = () => dismissAfterFade(toast.current, () => setDismissed(true));

  const checkForUpdate = useCallback(async () => {
    if (!isTauriRuntime() || operation.current) return;
    operation.current = "checking";
    const previous = availableUpdate.current;
    availableUpdate.current = null;
    if (previous) void previous.close().catch(() => {});

    try {
      setStatus({ kind: "checking" });
      setDismissed(false);
      const { check } = await import("@tauri-apps/plugin-updater");
      const update = await check();
      availableUpdate.current = update;
      setStatus(update ? { kind: "available", update } : { kind: "idle" });
    } catch (err) {
      console.error("Update check failed:", err);
      const msg = err instanceof Error ? err.message : String(err);
      // Silently ignore network / missing-endpoint errors.
      // Only show an error toast for genuine update failures (download corruption, etc.).
      const isNetworkOrMissing =
        msg.toLowerCase().includes("fetch") ||
        msg.toLowerCase().includes("network") ||
        msg.toLowerCase().includes("release json") ||
        msg.toLowerCase().includes("404") ||
        msg.toLowerCase().includes("no data");
      if (!isNetworkOrMissing) {
        setStatus({ kind: "error", message: msg });
      } else {
        setStatus({ kind: "idle" });
      }
    } finally {
      operation.current = null;
    }
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    void checkForUpdate();
    const interval = window.setInterval(() => {
      void checkForUpdate();
    }, 30 * 60 * 1000);
    return () => window.clearInterval(interval);
  }, [checkForUpdate]);

  const handleDownloadAndInstall = async () => {
    if (!isTauriRuntime() || status.kind !== "available" || operation.current) return;
    const { update } = status;
    availableUpdate.current = null;

    try {
      operation.current = "installing";
      setInstalling(true);
      let downloaded = 0;
      let total: number | null = null;

      await update.downloadAndInstall((event) => {
        switch (event.event) {
          case "Started":
            total = event.data.contentLength ?? null;
            setStatus({ kind: "downloading", downloaded: 0, total });
            break;
          case "Progress":
            downloaded += event.data.chunkLength;
            setStatus({ kind: "downloading", downloaded, total });
            break;
          // "Finished" ends the download only; the installer still runs, so
          // offering a restart here would relaunch the old build.
          case "Finished":
            setStatus({ kind: "installing" });
            break;
        }
      });
      operation.current = "ready";
      setStatus({ kind: "ready" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Update install failed:", err);
      setStatus({ kind: "error", message });
    } finally {
      void update.close().catch(() => {});
      if (operation.current !== "ready") operation.current = null;
      setInstalling(false);
    }
  };

  const handleRelaunch = async () => {
    if (!isTauriRuntime() || status.kind !== "ready" || restarting) return;
    setRestarting(true);
    setRestartError(false);
    try {
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch (err) {
      console.error("Relaunch failed:", err);
      setRestartError(true);
    } finally {
      setRestarting(false);
    }
  };

  if (!isTauriRuntime()) return null;
  if (status.kind === "idle" || status.kind === "checking" || (dismissed && status.kind !== "ready")) return null;

  const notification = (
    <div ref={toast} className="app-toast update-toast fade-up">
        {status.kind === "available" && (
          <>
            <ArrowUpCircle size={18} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>{t.available}: v{status.update.version}</div>
              {status.update.body && (
                <div className="update-toast-detail">
                  {status.update.body}
                </div>
              )}
            </div>
            <button type="button" className="btn btn--md btn--ghost" onClick={dismiss}>
              {t.later}
            </button>
            <button
              type="button"
              className="btn btn--md btn--primary"
              onClick={handleDownloadAndInstall}
              disabled={installing}
            >
              {installing ? <Loader2 size={16} className="spin" /> : <Download size={16} />}
              {installing ? t.downloading : t.install}
            </button>
          </>
        )}

        {status.kind === "downloading" && (
          <>
            <Download size={18} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>{t.downloading}</div>
              <div className="update-toast-detail">
                {formatBytes(status.downloaded)}
                {status.total ? ` / ${formatBytes(status.total)}` : ""}
              </div>
              <div className="usage-track" style={{ marginTop: 10 }}>
                <div
                  className="usage-fill is-accent"
                  style={{
                    transform: `scaleX(${status.total && status.total > 0 ? Math.min(1, status.downloaded / status.total) : 0.5})`,
                  }}
                />
              </div>
            </div>
          </>
        )}

        {status.kind === "installing" && (
          <>
            <Loader2 size={18} className="spin" />
            <div style={{ flex: 1, minWidth: 0, fontWeight: 600 }}>{t.installing}</div>
          </>
        )}

        {status.kind === "ready" && dismissed && (
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setDismissed(false)}>
            <RefreshCcw size={14} /> {t.ready}
          </button>
        )}

        {status.kind === "ready" && !dismissed && (
          <>
            <RefreshCcw size={18} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>{t.ready}</div>
              <div className="update-toast-detail">
                {t.restartHint}
              </div>
              {restartError && <div role="alert" className="update-toast-detail">{t.restartFailed}</div>}
            </div>
            <button type="button" className="btn btn--md btn--ghost" onClick={dismiss}>
              {t.later}
            </button>
            <button type="button" className="btn btn--md btn--primary" onClick={handleRelaunch} disabled={restarting}>
              {t.restart}
            </button>
          </>
        )}

        {status.kind === "error" && (
          <>
            <X size={18} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>{t.failed}</div>
              <div style={{ color: "var(--text-3)", fontSize: "calc(13px * var(--fz, 1))" }}>
                {status.message}
              </div>
            </div>
            <button type="button" className="btn btn--md btn--ghost" onClick={dismiss}>
              {t.dismiss}
            </button>
          </>
        )}
    </div>
  );
  return outlet ? createPortal(notification, outlet) : notification;
}
