import { AccountToolbar } from "./components/AccountLayout";
import { type ClientProfile } from "./components/ClientProfiles";
import {
  isTauriRuntime,
  invokeBackend,
  exportFullBackupFile,
  importFullBackupFile,
} from "./lib/platform";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  type ThemePreference,
  type LanguagePreference,
  type ThemeMode,
  getSystemTheme,
  type Locale,
  getSystemLocale,
  translations,
  locale_label,
} from "./i18n";
import { useQuotaActions } from "./hooks/useQuotaActions";
import { useAccounts } from "./hooks/useAccounts";
import {
  useState,
  useRef,
  useDeferredValue,
  useCallback,
  useEffect,
  useMemo,
  type CSSProperties,
} from "react";
import { type AddAccountDraftStatus } from "./components/AddAccountModal";
import {
  type ClaudeTokenAccountInfo,
  type AccountWithUsage,
  type ZcodeAccountInfo,
  type UsageInfo,
} from "./types";
import { type ConfigModalMode, ShareAccountModal, ConfigModal } from "./components/AccountDialogs";
import { ModalDialog, ActionDialog, type DialogAction } from "./components/ModalDialog";
import {
  type AccentPreset,
  accentPresets,
  type CardDensity,
  cardDensityLabels,
  type Palette,
  palettes,
  type FontPreset,
  fontPresets,
  type TextScale,
  textScales,
} from "./lib/appearance";
import {
  type StatusFilter,
  getRowStatus,
  canAutoSignIn,
  needsCodexSignIn,
  getSubscriptionSortGroup,
  getRemainingPercent,
  NEAR_LIMIT_REMAINING_THRESHOLD,
} from "./lib/accountPresentation";
import { type AccountLook, loadAccountLooks, saveAccountLooks } from "./lib/accountLooks";
import { LogicalSize } from "@tauri-apps/api/dpi";
import { type SignInDetails, AccountDetailPanel } from "./components/AccountDetailPanel";
import { getAccountFault, isAccountDead, getVisibleLimitWindows } from "./lib/usageModel";
import { getPlanVisual } from "./lib/accountVisuals";
import {
  Terminal,
  Bot,
  Sparkles,
  KeyRound,
  Boxes,
  EyeOff,
  Eye,
  Moon,
  Sun,
  Settings2,
  Minus,
  Copy,
  Square,
  X,
  Loader2,
  Flame,
  Plus,
  FilePenLine,
  WifiOff,
  AlertTriangle,
  UserRound,
  Check,
} from "lucide-react";
import {
  ClaudeTokenPanel,
  ZcodePanel,
  AddAccountModal,
  UpdateChecker,
} from "./components";
import { AccountListRow, AccountContextMenu } from "./components/AccountListRow";
import { SettingsPanel } from "./components/SettingsPanel";
import "./App.css";


const THEME_STORAGE_KEY = "codex-switcher-theme";
const LANGUAGE_STORAGE_KEY = "codex-switcher-language";
const ACCENT_STORAGE_KEY = "codex-switcher-accent";
const WINDOW_SIZE_STORAGE_KEY = "codex-switcher-window-size";
// v2: the old key was written on every launch, so everyone had "compact" saved; start fresh on the middle mode.
const CARD_DENSITY_STORAGE_KEY = "codex-switcher-card-density-v2";
const PALETTE_STORAGE_KEY = "codex-switcher-palette";
const FONT_STORAGE_KEY = "codex-switcher-font";
const TEXT_SCALE_STORAGE_KEY = "codex-switcher-text-scale";
const TRAY_MODE_STORAGE_KEY = "codex-switcher-tray-mode";
const ACTIVE_TAB_STORAGE_KEY = "codex-switcher-active-tab";

type ProviderTab = "codex" | "claude";

type ResizeDirection = "East" | "North" | "NorthEast" | "NorthWest" | "South" | "SouthEast" | "SouthWest" | "West";

// Everything that goes wrong in the UI also lands in ~/.codex-switcher/app.log.
function logUi(level: "error" | "warn" | "info", message: string) {
  if (!isTauriRuntime()) return;
  void invokeBackend("log_event", { level, message }).catch(() => {});
}

const currentWindow = isTauriRuntime() ? getCurrentWindow() : null;
const isMacOs =
  typeof navigator !== "undefined" &&
  /(Mac|iPhone|iPod|iPad)/i.test(navigator.userAgent);

function readStoredChoice<T extends string>(key: string, options: Record<T, unknown>, fallback: T): T {
  try {
    const s = window.localStorage.getItem(key);
    return s && s in options ? (s as T) : fallback;
  } catch { return fallback; }
}

function readThemePreference(): ThemePreference {
  if (typeof window === "undefined") return "system";
  try {
    const s = window.localStorage.getItem(THEME_STORAGE_KEY);
    return s === "light" || s === "dark" || s === "system" ? s : "system";
  } catch { return "system"; }
}

function readLanguagePreference(): LanguagePreference {
  if (typeof window === "undefined") return "system";
  try {
    const s = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    return s === "en" || s === "ru" || s === "system" ? s : "system";
  } catch { return "system"; }
}

function readActiveTab(): { tabView: "accounts" | "gateway" | "zai"; activeProvider: ProviderTab } {
  try {
    const s = window.localStorage.getItem(ACTIVE_TAB_STORAGE_KEY);
    if (s === "gateway") return { tabView: "gateway", activeProvider: "codex" };
    if (s === "zai") return { tabView: "zai", activeProvider: "codex" };
    if (s === "claude") return { tabView: "accounts", activeProvider: "claude" };
  } catch {}
  return { tabView: "accounts", activeProvider: "codex" };
}

function resolveThemePreference(p: ThemePreference): ThemeMode {
  return p === "system" ? getSystemTheme() : p;
}

function resolveLanguagePreference(p: LanguagePreference): Locale {
  return p === "system" ? getSystemLocale() : p;
}

// ── App ────────────────────────────────────────────────────────────────────────
function App() {
  const {
    accounts,
    loading,
    error,
    networkOffline,
    loadAccounts,
    refreshUsage,
    refreshSingleUsage,
    switchAccount,
    deleteAccount,
    renameAccount,
    importFromFile,
    importClaudeFromFile,
    exportAccountsSlimText,
    importAccountsSlimText,
    exportAccountJson,
    setAccountMail,
    autoRelogin,
    checkMailLogin,
    fetchLoginCode,
    importAccountJson,
    removeAccountAndSession,
    startOAuthLogin,
    completeOAuthLogin,
    completeOAuthReauth,
    cancelOAuthLogin,
    loadMaskedAccountIds,
    saveMaskedAccountIds,
    checkClaudeFileStatus,
    checkCodexFileStatus,
    addCodexFromActiveSession,
    addClaudeFromActiveSession,
    updateActiveClaudeFromFile,
    clearClaudeActiveSession,
  } = useAccounts();

  const [addProvider, setAddProvider] = useState<ProviderTab | null>(null);
  const [otherDraft, setOtherDraft] = useState("");
  const [codexDraft, setCodexDraft] = useState<AddAccountDraftStatus | null>(null);
  const [claudeDraft, setClaudeDraft] = useState<AddAccountDraftStatus | null>(null);
  const [activeProvider, setActiveProvider] = useState<ProviderTab>(() => readActiveTab().activeProvider);
  const currentDraft = activeProvider === "codex" ? codexDraft : claudeDraft;
  // Claude CLI long-lived token tab (separate from the provider account list).
  const [tabView, setTabView] = useState<"accounts" | "gateway" | "zai">(() => readActiveTab().tabView);
  // Full Claude CLI token list, loaded at startup so the tab badge + stats are
  // correct immediately (not only after the tab is first opened). The panel keeps
  // this in sync as tokens are added / activated / deleted.
  const [claudeTokens, setClaudeTokens] = useState<ClaudeTokenAccountInfo[]>([]);
  const [reauthAccount, setReauthAccount] = useState<AccountWithUsage | null>(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [backupRevision, setBackupRevision] = useState(0);
  const [isConfigModalOpen, setIsConfigModalOpen] = useState(false);
  const [configModalMode, setConfigModalMode] = useState<ConfigModalMode>("slim_export");
  const [configPayload, setConfigPayload] = useState("");
  const [configModalError, setConfigModalError] = useState<string | null>(null);
  const [configCopied, setConfigCopied] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [isExportingSlim, setIsExportingSlim] = useState(false);
  const [isImportingSlim, setIsImportingSlim] = useState(false);
  const [isExportingFull, setIsExportingFull] = useState(false);
  const [isImportingFull, setIsImportingFull] = useState(false);
  const [warmupToast, setWarmupToast] = useState<{ message: string; isError: boolean } | null>(null);
  const [accountDialogNotifications, setAccountDialogNotifications] = useState<HTMLDivElement | null>(null);
  const [claudeUnknownToast, setClaudeUnknownToast] = useState(false);
  const [codexUnknownToast, setCodexUnknownToast] = useState(false);
  const codexFileStatusRef = useRef<string | null>(null);
  const [copiedEmailAccountId, setCopiedEmailAccountId] = useState<string | null>(null);
  const [maskedAccounts, setMaskedAccounts] = useState<Set<string>>(new Set());
  const [themePreference, setThemePreference] = useState<ThemePreference>(readThemePreference);
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => resolveThemePreference(readThemePreference()));
  const [languagePreference, setLanguagePreference] = useState<LanguagePreference>(readLanguagePreference);
  const [resolvedLanguage, setResolvedLanguage] = useState<Locale>(() => resolveLanguagePreference(readLanguagePreference()));
  const [accentPreset, setAccentPreset] = useState<AccentPreset>(() => {
    try {
      const s = window.localStorage.getItem(ACCENT_STORAGE_KEY);
      return s && s in accentPresets ? (s as AccentPreset) : "green";
    } catch { return "green"; }
  });
  const [cardDensity, setCardDensity] = useState<CardDensity>(() => {
    try {
      const s = window.localStorage.getItem(CARD_DENSITY_STORAGE_KEY);
      return s && s in cardDensityLabels ? (s as CardDensity) : "comfortable";
    } catch { return "comfortable"; }
  });
  const [palette, setPalette] = useState<Palette>(() => readStoredChoice(PALETTE_STORAGE_KEY, palettes, "graphite"));
  const [fontPreset, setFontPreset] = useState<FontPreset>(() => readStoredChoice(FONT_STORAGE_KEY, fontPresets, "plex"));
  const [textScale, setTextScale] = useState<TextScale>(() => readStoredChoice(TEXT_SCALE_STORAGE_KEY, textScales, "m"));
  const [trayModeEnabled, setTrayModeEnabled] = useState(() => {
    try { return window.localStorage.getItem(TRAY_MODE_STORAGE_KEY) === "true"; } catch { return false; }
  });
  const [accountSearchQuery, setAccountSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [hideAllEmails, setHideAllEmails] = useState(false);
  const [isWindowMaximized, setIsWindowMaximized] = useState(false);
  const [selectedId, setSelectedId] = useState<Record<ProviderTab, string | null>>({ codex: null, claude: null });
  const [clients, setClients] = useState<ClientProfile[]>([]);
  const [linked, setLinked] = useState<{is_active:boolean}[]>([]);
  const [claudeDetected, setClaudeDetected] = useState(false);
  const loadClients = useCallback(async () => {
    const list=isTauriRuntime() ? (await invokeBackend<ClientProfile[]>("list_cli_profiles")).reverse() : [];
    setClients(list);
    return list;
  }, []);
  useEffect(() => { void loadClients().catch(() => showWarmupToast(resolvedLanguage === "ru" ? "Ошибка загрузки профилей" : "Could not load profiles", true)); }, [loadClients, backupRevision]);
  const [zcodeAccounts, setZcodeAccounts] = useState<ZcodeAccountInfo[]>([]);
  const [contextMenu, setContextMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [renameRequestId, setRenameRequestId] = useState<string | null>(null);
  const [share, setShare] = useState<{ account: AccountWithUsage; json: string; error: string | null; copied: boolean; copying: boolean; removing: boolean } | null>(null);
  const [accountLooks, setAccountLooks] = useState<Record<string, AccountLook>>(() => loadAccountLooks());

  const deferredSearchQuery = useDeferredValue(accountSearchQuery);
  const accountsDataRef = useRef<AccountWithUsage[]>([]);
  const accentTheme = accentPresets[accentPreset];
  const t = translations[resolvedLanguage];

  const updateAccountLook = useCallback((accountId: string, next: AccountLook) => {
    setAccountLooks((prev) => {
      const merged = { ...prev };
      if (next.color || next.icon || next.mark) merged[accountId] = next;
      else delete merged[accountId];
      saveAccountLooks(merged);
      return merged;
    });
  }, []);

  const copyAccountEmail = useCallback((account: AccountWithUsage) => {
    if (!account.email) return;
    void navigator.clipboard.writeText(account.email).then(() => {
      setCopiedEmailAccountId(account.id);
      setTimeout(() => setCopiedEmailAccountId(null), 1600);
    }).catch(() => {});
  }, []);

  const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

  const copyShareJson = async (includeBindings: boolean) => {
    if (!share || share.copying) return;
    const { account } = share;
    const pending = { ...share, copying: true, copied: false, json: "", error: null };
    setShare(pending);
    let json = "";
    try {
      json = await exportAccountJson(account.id, includeBindings);
      await navigator.clipboard.writeText(json);
      setShare((current) => current === pending ? { ...pending, copying: false, copied: true } : current);
    } catch (err) {
      setShare((current) => current === pending ? {
        ...pending, json, copying: false,
        error: json ? (resolvedLanguage === "ru" ? "Буфер обмена недоступен. Скопируй данные из поля." : "Clipboard unavailable. Copy the data from the field.") : errText(err),
      } : current);
    }
  };

  const copyAccountJson = (account: AccountWithUsage) => {
    setShare({ account, json: "", error: null, copied: false, copying: false, removing: false });
  };

  const giveAccountAway = useCallback(async () => {
    if (!share) return;
    const { account } = share;
    setShare({ ...share, removing: true, error: null });
    try {
      await removeAccountAndSession(account.id);
      setShare(null);
      setTabView("accounts");
      setActiveProvider(account.provider);
      setAddProvider(account.provider);
    } catch (err) {
      setShare((s) => (s ? { ...s, removing: false, error: errText(err) } : s));
    }
  }, [share, removeAccountAndSession]);

  const [refreshProgress, setRefreshProgress] = useState({ done: 0, total: 0 });
  const [refreshingAll, setRefreshingAll] = useState(false);
  const handleRefreshAll = async () => {
    setRefreshingAll(true);
    try {
      const s = await refreshUsage(accounts.filter((a) => a.provider === activeProvider), {
        onProgress: (done, total) => setRefreshProgress({ done, total }),
      });
      const ru = resolvedLanguage === "ru";
      if (s.total === 0) showWarmupToast(ru ? "Нечего обновлять: аккаунты этой вкладки обновляются при переключении или стоят в паузе после 429" : "Nothing to refresh: these accounts update on switch or are cooling down after a 429");
      else if (s.ok === s.total) showWarmupToast(t.toast.refreshed);
      else showWarmupToast(ru
        ? `Обновлено ${s.ok} из ${s.total}` + (s.cached ? `, устарел вход: ${s.cached}` : "") + (s.rateLimited ? `, 429: ${s.rateLimited}` : "") + (s.failed ? `, ошибка: ${s.failed}` : "")
        : `Refreshed ${s.ok} of ${s.total}` + (s.cached ? `, sign-in aged out: ${s.cached}` : "") + (s.rateLimited ? `, 429: ${s.rateLimited}` : "") + (s.failed ? `, failed: ${s.failed}` : ""), s.ok === 0, 5000);
    } catch { showWarmupToast(t.toast.refreshFailed, true); }
    finally { setRefreshingAll(false); setRefreshProgress({ done: 0, total: 0 }); }
  };

  // Every account of the current tab as one JSON a friend can paste back in.
  const copyAllJson = async () => {
    const ru = resolvedLanguage === "ru";
    try {
      const list = accounts.filter((a) => a.provider === activeProvider);
      const items = await Promise.all(list.map(async (a) => JSON.parse(await exportAccountJson(a.id))));
      await navigator.clipboard.writeText(JSON.stringify({ codex_switcher_accounts: items }, null, 2));
      showWarmupToast(ru
        ? `Скопировано аккаунтов: ${items.length}. Внутри живые токены - храни как пароль.`
        : `Copied ${items.length} accounts. Live tokens inside - treat it like a password.`);
    } catch (err) { showWarmupToast(formatWarmupError(err), true); }
  };

  const handleImportAccountJson = useCallback(async (contents: string, name: string) => {
    try {
      const bundle = JSON.parse(contents.trim());
      if (Array.isArray(bundle?.codex_switcher_accounts)) {
        const importedIds: string[] = [];
        try {
          for (const item of bundle.codex_switcher_accounts) {
            const account = await importAccountJson(JSON.stringify(item), "", { batch: true });
            importedIds.push(account.id);
          }
        } finally {
          if (importedIds.length) {
            const imported = new Set(importedIds);
            await refreshUsage((await loadAccounts(true)).filter(({ id }) => imported.has(id)));
          }
        }
        setTabView("accounts");
        showWarmupToast(resolvedLanguage === "ru" ? `Добавлено аккаунтов: ${bundle.codex_switcher_accounts.length}` : `Added ${bundle.codex_switcher_accounts.length} accounts`);
        return;
      }
    } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
    const added = await importAccountJson(contents, name);
    // The JSON decides the provider, which may not be the tab the modal opened on.
    setTabView("accounts");
    setActiveProvider(added.provider);
    setSelectedId((prev) => ({ ...prev, [added.provider]: added.id }));
    showWarmupToast(resolvedLanguage === "ru" ? `Добавлен «${added.name}»` : `Added “${added.name}”`);
  }, [importAccountJson, loadAccounts, refreshUsage, resolvedLanguage]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleResizeDrag = useCallback((direction: ResizeDirection) => {
    if (!isTauriRuntime() || !currentWindow) return;
    void currentWindow.startResizeDragging(direction);
  }, []);

  const handleTitlebarDoubleClick = useCallback(() => {
    if (!isTauriRuntime() || !currentWindow) return;
    void currentWindow.toggleMaximize();
  }, []);

  // Skip decorative motion while inactive. Loading and notifications remain visible.
  useEffect(() => {
    const root = document.documentElement;
    const sync = () => {
      if (document.hidden || !document.hasFocus()) root.setAttribute("data-idle", "1");
      else root.removeAttribute("data-idle");
    };
    sync();
    window.addEventListener("blur", sync);
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("blur", sync);
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);

  // The search box shows a "/" hint; make the key actually focus it.
  const searchInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return;
      if (!searchInputRef.current) return;
      e.preventDefault();
      searchInputRef.current.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    loadMaskedAccountIds().then((ids) => { if (ids.length > 0) setMaskedAccounts(new Set(ids)); });
  }, [loadMaskedAccountIds]);

  // Prime the Claude CLI token list once on startup so the tab badge and stats
  // reflect reality before the user ever opens the tab.
  useEffect(() => {
    void invokeBackend<ClaudeTokenAccountInfo[]>("list_claude_token_accounts")
      .then(setClaudeTokens)
      .catch(() => {});
    if (isTauriRuntime()) void invokeBackend<{is_active:boolean}[]>("list_linked_accounts")
      .then(setLinked).catch(() => {});
    void invokeBackend<ZcodeAccountInfo[]>("list_zcode_accounts")
      .then(setZcodeAccounts)
      .catch(() => {});
  }, [backupRevision]);

  useEffect(() => {
    const sync = () => setThemeMode(resolveThemePreference(themePreference));
    sync();
    try { window.localStorage.setItem(THEME_STORAGE_KEY, themePreference); } catch {}
    if (themePreference !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [themePreference]);

  useEffect(() => {
    document.body.dataset.theme = themeMode;
    document.body.dataset.palette = palette;
  }, [themeMode, palette]);

  useEffect(() => {
    const sync = () => setResolvedLanguage(resolveLanguagePreference(languagePreference));
    sync();
    try { window.localStorage.setItem(LANGUAGE_STORAGE_KEY, languagePreference); } catch {}
    if (languagePreference !== "system") return;
    window.addEventListener("languagechange", sync);
    return () => window.removeEventListener("languagechange", sync);
  }, [languagePreference]);

  useEffect(() => { document.documentElement.lang = resolvedLanguage; }, [resolvedLanguage]);

  useEffect(() => {
    try { window.localStorage.setItem(ACTIVE_TAB_STORAGE_KEY, tabView === "gateway" ? "gateway" : tabView === "zai" ? "zai" : activeProvider); } catch {}
  }, [tabView, activeProvider]);
  useEffect(() => { try { window.localStorage.setItem(ACCENT_STORAGE_KEY, accentPreset); } catch {} }, [accentPreset]);
  useEffect(() => { try { window.localStorage.setItem(CARD_DENSITY_STORAGE_KEY, cardDensity); } catch {} }, [cardDensity]);
  useEffect(() => { try { window.localStorage.setItem(PALETTE_STORAGE_KEY, palette); } catch {} }, [palette]);
  useEffect(() => { try { window.localStorage.setItem(FONT_STORAGE_KEY, fontPreset); } catch {} }, [fontPreset]);
  useEffect(() => { try { window.localStorage.setItem(TEXT_SCALE_STORAGE_KEY, textScale); } catch {} }, [textScale]);
  useEffect(() => {
    try { window.localStorage.setItem(TRAY_MODE_STORAGE_KEY, String(trayModeEnabled)); } catch {}
    if (isTauriRuntime()) void invokeBackend("set_tray_mode_enabled", { enabled: trayModeEnabled });
  }, [trayModeEnabled]);

  const trayAccounts = JSON.stringify(accounts.filter((a) => a.provider === "codex").map((a) => {
    const usage = a.usage ?? a.cached_usage;
    return [a.id, a.name, a.is_active, a.last_used_at, a.plan_type ?? usage?.plan_type,
      usage?.primary_used_percent, usage?.secondary_used_percent, usage?.has_credits, usage?.unlimited_credits, usage?.error];
  }));
  useEffect(() => { if (isTauriRuntime()) void invokeBackend("refresh_tray_menu").catch(() => {}); }, [trayAccounts]);
  useEffect(() => { accountsDataRef.current = accounts; }, [accounts]);

  // Watch .credentials.json for credentials that don't match any stored account.
  // Checked on startup, on window focus and once a minute — an external re-login
  // (e.g. after a server-side logout) can happen at any time, not just at launch.
  const claudeFileStatusRef = useRef<"file_not_found" | "matched" | "unknown">("matched");
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    const check = async () => {
      const status = await checkClaudeFileStatus();
      if (cancelled) return;
      // Only notify on the transition into "unknown" so a dismissed toast stays dismissed.
      if (status === "unknown" && claudeFileStatusRef.current !== "unknown") {
        setClaudeUnknownToast(true);
      }
      setClaudeDetected(status === "unknown");
      if (status !== "unknown") setClaudeUnknownToast(false);
      if (tabView === "accounts" && activeProvider === "claude") await loadAccounts(true);
      claudeFileStatusRef.current = status;
    };
    void check();
    const id = window.setInterval(() => { if (!document.hidden && document.hasFocus()) void check(); }, 60_000);
    const onFocus = () => { void check(); };
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
  }, [checkClaudeFileStatus, activeProvider, tabView, loadAccounts]);

  // Same watch for Codex: a login done inside Codex itself should be offered
  // for adding, not silently ignored.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let cancelled = false;
    const check = async () => {
      const status = await checkCodexFileStatus();
      if (cancelled) return;
      // Only notify on the transition into "unknown" so a dismissed toast stays dismissed.
      if (status === "unknown" && codexFileStatusRef.current !== "unknown") {
        setCodexUnknownToast(true);
      }
      codexFileStatusRef.current = status;
    };
    void check();
    const id = window.setInterval(() => { if (!document.hidden && document.hasFocus()) void check(); }, 60_000);
    const onFocus = () => { void check(); };
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
  }, [checkCodexFileStatus]);

  useEffect(() => {
    if (!isTauriRuntime() || isMacOs || !currentWindow) return;
    let unlisten: (() => void) | undefined;
    let saveTimer: number | undefined;
    const syncMax = async () => { try { setIsWindowMaximized(await currentWindow.isMaximized()); } catch {} };
    // Enforce the minimum window size at runtime so a resize never clips the
    // window controls (the topbar needs ~880px to fit the close button).
    const MIN_W = 880, MIN_H = 540;
    const enforceMin = async () => { try { await currentWindow.setMinSize(new LogicalSize(MIN_W, MIN_H)); } catch {} };
    const restoreSize = async () => {
      try {
        const saved = window.localStorage.getItem(WINDOW_SIZE_STORAGE_KEY);
        if (!saved) return;
        const p = JSON.parse(saved) as { width?: number; height?: number };
        const w = Math.min(2200, Math.max(MIN_W, Math.round(p.width ?? 0)));
        const h = Math.min(1400, Math.max(MIN_H, Math.round(p.height ?? 0)));
        if (w && h) await currentWindow.setSize(new LogicalSize(w, h));
      } catch {}
    };
    void enforceMin();
    void syncMax();
    void restoreSize();
    currentWindow.onResized(() => {
      void syncMax();
      // Borderless windows on Windows can be dragged below the configured min via
      // startResizeDragging, which clips the window controls. Snap back to the min.
      if (window.innerWidth < MIN_W || window.innerHeight < MIN_H) {
        void currentWindow.setSize(new LogicalSize(Math.max(MIN_W, window.innerWidth), Math.max(MIN_H, window.innerHeight))).catch(() => {});
      }
      if (saveTimer) window.clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => {
        try {
          window.localStorage.setItem(WINDOW_SIZE_STORAGE_KEY, JSON.stringify({
            width: Math.max(MIN_W, window.innerWidth), height: Math.max(MIN_H, window.innerHeight),
          }));
        } catch {}
      }, 180);
    }).then((fn) => { unlisten = fn; }).catch(() => {});
    return () => { if (saveTimer) window.clearTimeout(saveTimer); unlisten?.(); };
  }, []);

  const toggleMask = (accountId: string) => {
    setMaskedAccounts((prev) => {
      const next = new Set(prev);
      if (next.has(accountId)) next.delete(accountId); else next.add(accountId);
      void saveMaskedAccountIds(Array.from(next));
      return next;
    });
  };

  const handleSwitch = async (accountId: string, provider: "codex" | "claude") => {
    try {
      setSwitchingId(accountId);
      await switchAccount(accountId);
      if (provider === "claude") {
        showWarmupToast(
          locale_label(
            "Учётные данные записаны. Перезапустите Claude Code чтобы применить.",
            "Credentials written. Restart Claude Code to apply.",
            resolvedLanguage
          )
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showWarmupToast(
        locale_label("Ошибка переключения: ", "Switch failed: ", resolvedLanguage) + msg,
        true
      );
    } finally { setSwitchingId(null); }
  };

  // Names the app picks itself are deliberately dull and numbered — the person
  // renames them to something meaningful, and a placeholder must never collide.
  const nextAutoAccountName = useCallback(() => {
    const taken = new Set(accounts.map((a) => a.name.trim().toLowerCase()));
    for (let n = 1; ; n++) {
      const candidate = `Account ${n}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
  }, [accounts]);

  const [accountAction, setAccountAction] = useState<DialogAction | null>(null);
  const handleDelete = (accountId: string) => {
    const account = accounts.find(({ id }) => id === accountId);
    if (!account) return;
    const ru = resolvedLanguage === "ru";
    setAccountAction({
      title: ru ? `Удалить аккаунт «${account.name}»?` : `Delete “${account.name}”?`,
      confirm: ru ? "Удалить" : "Delete",
      danger: true,
      run: () => void deleteAccount(accountId).catch((error) => {
        showWarmupToast(`${ru ? "Ошибка удаления" : "Delete failed"}: ${String(error)}`, true, 9000);
      }),
    });
  };

  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  const showWarmupToast = useCallback((message: string, isError = false, ms = 2500) => {
    if (isError) logUi("error", message);
    setWarmupToast({ message, isError });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setWarmupToast(null), ms);
  }, []);

  const [batch, setBatch] = useState<string[] | null>(null);
  const quota = useQuotaActions(accounts, resolvedLanguage === "ru", refreshSingleUsage, showWarmupToast);

  // One wording for every refresh path. A replayed snapshot is not "refreshed":
  // the server refused the saved sign-in and these are old numbers.
  const reportRefresh = (usage: UsageInfo | undefined, account?: AccountWithUsage) => {
    if (!usage) return;
    const ru = resolvedLanguage === "ru";
    if (usage?.rate_limited) showWarmupToast(t.toast.refreshRateLimited, true);
    else if (usage?.error) showWarmupToast(t.toast.refreshFailed, true);
    // A linked mailbox can fix an aged-out sign-in right away instead of only telling about it.
    // Respect the pause set after a failed attempt (phone/2FA pages need a person).
    else if (usage.from_cache && isTauriRuntime() && account && canAutoSignIn(account) && !autoLoginId && (autoLoginTriedRef.current[account.id] ?? 0) < Date.now()) void runAutoLogin(account);
    // Parked Claude accounts are never contacted on purpose: their replay is normal.
    else if (usage?.from_cache && account?.provider === "claude") showWarmupToast(ru
      ? "Неактивный аккаунт Claude не опрашивается — цифры обновятся после переключения на него"
      : "Inactive Claude accounts are not polled — figures update after you switch to it");
    else if (usage?.from_cache) showWarmupToast(ru
      ? "Сохранённый вход устарел — показаны прошлые цифры. Переключись на аккаунт или войди заново."
      : "The saved sign-in has aged out — showing old numbers. Switch to the account or sign in again.", true);
    else showWarmupToast(t.toast.refreshed);
  };

  const formatWarmupError = useCallback((err: unknown) => {
    if (!err) return t.toast.unknownError;
    if (err instanceof Error) return err.message;
    if (typeof err === "string") return err;
    try { return JSON.stringify(err); } catch { return t.toast.unknownError; }
  }, [t.toast.unknownError]);

  useEffect(() => {
    const onError = (e: ErrorEvent) => logUi("error", `uncaught: ${e.message} @ ${e.filename}:${e.lineno}`);
    const onRejection = (e: PromiseRejectionEvent) => logUi("error", `unhandled rejection: ${String((e.reason as Error)?.message ?? e.reason)}`);
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => { window.removeEventListener("error", onError); window.removeEventListener("unhandledrejection", onRejection); };
  }, []);

  // ── Automatic re-login ─────────────────────────────────────────────────────
  // An account that dropped out and has a mailbox linked signs itself back in.
  // Anything the automation cannot do falls back to the manual "sign in again".
  const [autoLoginId, setAutoLoginId] = useState<string | null>(null);
  const [signInErrors, setSignInErrors] = useState<Record<string, string | undefined>>({});
  const saveSignIn = async (accountId: string, fields: SignInDetails) => {
    await invokeBackend("save_sign_in_details", { accountId, ...fields });
    await loadAccounts(true);
    setSignInErrors((errors) => ({ ...errors, [accountId]: undefined }));
  };
  const autoLoginTriedRef = useRef<Record<string, number>>({});
  // State updates land a render late; the ref closes the gap between two starts.
  const autoLoginBusyRef = useRef(false);
  const manualOAuthBusyRef = useRef(false);
  const startManualOAuth = async (name: string) => {
    if (manualOAuthBusyRef.current || autoLoginBusyRef.current) {
      throw new Error(locale_label("Уже идёт другой вход. Дождись его завершения и повтори.", "Another sign-in is in progress. Wait for it to finish, then try again.", resolvedLanguage));
    }
    manualOAuthBusyRef.current = true;
    try { return await startOAuthLogin(name); }
    catch (error) {
      manualOAuthBusyRef.current = false;
      throw error;
    }
  };
  const finishManualOAuth = () => { manualOAuthBusyRef.current = false; };
  const runAutoLogin = useCallback(async (a: AccountWithUsage) => {
    const ru = resolvedLanguage === "ru";
    if (manualOAuthBusyRef.current) {
      showWarmupToast(ru ? "Сейчас идёт вход из формы аккаунта." : "A sign-in from the account form is in progress.");
      return;
    }
    if (autoLoginBusyRef.current) return;
    autoLoginBusyRef.current = true;
    setAutoLoginId(a.id);
    setSignInErrors((errors) => ({ ...errors, [a.id]: undefined }));
    showWarmupToast(ru ? `Автовход «${a.name}»…` : `Auto sign-in “${a.name}”…`);
    try {
      await autoRelogin(a.id);
      delete autoLoginTriedRef.current[a.id];
      showWarmupToast(ru ? `«${a.name}» снова в строю` : `“${a.name}” is back`);
    } catch (err) {
      const raw = formatWarmupError(err);
      // Another sign-in (manual or automatic) holds the login: not this account's failure.
      if (raw.startsWith("BUSY:")) { delete autoLoginTriedRef.current[a.id]; return; }
      const phone = raw.startsWith("PHONE:") || raw.startsWith("DEACTIVATED:");
      // Do not hammer an account that needs a human: 12 h after a phone request, 2 h otherwise.
      autoLoginTriedRef.current[a.id] = Date.now() + (phone ? 11.5 : 1.5) * 3_600_000;
      const message = raw.replace(/^(PHONE|DEACTIVATED):\s*/, "");
      setSignInErrors((errors) => ({ ...errors, [a.id]: message }));
      showWarmupToast(message, true, 9000);
    } finally { autoLoginBusyRef.current = false; setAutoLoginId(null); }
  }, [autoRelogin, formatWarmupError, resolvedLanguage, showWarmupToast]);

  useEffect(() => {
    if (autoLoginId || manualOAuthBusyRef.current || !isTauriRuntime()) return;
    const now = Date.now();
    const next = accounts.find((a) =>
      canAutoSignIn(a) &&
      // from_cache = parked and its saved sign-in aged out; it never heals on its own.
      // Not for the active one: Codex refreshes it itself after a switch.
      (getAccountFault(a) === "auth_revoked" || getAccountFault(a) === "unreachable" || (!getAccountFault(a) && a.usage?.from_cache && !a.is_active)) &&
      now - (autoLoginTriedRef.current[a.id] ?? 0) > 30 * 60 * 1000
    );
    if (next) {
      autoLoginTriedRef.current[next.id] = now;
      void runAutoLogin(next);
    }
  }, [accounts, autoLoginId, runAutoLogin]);

  const handleExportSlimText = async () => {
    setConfigModalMode("slim_export"); setConfigModalError(null); setConfigPayload(""); setConfigCopied(false); setIsConfigModalOpen(true);
    try {
      setIsExportingSlim(true);
      const payload = await exportAccountsSlimText();
      setConfigPayload(payload);
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      setConfigModalError(m);
      showWarmupToast(t.toast.slimExportFailed, true);
    } finally { setIsExportingSlim(false); }
  };

  const openImportSlimTextModal = () => {
    setConfigModalMode("slim_import"); setConfigModalError(null); setConfigPayload(""); setConfigCopied(false); setIsConfigModalOpen(true);
  };

  const handleImportSlimText = async () => {
    if (!configPayload.trim()) { setConfigModalError(t.toast.pasteSlimFirst); return; }
    try {
      setIsImportingSlim(true); setConfigModalError(null);
      const summary = await importAccountsSlimText(configPayload);
      setMaskedAccounts(new Set()); setIsConfigModalOpen(false);
      showWarmupToast(`${t.toast.imported} ${summary.imported_count}, ${t.toast.skipped} ${summary.skipped_count}`);
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      setConfigModalError(m);
      showWarmupToast(t.toast.slimImportFailed, true);
    } finally { setIsImportingSlim(false); }
  };

  const handleExportFullFile = async (passphrase: string) => {
    try {
      setIsExportingFull(true);
      const exported = await exportFullBackupFile(passphrase);
      if (!exported) return;
      showWarmupToast(t.toast.fullExportOk);
    } catch (err) { showWarmupToast(errText(err), true, 6000); }
    finally { setIsExportingFull(false); }
  };

  const reloadRestoredProfiles = async () => {
    const [, ids] = await Promise.all([loadAccounts(), loadMaskedAccountIds()]);
    setMaskedAccounts(new Set(ids));
    setBackupRevision((revision) => revision + 1);
  };

  const handleImportFullFile = async (passphrase: string) => {
    try {
      setIsImportingFull(true);
      const summary = await importFullBackupFile(passphrase);
      if (!summary) return;
      await reloadRestoredProfiles();
      showWarmupToast(resolvedLanguage === "ru" ? "Резервная копия восстановлена" : "Backup restored");
    } catch (err) { showWarmupToast(errText(err), true, 6000); }
    finally { setIsImportingFull(false); }
  };

  // ── Derived state ──────────────────────────────────────────────────────────
  const filteredAccounts = useMemo(() => {
    const q = deferredSearchQuery.trim().toLowerCase();
    const prov = accounts.filter((a) => a.provider === activeProvider);
    if (!q) return prov;
    return prov.filter((a) =>
      a.name.toLowerCase().includes(q) ||
      (a.email?.toLowerCase() ?? "").includes(q) ||
      (a.plan_type?.toLowerCase() ?? "").includes(q) ||
      (a.claude_organization_uuid?.toLowerCase() ?? "").includes(q)
    );
  }, [accounts, activeProvider, deferredSearchQuery]);

  const filteredByStatus = useMemo(() => {
    if (statusFilter === "all") return filteredAccounts;
    return filteredAccounts.filter((a) => {
      const s = getRowStatus(a);
      if (statusFilter === "ready") return s === "ready";
      if (statusFilter === "limit") return s === "limit";
      if (statusFilter === "error") return s === "error";
      return true;
    });
  }, [filteredAccounts, statusFilter]);

  const sortedListAccounts = useMemo(() => {
    const statusOrder: Record<string, number> = { ready: 0, limit: 1, error: 2 };
    return [...filteredByStatus].sort((a, b) => {
      const aNeedsSignIn = needsCodexSignIn(a), bNeedsSignIn = needsCodexSignIn(b);
      const aDead = isAccountDead(a) || aNeedsSignIn, bDead = isAccountDead(b) || bNeedsSignIn;
      if (a.provider === "codex" && b.provider === "codex") {
        const aPinned = a.is_active && !aDead, bPinned = b.is_active && !bDead;
        if (aPinned !== bPinned) return aPinned ? -1 : 1;
        const subscriptionOrder = getSubscriptionSortGroup(b, bNeedsSignIn) - getSubscriptionSortGroup(a, aNeedsSignIn);
        if (subscriptionOrder !== 0) return subscriptionOrder;
      }
      // Within a subscription group, accounts requiring attention follow usable accounts.
      if (aDead !== bDead) return aDead ? 1 : -1;
      if (a.is_active !== b.is_active) return a.is_active ? -1 : 1;
      const aS = getRowStatus(a), bS = getRowStatus(b);
      const od = (statusOrder[aS] ?? 3) - (statusOrder[bS] ?? 3);
      if (od !== 0) return od;
      // Within ready accounts, prefer Pro > Team > Plus, then remaining quota.
      const tier = (x: AccountWithUsage) => {
        const v = getPlanVisual(x);
        if (!v.premium) return 0;
        return v.tone === "pro" ? 3 : v.tone === "team" ? 2 : 1;
      };
      if (aS === "ready") {
        const dt = tier(b) - tier(a);
        if (dt !== 0) return dt;
      }
      if (aDead && bDead) return 0;
      const aR = getRemainingPercent(a) ?? -1, bR = getRemainingPercent(b) ?? -1;
      if (aS === "limit") {
        // Exhausted: whichever comes back soonest goes first.
        const reset = (x: AccountWithUsage) => getVisibleLimitWindows(x).reduce((m, w) => (w.resetsAt && (m === 0 || w.resetsAt < m) ? w.resetsAt : m), 0) || Infinity;
        const dr = reset(a) - reset(b);
        if (dr !== 0 && !Number.isNaN(dr)) return dr;
      }
      return bR - aR;
    });
  }, [filteredByStatus]);

  const activeAccount = useMemo(
    () => accounts.find((a) => a.provider === activeProvider && a.is_active) ?? null,
    [accounts, activeProvider]
  );

  const effectiveSelectedAccount = useMemo(() => {
    const id = selectedId[activeProvider];
    if (id) {
      const found = accounts.find((a) => a.id === id);
      if (found) return found;
    }
    const usable = accounts.filter((a) => a.provider === activeProvider && !isAccountDead(a) && !needsCodexSignIn(a));
    return activeAccount ?? usable[0] ?? accounts.find((a) => a.provider === activeProvider) ?? null;
  }, [selectedId, activeProvider, accounts, activeAccount]);

  const providerCounts = useMemo(() => ({
    codex: accounts.filter((a) => a.provider === "codex").length,
    claude: accounts.filter((a) => a.provider === "claude").length,
  }), [accounts]);

  const summary = useMemo(() => {
    const prov = accounts.filter((a) => a.provider === activeProvider);
    return {
      total: prov.length,
      // Transient rate limits (429) are not real failures — don't paint them red.
      errorCount: prov.filter((a) => getRowStatus(a) === "error").length,
      nearLimitCount: prov.filter((a) => {
        const r = getRemainingPercent(a);
        return !needsCodexSignIn(a) && r !== null && r <= NEAR_LIMIT_REMAINING_THRESHOLD;
      }).length,
      availableCount: prov.filter((a) => {
        if (getRowStatus(a) === "error") return false;
        const r = getRemainingPercent(a);
        return r === null || r > 0;
      }).length,
    };
  }, [accounts, activeProvider]);


  const isBackendUnavailable = !isTauriRuntime() && typeof error === "string" && /404|Failed to fetch|NetworkError|ERR_/i.test(error);

  const shellStyle = useMemo(() => ({
    "--accent": accentTheme.accent,
    "--accent-soft": accentTheme.soft,
    "--accent-strong": accentTheme.strong,
    "--accent-border": accentTheme.border,
    "--accent-glow": accentTheme.glow,
    "--accent-contrast": accentTheme.contrast,
    "--fz": textScales[textScale],
  }) as CSSProperties, [accentTheme, textScale]);

  const STATUS_FILTERS: { id: StatusFilter; label: string; dot?: string }[] = [
    { id: "all", label: locale_label("Все", "All", resolvedLanguage) },
    { id: "ready", label: locale_label("Готов", "Ready", resolvedLanguage), dot: "var(--ok)" },
    { id: "limit", label: locale_label("Лимит", "Limit", resolvedLanguage), dot: "var(--warn)" },
    { id: "error", label: locale_label("Сбой", "Error", resolvedLanguage), dot: "var(--bad)" },
  ];

  return (
    <div className={"app" + (isWindowMaximized ? " is-maximized" : "")} data-desktop={isTauriRuntime() ? "" : undefined} data-theme={themeMode} data-palette={palette} data-font={fontPreset} data-density={cardDensity} style={shellStyle}>
      {/* Tauri resize handles */}
      {currentWindow && !isMacOs && !isWindowMaximized && ([
        ["North", "resize-handle is-n"], ["South", "resize-handle is-s"],
        ["West", "resize-handle is-w"], ["East", "resize-handle is-e"],
        ["NorthWest", "resize-handle is-nw"], ["NorthEast", "resize-handle is-ne"],
        ["SouthWest", "resize-handle is-sw"], ["SouthEast", "resize-handle is-se"],
      ] as [ResizeDirection, string][]).map(([dir, cls]) => (
        <div key={dir} className={cls} onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); handleResizeDrag(dir); }} aria-hidden />
      ))}

      {/* ── Topbar ─────────────────────────────────────────────────────────── */}
      <div className="topbar" onDoubleClick={handleTitlebarDoubleClick}>
        {/* Brand */}
        <div className="brand">
          <span className="brand-glyph"><Terminal size={14} /></span>
          <span className="brand-name"><b>codex</b><span>·</span><b>switcher</b></span>
          <span className="brand-ver" title={locale_label("Версия программы", "App version", resolvedLanguage)}>v{__APP_VERSION__}</span>
        </div>

        {/* Provider tabs */}
        <div className="tabs">
          <button type="button" className={"tab" + (tabView === "accounts" && activeProvider === "codex" ? " is-active" : "")} onClick={() => { setTabView("accounts"); setActiveProvider("codex"); }}>
            <Bot size={13} /> Codex <span className="t-count">{providerCounts.codex}</span>
          </button>
          <button type="button" className={"tab" + (tabView === "accounts" && activeProvider === "claude" ? " is-active" : "")} onClick={() => { setTabView("accounts"); setActiveProvider("claude"); }}>
            <Sparkles size={13} /> Claude <span className="t-count">{providerCounts.claude}</span>
          </button>
          <button type="button" className={"tab" + (tabView === "zai" ? " is-active" : "")} onClick={() => setTabView("zai")} title="ZCode · OpenCode">
            <Boxes size={13} /> {locale_label("Остальные", "Others", resolvedLanguage)} <span className="t-count">{zcodeAccounts.length + linked.length}</span>
          </button>
          <button type="button" className={"tab" + (tabView === "gateway" ? " is-active" : "")} onClick={() => setTabView("gateway")} title={locale_label("Ключи API и токены", "API keys and tokens",resolvedLanguage)}>
            <KeyRound size={13} /> {locale_label("Ключи","Keys",resolvedLanguage)} <span className="t-count">{claudeTokens.length + clients.length}</span>
          </button>
        </div>

        <div className="topbar-spacer" />

        {/* Global stats — token health on the Claude CLI tab, account health otherwise */}
        {tabView === "zai" || tabView === "gateway" ? (
          <div className="gstats">
            <div className="gstat">
              <span className="gstat-n">{tabView === "gateway" ? claudeTokens.length + clients.length : zcodeAccounts.length + linked.length}</span>
              <span className="gstat-l">{locale_label("ВСЕГО", "TOTAL", resolvedLanguage)}</span>
            </div>
            <div className="gstat gstat--ok">
              <span className="gstat-n">{(tabView === "gateway" ? claudeTokens : [...zcodeAccounts,...linked]).filter((a) => a.is_active).length}</span>
              <span className="gstat-l">{locale_label("АКТИВЕН", "ACTIVE", resolvedLanguage)}</span>
            </div>
          </div>
        ) : (
          <div className="gstats">
            <div className="gstat">
              <span className="gstat-n">{summary.total}</span>
              <span className="gstat-l">{locale_label("ВСЕГО", "TOTAL", resolvedLanguage)}</span>
            </div>
            <div className="gstat gstat--ok">
              <span className="gstat-n">{summary.availableCount}</span>
              <span className="gstat-l">{locale_label("ДОСТУПНО", "AVAIL", resolvedLanguage)}</span>
            </div>
            <div className="gstat gstat--warn">
              <span className="gstat-n">{summary.nearLimitCount}</span>
              <span className="gstat-l">{locale_label("У ЛИМИТА", "LIMIT", resolvedLanguage)}</span>
            </div>
            <div className="gstat gstat--bad">
              <span className="gstat-n">{summary.errorCount}</span>
              <span className="gstat-l">{locale_label("ОШИБКИ", "ERRORS", resolvedLanguage)}</span>
            </div>
          </div>
        )}

        {/* Tools */}
        <div className="topbar-tools">
          <button
            type="button"
            className={"icon-btn icon-btn--md tool-collapsible" + (hideAllEmails ? " is-active" : "")}
            title={hideAllEmails ? locale_label("Показать почты", "Show emails", resolvedLanguage) : locale_label("Скрыть почты", "Hide emails", resolvedLanguage)}
            onClick={() => setHideAllEmails(v => !v)}
          >
            {hideAllEmails ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
          <button type="button" className="icon-btn icon-btn--md tool-collapsible-2" title={locale_label("Тема", "Theme", resolvedLanguage)}
            onClick={() => setThemePreference(themeMode === "dark" ? "light" : "dark")}>
            {themeMode === "dark" ? <Moon size={16} /> : <Sun size={16} />}
          </button>
          <button type="button" className="icon-btn icon-btn--md" title={t.settings.title} onClick={() => setIsSettingsOpen(true)}>
            <Settings2 size={16} />
          </button>

          {/* Window controls (non-Mac Tauri only) */}
          {!isMacOs && currentWindow && (
            <div className="win-controls">
              <button type="button" className="wc-btn" title={locale_label("Свернуть", "Minimize", resolvedLanguage)}
                onClick={() => { if (trayModeEnabled) void invokeBackend("hide_to_tray").catch(() => currentWindow.minimize()); else void currentWindow.minimize(); }}>
                <Minus size={14} />
              </button>
              <button type="button" className="wc-btn" title={isWindowMaximized ? locale_label("Восстановить", "Restore", resolvedLanguage) : locale_label("Развернуть", "Maximize", resolvedLanguage)}
                onClick={() => void currentWindow.toggleMaximize()}>
                {isWindowMaximized ? <Copy size={13} /> : <Square size={13} />}
              </button>
              <button type="button" className="wc-btn is-danger" title={t.common.close} onClick={() => void currentWindow.close()}>
                <X size={14} />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* ── Workbench ──────────────────────────────────────────────────────── */}
      {tabView === "gateway" ? (
        <ClaudeTokenPanel clients={clients} reloadClients={loadClients} looks={accountLooks} onLookChange={updateAccountLook} language={resolvedLanguage === "ru" ? "ru" : "en"} backupRevision={backupRevision} onTokensChange={setClaudeTokens} />
      ) : tabView === "zai" ? (
        <ZcodePanel draftName={otherDraft} setDraftName={setOtherDraft} clients={clients} openKeys={()=>setTabView("gateway")}
          backupRevision={backupRevision}
          language={resolvedLanguage === "ru" ? "ru" : "en"}
          onAccountsChange={setZcodeAccounts}
          onLinksChange={setLinked}
          looks={accountLooks}
          onLookChange={updateAccountLook}
        />
      ) : (
      <div className="workbench">
        {/* Left column: account list */}
        <div className="col-list">
          <div className="list-head">
            <AccountToolbar<StatusFilter> ru={resolvedLanguage==="ru"} inputRef={searchInputRef}
              placeholder={locale_label("Имя или почта","Name or email",resolvedLanguage)}
              query={accountSearchQuery} onQuery={setAccountSearchQuery}
              filters={STATUS_FILTERS} filter={statusFilter} onFilter={setStatusFilter}
              onRefresh={()=>void handleRefreshAll()} refreshing={refreshingAll}
              disabled={!!quota.pending || !!quota.queue.length}
              onAdd={()=>setAddProvider(activeProvider)} addTitle={t.sidebar.addAccount}
              progress={<>
              {refreshingAll && refreshProgress.total > 0 && (
                <span className="refresh-progress" role="status" aria-live="polite">
                  {refreshProgress.done} / {refreshProgress.total}
                  <progress value={refreshProgress.done} max={refreshProgress.total}
                    aria-label={locale_label("Обновление аккаунтов", "Refreshing accounts", resolvedLanguage)} />
                </span>
              )}
              </>}>
              {activeProvider === "codex" && isTauriRuntime() && (
                <button type="button" className="icon-btn icon-btn--sm bulk-warm"
                  disabled={!quota.queue.length && (refreshingAll || !!quota.pending)}
                  title={quota.queue.length ? locale_label("Остановить очередь", "Stop queue", resolvedLanguage) : locale_label("Прогреть все один раз", "Warm up all once", resolvedLanguage)}
                  onClick={() => quota.queue.length ? quota.cancel() : setBatch(quota.candidates)}>
                  {quota.queue.length ? <><X size={12}/>{quota.queue.length}</> : <Flame size={15}/>}
                </button>
              )}
            </AccountToolbar>
            {batch && <ModalDialog label={locale_label("Разовый прогрев", "One-time warm-up", resolvedLanguage)} onClose={() => setBatch(null)}>
              <div className="config-header"><h2>{locale_label("Прогреть все", "Warm up all", resolvedLanguage)} · {batch.length}</h2></div>
              <div className="config-body quota-confirm">
                <p>{batch[0] ? locale_label("Только профили Codex с полным лимитом без отсчёта. По одному короткому запросу модели с расходом лимита. Автопрогрев останется без изменений.", "Only idle Codex profiles at 100%. One short model request per profile uses quota. Auto warm-up stays unchanged.", resolvedLanguage) : locale_label("Нет подходящих профилей. Уже запущенные таймеры и недавние прогревы пропускаются.", "No eligible profiles. Running timers and recent warm-ups are skipped.", resolvedLanguage)}</p>
                {quota.pause > Date.now() && <p>{locale_label("Пауза до ", "Paused until ", resolvedLanguage)}{new Date(quota.pause).toLocaleTimeString()}</p>}
                <div className="modal-footer">
                  <button autoFocus className="btn btn--ghost btn--md" onClick={() => setBatch(null)}>{locale_label("Закрыть","Close",resolvedLanguage)}</button>
                  {batch[0] && <button className="btn btn--primary btn--md" onClick={() => { quota.once(batch); setBatch(null); }}>{locale_label("Прогреть один раз", "Warm up once", resolvedLanguage)}</button>}
                </div>
              </div>
            </ModalDialog>}
            {activeProvider === "claude" && claudeDetected && !currentDraft && (
              <button type="button" className="account-draft" onClick={() => {setClaudeUnknownToast(false);setAddProvider("claude");}}>
                <Plus size={15}/>{locale_label("Добавить текущий аккаунт Claude", "Add current Claude account", resolvedLanguage)}
              </button>
            )}
            {currentDraft && (
              <button type="button" className="account-draft" onClick={() => setAddProvider(activeProvider)}>
                <FilePenLine size={16} />
                <span className="account-draft-text">
                  <strong>{locale_label("Черновик аккаунта", "Account draft", resolvedLanguage)}</strong>
                  <small>{currentDraft === "signing-in"
                    ? locale_label("Ожидает завершения входа", "Waiting for sign-in", resolvedLanguage)
                    : locale_label("Данные до закрытия приложения", "Kept until you close the app", resolvedLanguage)}</small>
                </span>
                <span className="account-draft-action">{locale_label("Продолжить", "Continue", resolvedLanguage)}</span>
              </button>
            )}
          </div>

          {networkOffline && (
            <div style={{
              display: "flex", alignItems: "center", gap: 8,
              padding: "7px 14px",
              background: "color-mix(in oklab, var(--warn) 13%, transparent)",
              borderBottom: "1px solid color-mix(in oklab, var(--warn) 33%, transparent)",
              color: "var(--warn)",
              fontFamily: "var(--mono)", fontSize: "calc(12px * var(--fz, 1))",
            }}>
              <WifiOff size={14} style={{ flexShrink: 0 }} />
              <span>{resolvedLanguage === "ru" ? "Ожидание подключения к сети…" : "Waiting for network connection…"}</span>
            </div>
          )}

          <div className="acc-list">
            {loading && accounts.length === 0 ? (
              <div style={{ padding: "32px 16px", textAlign: "center", color: "var(--text-3)", fontFamily: "var(--mono)", fontSize: "calc(12px * var(--fz, 1))" }}>
                <Loader2 size={20} className="spin" style={{ marginBottom: 8 }} />
                <div>{t.states.loadingAccounts}</div>
              </div>
            ) : error ? (
              <div style={{ padding: "24px 16px", textAlign: "center", color: "var(--bad)", fontFamily: "var(--mono)", fontSize: "calc(12px * var(--fz, 1))" }}>
                <AlertTriangle size={20} style={{ marginBottom: 8 }} />
                <div>{isBackendUnavailable ? t.states.backendDisconnected : error}</div>
              </div>
            ) : sortedListAccounts.length === 0 ? (
              <div style={{ padding: "32px 16px", textAlign: "center", color: "var(--text-3)", fontFamily: "var(--mono)", fontSize: "calc(12px * var(--fz, 1))" }}>
                {accounts.filter((a) => a.provider === activeProvider).length === 0
                  ? locale_label("нет аккаунтов", "no accounts", resolvedLanguage)
                  : locale_label("ничего не найдено", "no results", resolvedLanguage)
                }
              </div>
            ) : (
              sortedListAccounts.map((account) => (
                <AccountListRow
                  warm={quota.marked(account)}
                  checking={quota.checking.has(account.id)}
                  key={account.id}
                  account={account}
                  selected={effectiveSelectedAccount?.id === account.id}
                  isActiveAcc={account.is_active}
                  masked={hideAllEmails || maskedAccounts.has(account.id)}
                  look={accountLooks[account.id]}
                  locale={resolvedLanguage}
                  onClick={() => setSelectedId((prev) => ({ ...prev, [activeProvider]: account.id }))}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setSelectedId((prev) => ({ ...prev, [activeProvider]: account.id }));
                    setContextMenu({ id: account.id, x: event.clientX, y: event.clientY });
                  }}
                />
              ))
            )}
          </div>
        </div>

        {/* Right column: detail panel */}
        <div className="col-detail">
          {effectiveSelectedAccount ? (
            <AccountDetailPanel
              quota={quota}
              key={effectiveSelectedAccount.id}
              account={effectiveSelectedAccount}
              look={accountLooks[effectiveSelectedAccount.id]}
              onLookChange={next => updateAccountLook(effectiveSelectedAccount.id, next)}
              masked={hideAllEmails || maskedAccounts.has(effectiveSelectedAccount.id)}
              onToggleMask={() => toggleMask(effectiveSelectedAccount.id)}
              onCopyEmail={() => copyAccountEmail(effectiveSelectedAccount)}
              onCopyJson={() => void copyAccountJson(effectiveSelectedAccount)}
              emailCopied={copiedEmailAccountId === effectiveSelectedAccount.id}
              switching={switchingId === effectiveSelectedAccount.id}
              onSwitch={() => void handleSwitch(effectiveSelectedAccount.id, effectiveSelectedAccount.provider)}
              onRefresh={async () => {
                try {
                  const usage = await refreshSingleUsage(effectiveSelectedAccount.id, { force: true });
                  reportRefresh(usage, effectiveSelectedAccount);
                } catch {
                  // Backend errors can be a whole HTML page — show a short, fixed message.
                  showWarmupToast(t.toast.refreshFailed, true);
                }
              }}
              onDelete={() => void handleDelete(effectiveSelectedAccount.id)}
              onRename={(newName) => renameAccount(effectiveSelectedAccount.id, newName)}
              onReauthorize={effectiveSelectedAccount.auth_mode === "chat_g_p_t" ? () => setReauthAccount(effectiveSelectedAccount) : undefined}
              onSaveSignIn={saveSignIn}
              signInError={signInErrors[effectiveSelectedAccount.id]}
              onAutoLogin={() => void runAutoLogin(effectiveSelectedAccount)}
              onClearDeactivated={() => {
                const id = effectiveSelectedAccount.id;
                invokeBackend("clear_account_deactivated", { accountId: id })
                  .then(() => loadAccounts())
                  .then((list) => refreshUsage(list))
                  .catch((err) => showWarmupToast(formatWarmupError(err), true));
              }}
              autoLoginBusy={autoLoginId !== null}
              onFetchCode={fetchLoginCode}
              renameRequest={renameRequestId}
              onRenameRequestHandled={() => setRenameRequestId(null)}
              locale={resolvedLanguage}
              t={t}
            />
          ) : (
            <div className="detail-empty">
              <div style={{ textAlign: "center" }}>
                <UserRound size={32} style={{ opacity: .4, marginBottom: 10 }} />
                <div>{locale_label("выберите аккаунт из списка слева", "select an account from the list", resolvedLanguage)}</div>
              </div>
            </div>
          )}
        </div>
      </div>
      )}

      {/* ── Overlays ───────────────────────────────────────────────────────── */}
      {contextMenu && (() => {
        const target = accounts.find((a) => a.id === contextMenu.id);
        if (!target) return null;
        return (
          <AccountContextMenu
            account={target}
            x={contextMenu.x}
            y={contextMenu.y}
            masked={hideAllEmails || maskedAccounts.has(target.id)}
            locale={resolvedLanguage}
            t={t}
            onClose={() => setContextMenu(null)}
            onSwitch={() => void handleSwitch(target.id, target.provider)}
            onRefresh={() => { void refreshSingleUsage(target.id, { force: true }).then((usage) => reportRefresh(usage, target)).catch(() => showWarmupToast(t.toast.refreshFailed, true)); }}
            onRename={() => setRenameRequestId(target.id)}
            onCopyEmail={() => copyAccountEmail(target)}
            onCopyJson={() => void copyAccountJson(target)}
            onToggleMask={() => toggleMask(target.id)}
            onReauthorize={target.auth_mode === "chat_g_p_t" ? () => {
              if (isTauriRuntime() && canAutoSignIn(target)) {
                void runAutoLogin(target);
              } else {
                setReauthAccount(target);
              }
            } : undefined}
            onDelete={() => void handleDelete(target.id)}
            look={accountLooks[target.id]}
            onLookChange={(next) => updateAccountLook(target.id, next)}
          />
        );
      })()}
      {share && (
        <ShareAccountModal
          account={share.account}
          json={share.json}
          error={share.error}
          copied={share.copied}
          removing={share.removing}
          locale={resolvedLanguage}
          copying={share.copying}
          onCopy={(includeBindings) => void copyShareJson(includeBindings)}
          onGiveAway={() => void giveAccountAway()}
          onClose={() => setShare(null)}
        />
      )}
      {isSettingsOpen && (
        <SettingsPanel
          themePreference={themePreference}
          languagePreference={languagePreference}
          t={t}
          accentPreset={accentPreset}
          palette={palette}
          fontPreset={fontPreset}
          textScale={textScale}
          cardDensity={cardDensity}
          trayModeEnabled={trayModeEnabled}
          isExportingFull={isExportingFull}
          isImportingFull={isImportingFull}
          hasCodexAccounts={providerCounts.codex > 0}
          copyAccountsLabel={providerCounts[activeProvider] > 0
            ? locale_label(`Скопировать входы ${activeProvider === "claude" ? "Claude" : "Codex"}`, `Copy ${activeProvider === "claude" ? "Claude" : "Codex"} sign-ins`, resolvedLanguage)
            : ""}
          onThemeChange={setThemePreference}
          onLanguageChange={setLanguagePreference}
          onAccentChange={setAccentPreset}
          onPaletteChange={(p) => { setPalette(p); setAccentPreset(palettes[p].accent); }}
          onFontChange={setFontPreset}
          onTextScaleChange={setTextScale}
          onCardDensityChange={setCardDensity}
          onTrayModeChange={setTrayModeEnabled}
          onClose={() => setIsSettingsOpen(false)}
          onOpenImportSlim={() => { setIsSettingsOpen(false); openImportSlimTextModal(); }}
          onExportSlim={() => { setIsSettingsOpen(false); void handleExportSlimText(); }}
          onCopyAccounts={() => void copyAllJson()}
          onImportFull={(passphrase) => void handleImportFullFile(passphrase)}
          onExportFull={(passphrase) => void handleExportFullFile(passphrase)}
          onCopyLog={() => {
            const ru = resolvedLanguage === "ru";
            invokeBackend<string>("read_app_log", { lines: 300 })
              .then((text) => navigator.clipboard.writeText(text))
              .then(() => showWarmupToast(ru ? "Журнал скопирован" : "Log copied"))
              .catch((err) => showWarmupToast(formatWarmupError(err), true));
          }}
          onBackupsRestored={() => { void reloadRestoredProfiles().catch((err) => showWarmupToast(errText(err), true)); }}
          onToast={(message, isError, ms) => showWarmupToast(message, isError, ms)}
        />
      )}

      {(["codex", "claude"] as const).map((provider) => <AddAccountModal
        key={provider}
        isOpen={addProvider === provider}
        notification={addProvider === provider ? warmupToast : null}
        onNotificationOutlet={addProvider === provider && !reauthAccount ? setAccountDialogNotifications : undefined}
        onClose={() => setAddProvider((open) => open === provider ? null : open)}
        onDraftChange={provider === "codex" ? setCodexDraft : setClaudeDraft}
        onImportFile={importFromFile}
        onImportClaudeFile={importClaudeFromFile}
        onAddClaudeFromSession={async name => { const added = await addClaudeFromActiveSession(name); setClaudeDetected(false); setClaudeUnknownToast(false); return added; }}
        onClearClaudeSession={clearClaudeActiveSession}
        onStartOAuth={startManualOAuth}
        onOAuthFinished={finishManualOAuth}
        onCompleteOAuth={completeOAuthLogin}
        onCancelOAuth={cancelOAuthLogin}
        onImportJson={handleImportAccountJson}
        onFetchCode={fetchLoginCode}
        onSaveMail={setAccountMail}
        onSaveAccountPassword={(id, accountPassword) => saveSignIn(id, { accountPassword })}
        onCheckMail={checkMailLogin}
        provider={provider}
        locale={resolvedLanguage}
      />)}

      <AddAccountModal
        isOpen={reauthAccount !== null}
        notification={reauthAccount ? warmupToast : null}
        onNotificationOutlet={reauthAccount ? setAccountDialogNotifications : undefined}
        mode="reauthorize"
        lockedAccountName={reauthAccount?.name}
        onClose={() => setReauthAccount(null)}
        onImportFile={importFromFile}
        onImportClaudeFile={importClaudeFromFile}
        onAddClaudeFromSession={async name => { const added = await addClaudeFromActiveSession(name); setClaudeDetected(false); setClaudeUnknownToast(false); return added; }}
        onClearClaudeSession={clearClaudeActiveSession}
        onStartOAuth={startManualOAuth}
        onOAuthFinished={finishManualOAuth}
        onCompleteOAuth={() => {
          if (!reauthAccount) return Promise.reject(new Error("No account"));
          return completeOAuthReauth(reauthAccount.id);
        }}
        onCancelOAuth={cancelOAuthLogin}
        onFetchCode={fetchLoginCode}
        onSaveMail={setAccountMail}
        onCheckMail={checkMailLogin}
        mailAccountId={reauthAccount?.id}
        savedMailAddress={reauthAccount?.mail_address}
        locale={resolvedLanguage}
      />

      {isConfigModalOpen && (
        <ConfigModal
          mode={configModalMode}
          payload={configPayload}
          error={configModalError}
          loading={configModalMode === "slim_export" ? isExportingSlim : isImportingSlim}
          copied={configCopied}
          t={t}
          onClose={() => setIsConfigModalOpen(false)}
          onPayloadChange={setConfigPayload}
          onSubmit={() => void handleImportSlimText()}
          onCopy={() => {
            if (!configPayload) return;
            void navigator.clipboard.writeText(configPayload).then(() => {
              setConfigCopied(true);
              setTimeout(() => setConfigCopied(false), 1500);
            }).catch(() => { setConfigModalError(resolvedLanguage === "ru" ? "Буфер обмена недоступен." : "Clipboard unavailable."); });
          }}
        />
      )}

      {accountAction && <ActionDialog action={accountAction} cancel={t.common.cancel} onClose={() => setAccountAction(null)} />}

      {/* Toasts */}
      <div className="toast-wrap" aria-live="polite">
        {warmupToast && !addProvider && !reauthAccount && (
          <div className={"toast" + (warmupToast.isError ? " toast--bad" : " toast--ok")}>
            {warmupToast.isError ? <AlertTriangle size={16} style={{ color: "var(--bad)" }} /> : <Check size={16} style={{ color: "var(--ok)" }} />}
            <span>{warmupToast.message}</span>
          </div>
        )}
        {codexUnknownToast && (() => {
          const ru = resolvedLanguage === "ru";
          const autoName = nextAutoAccountName();
          return (
            <div className="toast toast--warn" style={{ gap: 10 }}>
              <AlertTriangle size={16} style={{ color: "var(--warn)", flexShrink: 0 }} />
              <span style={{ flex: 1, minWidth: 0 }}>
                {ru ? "Найден аккаунт Codex, которого нет в списке" : "Codex is signed into an account that is not in the list"}
              </span>
              <button
                type="button"
                className="btn btn--md"
                style={{ flexShrink: 0 }}
                onClick={() => {
                  setCodexUnknownToast(false);
                  addCodexFromActiveSession(autoName)
                    .then(() => showWarmupToast(ru ? `Добавлен «${autoName}» — переименуй по правому клику` : `Added “${autoName}” — rename it from the right-click menu`))
                    .catch((err) => showWarmupToast(formatWarmupError(err), true));
                }}
              >
                {ru ? `Добавить как «${autoName}»` : `Add as “${autoName}”`}
              </button>
              <button
                type="button"
                className="icon-btn icon-btn--sm" aria-label={t.common.close}
                onClick={() => setCodexUnknownToast(false)}
              ><X size={14} /></button>
            </div>
          );
        })()}
        {claudeUnknownToast && (() => {
          const activeClaudeName = accounts.find(a => a.provider === "claude" && a.is_active)?.name;
          const ru = resolvedLanguage === "ru";
          return (
            <div className="toast toast--warn" style={{ gap: 10 }}>
              <AlertTriangle size={16} style={{ color: "var(--warn)", flexShrink: 0 }} />
              <span style={{ flex: 1, minWidth: 0 }}>
                {ru ? "Обнаружены новые учётные данные Claude" : "New Claude credentials detected"}
              </span>
              {activeClaudeName && (
                <button
                  type="button"
                  className="btn btn--md"
                  style={{ flexShrink: 0 }}
                  onClick={() => {
                    setClaudeUnknownToast(false);
                    updateActiveClaudeFromFile().catch(console.error);
                  }}
                >
                  {ru ? `Обновить «${activeClaudeName}»` : `Update "${activeClaudeName}"`}
                </button>
              )}
              <button
                type="button"
                className="btn btn--md btn--ghost"
                style={{ flexShrink: 0 }}
                onClick={() => { setClaudeUnknownToast(false); setAddProvider("claude"); setActiveProvider("claude"); }}
              >
                {ru ? "Добавить новый" : "Add new"}
              </button>
              <button
                type="button"
                className="icon-btn icon-btn--sm" aria-label={t.common.close}
                onClick={() => setClaudeUnknownToast(false)}
              ><X size={14} /></button>
            </div>
          );
        })()}
        <UpdateChecker locale={resolvedLanguage} outlet={accountDialogNotifications} />
      </div>
    </div>
  );
}

export default App;
