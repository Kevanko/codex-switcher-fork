import {
  type ThemePreference,
  type LanguagePreference,
  type AppText,
  translations,
} from "../i18n";
import {
  type AccentPreset,
  type Palette,
  type FontPreset,
  type TextScale,
  type CardDensity,
  palettes,
  accentPresets,
  fontPresets,
  textScales,
  cardDensityLabels,
} from "../lib/appearance";
import { useState, useEffect, useRef, type ElementType } from "react";
import {
  X,
  Monitor,
  Sun,
  Moon,
  Download,
  Upload,
  Copy,
  Database,
  FolderInput,
} from "lucide-react";
import { BackupsList } from "./BackupsList";
import { dismissAfterFade } from "./ModalDialog";


// ── Settings Panel ─────────────────────────────────────────────────────────────
export function SettingsPanel({
  themePreference,
  languagePreference,
  t,
  accentPreset,
  palette,
  fontPreset,
  textScale,
  cardDensity,
  trayModeEnabled,
  isExportingFull,
  isImportingFull,
  hasCodexAccounts,
  copyAccountsLabel,
  onThemeChange,
  onLanguageChange,
  onAccentChange,
  onPaletteChange,
  onFontChange,
  onTextScaleChange,
  onCardDensityChange,
  onTrayModeChange,
  onClose,
  onOpenImportSlim,
  onExportSlim,
  onCopyAccounts,
  onImportFull,
  onExportFull,
  onCopyLog,
  onBackupsRestored,
  onToast,
}: {
  themePreference: ThemePreference;
  languagePreference: LanguagePreference;
  t: AppText;
  accentPreset: AccentPreset;
  palette: Palette;
  fontPreset: FontPreset;
  textScale: TextScale;
  cardDensity: CardDensity;
  trayModeEnabled: boolean;
  isExportingFull: boolean;
  isImportingFull: boolean;
  hasCodexAccounts: boolean;
  copyAccountsLabel: string;
  onThemeChange: (theme: ThemePreference) => void;
  onLanguageChange: (lang: LanguagePreference) => void;
  onAccentChange: (preset: AccentPreset) => void;
  onPaletteChange: (p: Palette) => void;
  onFontChange: (f: FontPreset) => void;
  onTextScaleChange: (s: TextScale) => void;
  onCardDensityChange: (d: CardDensity) => void;
  onTrayModeChange: (e: boolean) => void;
  onClose: () => void;
  onOpenImportSlim: () => void;
  onExportSlim: () => void;
  onCopyAccounts: () => void;
  onImportFull: (passphrase: string) => void;
  onExportFull: (passphrase: string) => void;
  onCopyLog: () => void;
  onBackupsRestored: () => void;
  onToast: (message: string, isError?: boolean, ms?: number) => void;
}) {
  const ru = t === translations.ru;
  const [backupPassword, setBackupPassword] = useState("");
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement;
    panelRef.current?.querySelector("button")?.focus();
    const handleKey = (event: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        dismissAfterFade(panelRef.current, onCloseRef.current);
      } else if (event.key === "Tab") {
        const panel = panelRef.current;
        const controls = panel?.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [href]");
        const first = controls?.[0];
        const last = controls?.[controls.length - 1];
        if (!first || !last) return;
        const current = document.activeElement;
        if (!panel?.contains(current) || current === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("keydown", handleKey);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return (
    <>
      <div className="scrim is-below-bar" onClick={() => dismissAfterFade(panelRef.current, onClose)} />
      <div ref={panelRef} className="panel is-below-bar" role="dialog" aria-modal="true" aria-label={t.settings.title}>
        <div className="panel-head">
          <div>
            <div className="panel-title">{t.settings.title}</div>
            <div className="panel-sub">{t.settings.subtitle}</div>
          </div>
          <button type="button" className="icon-btn icon-btn--md" onClick={() => dismissAfterFade(panelRef.current, onClose)} title={t.common.close}>
            <X size={17} />
          </button>
        </div>
        <div className="panel-body">

          {/* Language */}
          <div className="setting">
            <div className="setting-label">{t.settings.language}</div>
            <div className="setting-hint">{t.settings.languageHint}</div>
            <div className="segmented">
              {([["system", t.common.auto], ["ru", t.settings.russian], ["en", t.settings.english]] as [LanguagePreference, string][]).map(([v, l]) => (
                <button key={v} type="button" className={"seg-opt" + (languagePreference === v ? " is-active" : "")} onClick={() => onLanguageChange(v)}>{l}</button>
              ))}
            </div>
          </div>

          {/* Theme */}
          <div className="setting">
            <div className="setting-label">{t.settings.theme}</div>
            <div className="setting-hint">{t.settings.themeHint}</div>
            <div className="segmented">
              {([["system", t.common.auto, Monitor], ["light", t.common.light, Sun], ["dark", t.common.dark, Moon]] as [ThemePreference, string, ElementType][]).map(([v, l, Icon]) => (
                <button key={v} type="button" className={"seg-opt" + (themePreference === v ? " is-active" : "")} onClick={() => onThemeChange(v)}>
                  <Icon size={14} />{l}
                </button>
              ))}
            </div>
          </div>

          {/* Palette */}
          <div className="setting">
            <div className="setting-label">{ru ? "Палитра" : "Palette"}</div>
            <div className="setting-hint">{ru ? "Цвета фона и текста. Светлая/тёмная — по настройке темы выше." : "Background and text colours. Light/dark follows the theme above."}</div>
            <div className="swatches">
              {(Object.entries(palettes) as [Palette, typeof palettes[Palette]][]).map(([id, meta]) => (
                <button key={id} type="button" className={"swatch-btn" + (palette === id ? " is-active" : "")} onClick={() => onPaletteChange(id)}>
                  <span className="swatch-dot" style={{ background: `linear-gradient(135deg, ${meta.swatch[0]} 50%, ${meta.swatch[1]} 50%)`, boxShadow: `0 0 0 2px ${accentPresets[meta.accent].accent}` }} />
                  {meta.label}
                </button>
              ))}
            </div>
          </div>

          {/* Font */}
          <div className="setting">
            <div className="setting-label">{ru ? "Шрифт" : "Font"}</div>
            <div className="setting-hint">{ru ? "Только системные шрифты — работает офлайн." : "System fonts only — works offline."}</div>
            <div className="swatches">
              {(Object.entries(fontPresets) as [FontPreset, typeof fontPresets[FontPreset]][]).map(([id, meta]) => (
                <button key={id} type="button" className={"swatch-btn" + (fontPreset === id ? " is-active" : "")} style={{ fontFamily: meta.family }} onClick={() => onFontChange(id)}>
                  Aa {meta.label}
                </button>
              ))}
            </div>
          </div>

          {/* Text size */}
          <div className="setting">
            <div className="setting-label">{ru ? "Размер текста" : "Text size"}</div>
            <div className="segmented">
              {(Object.keys(textScales) as TextScale[]).map((k) => (
                <button key={k} type="button" className={"seg-opt" + (textScale === k ? " is-active" : "")} onClick={() => onTextScaleChange(k)}>
                  {k.toUpperCase()}
                </button>
              ))}
            </div>
          </div>

          {/* Accent */}
          <div className="setting">
            <div className="setting-label">{t.settings.accent}</div>
            <div className="setting-hint">{t.settings.accentHint}</div>
            <div className="swatches">
              {(Object.entries(accentPresets) as [AccentPreset, typeof accentPresets[AccentPreset]][]).map(([preset, meta]) => (
                <button key={preset} type="button" className={"swatch-btn" + (accentPreset === preset ? " is-active" : "")} onClick={() => onAccentChange(preset)}>
                  <span className="swatch-dot" style={{ background: meta.accent }} />
                  {meta.label}
                </button>
              ))}
            </div>
          </div>

          {/* Density */}
          <div className="setting">
            <div className="setting-label">{t.settings.density}</div>
            <div className="setting-hint">{t.settings.densityHint}</div>
            <div className="segmented">
              {(Object.keys(cardDensityLabels) as CardDensity[]).map((d) => (
                <button key={d} type="button" className={"seg-opt" + (cardDensity === d ? " is-active" : "")} onClick={() => onCardDensityChange(d)}>
                  {t.density[d]}
                </button>
              ))}
            </div>
          </div>

          {/* Tray mode */}
          <div className="setting">
            <div className="setting-label">{t.settings.trayMode}</div>
            <div className="setting-hint">{t.settings.trayModeHint}</div>
            <button type="button" className={"seg-opt" + (trayModeEnabled ? " is-active" : "")} style={{ width: "100%", justifyContent: "flex-start" }} onClick={() => onTrayModeChange(!trayModeEnabled)}>
              <Monitor size={14} /> {t.settings.minimizeToTray}
            </button>
          </div>

          <div className="setting">
            <div className="setting-label">{ru ? "Перенос на другой ПК" : "Move to another computer"}</div>
            <div className="setting-hint">
              {ru ? "Файл для переноса на другой ПК включает аккаунты, сохранённые пароли и ключи 2FA."
                : "The file for moving to another PC includes accounts, saved passwords, and 2FA keys."}
            </div>
            <label className="setting-hint">
              {ru ? "Пароль файла (от 8 символов при сохранении)" : "File password (at least 8 characters to save)"}
              <input className="ui-input" type="password" autoComplete="off"
                value={backupPassword} onChange={(event) => setBackupPassword(event.target.value)} />
            </label>
            <div className="settings-actions-grid">
              <button type="button" className="btn btn--ghost btn--md"
                onClick={() => onExportFull(backupPassword)}
                disabled={isExportingFull || isImportingFull || [...backupPassword.trim()].length < 8}>
                <Database size={14} /> {isExportingFull ? t.settings.exportingBackup : t.settings.exportBackup}
              </button>
              <button type="button" className="btn btn--ghost btn--md" onClick={() => onImportFull(backupPassword)} disabled={isImportingFull || isExportingFull}>
                <FolderInput size={14} /> {isImportingFull ? t.settings.importingBackup : t.settings.importBackup}
              </button>
            </div>
            <div className="setting-label backup-heading">{ru ? "Локальные снимки" : "Local snapshots"}</div>
            <BackupsList ru={ru} onRestored={onBackupsRestored} onToast={onToast} />
          </div>

          <div className="setting">
            <div className="setting-label">{ru ? "Передача аккаунта" : "Share an account"}</div>
            <div className="setting-hint">{ru
              ? "Для одного профиля открой его карточку и нажми «Передать аккаунт». Там можно выбрать, какие данные включить."
              : "Open a profile and choose Share account to select which details to include."}</div>
            <details className="transfer-options">
              <summary>{ru ? "Дополнительно · текст и JSON" : "Advanced · text and JSON"}</summary>
            <div className="setting-hint">{t.settings.accountHint}</div>
            <div className="settings-actions-grid">
              <button type="button" className="btn btn--ghost btn--md" onClick={onExportSlim} disabled={!hasCodexAccounts}>
                <Download size={14} /> {t.settings.exportSlim}
              </button>
              <button type="button" className="btn btn--ghost btn--md" onClick={onOpenImportSlim}>
                <Upload size={14} /> {t.settings.importSlim}
              </button>
              {copyAccountsLabel && <button type="button" className="btn btn--ghost btn--md" onClick={onCopyAccounts}>
                <Copy size={14} /> {copyAccountsLabel}
              </button>}
            </div>
            </details>
          </div>

          {/* Diagnostics */}
          <div className="setting">
            <div className="setting-label">{ru ? "Журнал ошибок" : "Error log"}</div>
            <div className="setting-hint">{ru ? "Журнал содержит ошибки и этапы автоматического входа." : "The log contains errors and automatic sign-in steps."}</div>
            <button type="button" className="btn btn--ghost btn--md btn--full" onClick={onCopyLog}>
              <Copy size={14} /> {ru ? "Скопировать журнал" : "Copy the log"}
            </button>
          </div>

          <div className="setting-hint">
            {t.settings.note}
            <div style={{ marginTop: 8 }}>Codex Switcher v{__APP_VERSION__}</div>
          </div>
        </div>
      </div>
    </>
  );
}
