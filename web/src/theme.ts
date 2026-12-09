export type ThemeName = "light" | "dark";

export const THEME_KEY = "infinite-arms:theme";
export const CLIENT_VIEW_KEY = "infinite-arms:client-view";

export function readTheme(): ThemeName {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    /* private mode */
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyTheme(theme: ThemeName): void {
  document.documentElement.setAttribute("data-theme", theme);
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* private mode */
  }
}

export function readClientView(): boolean {
  try {
    return localStorage.getItem(CLIENT_VIEW_KEY) === "1";
  } catch {
    return false;
  }
}

export function applyClientView(on: boolean): void {
  document.documentElement.setAttribute("data-client-view", on ? "on" : "off");
  try {
    localStorage.setItem(CLIENT_VIEW_KEY, on ? "1" : "0");
  } catch {
    /* private mode */
  }
}
