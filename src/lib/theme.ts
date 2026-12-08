export type ThemeMode = 'auto' | 'light' | 'dark';

export const THEME_STORAGE_KEY = 'mon-cahier-theme-mode';
const LEGACY_THEME_STORAGE_KEY = 'mon-cahier-theme';

export const THEME_COLORS = {
  light: '#f7f6f3',
  dark: '#090c12',
} as const;

export const THEME_MODE_LABELS: Record<ThemeMode, string> = {
  auto: 'Auto',
  light: 'Jour',
  dark: 'Nuit',
};

export const THEME_MODE_TITLES: Record<ThemeMode, string> = {
  auto: "Mode automatique (suit l'appareil)",
  light: 'Mode jour',
  dark: 'Mode nuit',
};

let switchTimer: number | null = null;

export function getSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

export function getStoredThemeMode(): ThemeMode {
  if (typeof window === 'undefined') return 'auto';
  try {
    // Clean up legacy binary key so returning users get automatic OS switching by default
    if (window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY) !== null) {
      window.localStorage.removeItem(LEGACY_THEME_STORAGE_KEY);
    }
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'auto' || raw === 'light' || raw === 'dark') {
      return raw;
    }
  } catch {
    // Ignore storage access errors in restricted browsers/iframes
  }
  return 'auto';
}

export function saveThemeMode(mode: ThemeMode): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Ignore storage write errors
  }
}

export function resolveIsDark(mode: ThemeMode, systemDark = getSystemPrefersDark()): boolean {
  if (mode === 'auto') return systemDark;
  return mode === 'dark';
}

export function cycleThemeMode(current: ThemeMode): ThemeMode {
  if (current === 'auto') return 'light';
  if (current === 'light') return 'dark';
  return 'auto';
}

export function applyThemeToDocument(isDark: boolean, animate = false): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (animate && !prefersReducedMotion) {
    root.classList.add('theme-switching');
    if (switchTimer !== null) {
      window.clearTimeout(switchTimer);
    }
    switchTimer = window.setTimeout(() => {
      root.classList.remove('theme-switching');
      switchTimer = null;
    }, 280);
  }

  root.classList.toggle('dark', isDark);

  // Sync browser/PWA status bar color live
  const targetColor = isDark ? THEME_COLORS.dark : THEME_COLORS.light;
  const metas = document.querySelectorAll('meta[name="theme-color"]');
  if (metas.length > 0) {
    metas.forEach((meta) => meta.setAttribute('content', targetColor));
  } else {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    meta.setAttribute('content', targetColor);
    document.head.appendChild(meta);
  }
}

export function subscribeSystemTheme(onChange: (isDark: boolean) => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const handler = (event: MediaQueryListEvent) => onChange(event.matches);

  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }
  // Safari < 14 fallback
  mq.addListener(handler);
  return () => mq.removeListener(handler);
}
