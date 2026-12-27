export const DESIGN_STYLES = [
  { id: 'liquid', badge: 'A안', label: '리퀴드 글래스', desc: '3D 입체 투명 유리 · 오로라' },
  { id: 'puck', badge: 'B안', label: '소프트 퍽', desc: '쿨그레이 입체 보더 · 음양각' },
  { id: 'pop', badge: 'C안', label: '네오 팝 블록', desc: '굵은 테두리 · 3D 아케이드' },
  { id: 'dot', badge: 'D안', label: '도트 매트릭스', desc: '크림 페이퍼 · LED 도트' },
];

export const BUTTON_THEMES = [
  { id: 'cobalt', label: '코발트 블루', color: '#2563EB' },
  { id: 'mint', label: '에메랄드 민트', color: '#0D9488' },
  { id: 'indigo', label: '딥 인디고', color: '#4F46E5' },
  { id: 'coral', label: '선셋 코랄', color: '#EA580C' },
  { id: 'rose', label: '로즈 핑크', color: '#E11D48' },
];

const STYLE_KEY = 'ktm_design_style'; // 'liquid' | 'puck' | 'pop' | 'dot'
const MODE_KEY = 'ktm_color_mode'; // 'system' | 'light' | 'dark'
const ACCENT_KEY = 'ktm_button_theme';

const LEGACY_STYLE_MAP = {
  linear: 'puck',
  fintech: 'pop',
};

export function normalizeDesignStyle(val) {
  if (!val) return 'liquid';
  const mapped = LEGACY_STYLE_MAP[val] || val;
  return DESIGN_STYLES.some((s) => s.id === mapped) ? mapped : 'liquid';
}

export function getThemeColorMetaValue(styleId, resolvedTheme) {
  const normalized = normalizeDesignStyle(styleId);
  if (resolvedTheme === 'dark') {
    if (normalized === 'puck') return '#1c1f26';
    if (normalized === 'pop') return '#151821';
    if (normalized === 'dot') return '#171412';
    return '#070b15';
  }
  if (normalized === 'puck') return '#e4e7ec';
  if (normalized === 'pop') return '#fffbeb';
  if (normalized === 'dot') return '#faf2e0';
  return '#dce9fc';
}

export function getDesignStylePreference() {
  const raw = localStorage.getItem(STYLE_KEY);
  return normalizeDesignStyle(raw);
}

export function applyDesignStyle(styleId = getDesignStylePreference()) {
  const valid = normalizeDesignStyle(styleId);
  localStorage.setItem(STYLE_KEY, valid);
  document.documentElement.dataset.style = valid;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && !document.body?.classList?.contains('is-overtime-screen')) {
    meta.setAttribute('content', getThemeColorMetaValue(valid, getResolvedColorScheme()));
  }
  return valid;
}

export function renderDesignStylePicker(curStyle) {
  const activeStyle = normalizeDesignStyle(curStyle);
  return `
    <div class="style-picker-grid">
      ${DESIGN_STYLES.map(
        (st) => `
          <button type="button" class="style-option-card is-preview-${st.id} ${activeStyle === st.id ? 'active' : ''}" data-action="set-design-style" data-val="${st.id}">
            <div class="style-option-head">
              <span class="style-option-badge">${st.badge}</span>
              <span class="style-option-mini is-${st.id}" aria-hidden="true">
                <span class="mini-card">
                  <span class="mini-dot"></span>
                  <span class="mini-bar"></span>
                </span>
              </span>
            </div>
            <div class="style-option-title">${st.label}</div>
            <div class="style-option-desc">${st.desc}</div>
          </button>
        `
      ).join('')}
    </div>
  `;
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
