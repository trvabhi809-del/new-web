export const THEMES = [
  { id: "ocean", label: "Ocean", description: "Default blue", accent: "#1286c3", soft: "#eef8fb" },
  { id: "emerald", label: "Emerald", description: "Fresh green", accent: "#15875f", soft: "#ecf8f2" },
  { id: "violet", label: "Violet", description: "Calm purple", accent: "#7c3aed", soft: "#f3effd" },
  { id: "amber", label: "Amber", description: "Warm orange", accent: "#c77a12", soft: "#fdf5e8" },
  { id: "slate", label: "Slate", description: "Muted graphite", accent: "#3b4d5c", soft: "#eef2f4" },
  { id: "dark", label: "Dark", description: "Night mode", accent: "#2e96cc", soft: "#17303d" },
] as const;

export type ThemeId = (typeof THEMES)[number]["id"];

const themeStorageKey = "fleetx-theme";
const defaultThemeId: ThemeId = "ocean";

export function getStoredTheme(): ThemeId {
  try {
    const stored = window.localStorage.getItem(themeStorageKey);
    return THEMES.some((theme) => theme.id === stored) ? (stored as ThemeId) : defaultThemeId;
  } catch {
    return defaultThemeId;
  }
}

export function applyTheme(id: ThemeId) {
  document.documentElement.dataset.theme = id;
  try {
    window.localStorage.setItem(themeStorageKey, id);
  } catch {}
}
