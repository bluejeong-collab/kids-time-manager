export const BUTTON_THEMES = [
  { id: 'cobalt', label: '코발트 블루', color: '#2563EB' },
  { id: 'mint', label: '에메랄드 민트', color: '#0D9488' },
  { id: 'indigo', label: '딥 인디고', color: '#4F46E5' },
  { id: 'coral', label: '선셋 코랄', color: '#EA580C' },
  { id: 'rose', label: '로즈 핑크', color: '#E11D48' },
];

const MODE_KEY = 'ktm_color_mode'; // 'system' | 'light' | 'dark'
const ACCENT_KEY = 'ktm_button_theme';

export function getColorModePreference() {
  const val = localStorage.getItem(MODE_KEY);
  return ['system', 'light', 'dark'].includes(val) ? val : 'system';
}

export function getResolvedColorScheme() {
  const pref = getColorModePreference();
  if (pref === 'light' || pref === 'dark') return pref;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyColorMode(pref = getColorModePreference()) {
  if (['system', 'light', 'dark'].includes(pref)) {
    localStorage.setItem(MODE_KEY, pref);
  }
  const resolved = pref === 'light' || pref === 'dark' ? pref : window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && !document.body?.classList?.contains('is-overtime-screen')) {
    meta.setAttribute('content', resolved === 'dark' ? '#111318' : '#F8F7F3');
  }
  return resolved;
}

export function toggleQuickDarkLight() {
  const currentResolved = getResolvedColorScheme();
  const next = currentResolved === 'dark' ? 'light' : 'dark';
  return applyColorMode(next);
}

export function applyButtonTheme(themeId) {
  const valid = BUTTON_THEMES.some((t) => t.id === themeId) ? themeId : 'cobalt';
  document.documentElement.dataset.accent = valid;
  localStorage.setItem(ACCENT_KEY, valid);
  return valid;
}

export function initTheme() {
  applyColorMode(getColorModePreference());
  const cachedAccent = localStorage.getItem(ACCENT_KEY) || 'cobalt';
  document.documentElement.dataset.accent = BUTTON_THEMES.some((t) => t.id === cachedAccent) ? cachedAccent : 'cobalt';

  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if (getColorModePreference() === 'system') {
      applyColorMode('system');
    }
  });
}
