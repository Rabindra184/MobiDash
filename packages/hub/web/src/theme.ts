// The colour theme: Light, Dark, or System (follow the operating system). The choice is kept in
// this browser only and applied as `data-theme` on <html>; System sets no attribute, so the
// stylesheet's prefers-color-scheme rule decides.

export type Theme = 'light' | 'dark' | 'system';

const KEY = 'xenon.theme';

export function getTheme(): Theme {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  if (theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', theme);
}

export function setTheme(theme: Theme): void {
  try {
    if (theme === 'system') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, theme);
  } catch {
    // Private windows may refuse storage: the choice then lasts until the page closes.
  }
  applyTheme(theme);
}
