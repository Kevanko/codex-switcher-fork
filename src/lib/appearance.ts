


export type AccentPreset = "green" | "cyan" | "blue" | "amber" | "rose" | "clay" | "frost" | "mauve";
export type Palette = "graphite" | "clay" | "nord" | "mocha";
export type FontPreset = "plex" | "system" | "serif" | "mono" | "geometric";
export type TextScale = "s" | "m" | "l" | "xl";

export type CardDensity = "compact" | "comfortable" | "detailed";

export const accentPresets: Record<
  AccentPreset,
  { label: string; accent: string; soft: string; strong: string; border: string; glow: string; contrast: string }
> = {
  green:  { label: "Signal green",  accent: "#18a872", soft: "rgba(24,168,114,.15)", strong: "rgba(24,168,114,.24)", border: "rgba(24,168,114,.32)", glow: "rgba(24,168,114,.2)",  contrast: "#081c13" },
  cyan:   { label: "Cyan glass",    accent: "#18a0c8", soft: "rgba(24,160,200,.15)", strong: "rgba(24,160,200,.24)", border: "rgba(24,160,200,.32)", glow: "rgba(24,160,200,.2)",  contrast: "#051922" },
  blue:   { label: "Control blue",  accent: "#3e7ce9", soft: "rgba(62,124,233,.15)", strong: "rgba(62,124,233,.24)", border: "rgba(62,124,233,.32)", glow: "rgba(62,124,233,.2)",  contrast: "#071022" },
  amber:  { label: "Amber focus",   accent: "#d88b22", soft: "rgba(216,139,34,.16)", strong: "rgba(216,139,34,.24)", border: "rgba(216,139,34,.34)", glow: "rgba(216,139,34,.2)",  contrast: "#211305" },
  rose:   { label: "Rose pulse",    accent: "#d15a7d", soft: "rgba(209,90,125,.16)", strong: "rgba(209,90,125,.24)", border: "rgba(209,90,125,.34)", glow: "rgba(209,90,125,.21)", contrast: "#240b16" },
  clay:   { label: "Clay",          accent: "#d97757", soft: "rgba(217,119,87,.16)", strong: "rgba(217,119,87,.24)", border: "rgba(217,119,87,.34)", glow: "rgba(217,119,87,.2)",  contrast: "#23110a" },
  frost:  { label: "Frost",         accent: "#5e81ac", soft: "rgba(94,129,172,.16)", strong: "rgba(94,129,172,.24)", border: "rgba(94,129,172,.34)", glow: "rgba(94,129,172,.2)",  contrast: "#071321" },
  mauve:  { label: "Mauve",         accent: "#9d6cf0", soft: "rgba(157,108,240,.16)", strong: "rgba(157,108,240,.24)", border: "rgba(157,108,240,.34)", glow: "rgba(157,108,240,.2)", contrast: "#180b2d" },
};

// Each palette suggests an accent; picking the palette applies it, and the
// accent can still be changed afterwards.
export const palettes: Record<Palette, { label: string; swatch: [string, string]; accent: AccentPreset }> = {
  graphite: { label: "Graphite", swatch: ["#0d1014", "#e9ecef"], accent: "green" },
  clay:     { label: "Clay",     swatch: ["#262624", "#f0eee6"], accent: "clay" },
  nord:     { label: "Nord",     swatch: ["#2e3440", "#e5e9f0"], accent: "frost" },
  mocha:    { label: "Mocha",    swatch: ["#1e1e2e", "#eff1f5"], accent: "mauve" },
};

export const fontPresets: Record<FontPreset, { label: string; family: string }> = {
  plex:      { label: "Plex",      family: '"IBM Plex Sans", "Segoe UI", sans-serif' },
  system:    { label: "System",    family: '"Segoe UI Variable Text", "Segoe UI", system-ui' },
  serif:     { label: "Serif",     family: '"Tiempos Text", Charter, Cambria, Georgia, serif' },
  mono:      { label: "Mono",      family: '"Cascadia Code", Consolas, monospace' },
  geometric: { label: "Geometric", family: 'Bahnschrift, "Segoe UI", sans-serif' },
};

export const textScales: Record<TextScale, number> = { s: 0.92, m: 1, l: 1.1, xl: 1.22 };

export const cardDensityLabels: Record<CardDensity, string> = {
  compact: "Compact",
  comfortable: "Comfortable",
  detailed: "Detailed",
};
