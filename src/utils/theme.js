export const DESIGN_STYLES = [
  { id: 'liquid', badge: 'A안', label: '리퀴드 글래스', desc: 'iOS 26 반투명 유리' },
  { id: 'linear', badge: 'B안', label: '리니어 벤토', desc: '1px 보더 · 글로우' },
  { id: 'fintech', badge: 'C안', label: '네오 핀테크', desc: '여백 · 면 분할' },
];

export const BUTTON_THEMES = [
  { id: 'cobalt', label: '코발트 블루', color: '#2563EB' },
  { id: 'mint', label: '에메랄드 민트', color: '#0D9488' },
  { id: 'indigo', label: '딥 인디고', color: '#4F46E5' },
  { id: 'coral', label: '선셋 코랄', color: '#EA580C' },
  { id: 'rose', label: '로즈 핑크', color: '#E11D48' },
];

const STYLE_KEY = 'ktm_design_style'; // 'liquid' | 'linear' | 'fintech'
const MODE_KEY = 'ktm_color_mode'; // 'system' | 'light' | 'dark'
const ACCENT_KEY = 'ktm_button_theme';

function getThemeColorMetaValue(styleId, resolvedTheme) {
  if (resolvedTheme === 'dark') {
    if (styleId === 'linear') return '#09090b';
    if (styleId === 'fintech') return '#101317';
    return '#090d16';
  }
  if (styleId === 'linear') return '#fafafa';
  if (styleId === 'fintech') return '#f2f4f6';
  return '#eef3fb';
}

export function getDesignStylePreference() {
  const val = localStorage.getItem(STYLE_KEY);
  return DESIGN_STYLES.some((s) => s.id === val) ? val : 'liquid';
}

export function applyDesignStyle(styleId = getDesignStylePreference()) {
  const valid = DESIGN_STYLES.some((s) => s.id === styleId) ? styleId : 'liquid';
  localStorage.setItem(STYLE_KEY, valid);
  document.documentElement.dataset.style = valid;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && !document.body?.classList?.contains('is-overtime-screen')) {
    meta.setAttribute('content', getThemeColorMetaValue(valid, getResolvedColorScheme()));
  }
  return valid;
}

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
  const resolved =
    pref === 'light' || pref === 'dark'
      ? pref
      : window.matchMedia?.('(prefers-color-scheme: dark)').matches
        ? 'dark'
        : 'light';
  document.documentElement.dataset.theme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && !document.body?.classList?.contains('is-overtime-screen')) {
    meta.setAttribute('content', getThemeColorMetaValue(getDesignStylePreference(), resolved));
  }
  return resolved;
}

export function toggleQuickDarkLight() {
  const currentResolved = getResolvedColorScheme();
  const next = currentResolved === 'dark' ? 'light' : 'dark';
  return applyColorMode(next);
}

export function getButtonThemePreference() {
  const val = localStorage.getItem(ACCENT_KEY);
  return BUTTON_THEMES.some((t) => t.id === val) ? val : 'cobalt';
}

export function applyButtonTheme(themeId = getButtonThemePreference()) {
  const valid = BUTTON_THEMES.some((t) => t.id === themeId) ? themeId : 'cobalt';
  document.documentElement.dataset.accent = valid;
  localStorage.setItem(ACCENT_KEY, valid);
  return valid;
}

export function initTheme() {
  applyDesignStyle(getDesignStylePreference());
  applyColorMode(getColorModePreference());
  applyButtonTheme(getButtonThemePreference());

  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if (getColorModePreference() === 'system') {
      applyColorMode('system');
    }
  });
}
