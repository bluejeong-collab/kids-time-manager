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

export const ACCENT_PALETTE = [
  { id: 'cobalt', label: '코발트 블루', hex: '#2563EB' },
  { id: 'sky', label: '스카이 블루', hex: '#0284C7' },
  { id: 'mint', label: '에메랄드 민트', hex: '#0D9488' },
  { id: 'green', label: '포레스트 그린', hex: '#16A34A' },
  { id: 'amber', label: '웜 앰버', hex: '#D97706' },
  { id: 'coral', label: '선셋 코랄', hex: '#EA580C' },
  { id: 'rose', label: '로즈 핑크', hex: '#E11D48' },
  { id: 'magenta', label: '마젠타 핑크', hex: '#DB2777' },
  { id: 'violet', label: '바이올렛 퍼플', hex: '#9333EA' },
  { id: 'indigo', label: '딥 인디고', hex: '#4F46E5' },
  { id: 'cyan', label: '아쿠아 시안', hex: '#0891B2' },
  { id: 'slate', label: '모던 슬레이트', hex: '#334155' },
];

const ACCENT_CSS_PROPS = [
  '--accent',
  '--accent-top',
  '--accent-lip',
  '--accent-hover',
  '--accent-soft',
  '--accent-glow',
  '--accent-ink',
];

function escapeAttr(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function clamp01(n) {
  return Math.min(1, Math.max(0, n));
}

function hexToRgb(hex) {
  const clean = String(hex || '').replace('#', '');
  const intVal = Number.parseInt(clean, 16);
  return {
    r: (intVal >> 16) & 255,
    g: (intVal >> 8) & 255,
    b: intVal & 255,
  };
}

function rgbToHex(r, g, b) {
  const toHex = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: h / 6, s, l };
}

function hslToHex(h, s, l) {
  const hue2rgb = (p, q, t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  if (s === 0) {
    const v = l * 255;
    return rgbToHex(v, v, v);
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return rgbToHex(
    hue2rgb(p, q, h + 1 / 3) * 255,
    hue2rgb(p, q, h) * 255,
    hue2rgb(p, q, h - 1 / 3) * 255
  );
}

function relativeLuminance(r, g, b) {
  const linear = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

export function normalizeAccentColor(val) {
  const raw = String(val || '').trim();
  if (!raw) return 'cobalt';
  const lower = raw.toLowerCase();
  if (BUTTON_THEMES.some((t) => t.id === lower)) return lower;
  let hex = lower;
  if (/^#[0-9a-f]{3}$/i.test(hex)) {
    hex = `#${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
  }
  if (/^#[0-9a-f]{6}$/i.test(hex)) {
    const matchedPreset = BUTTON_THEMES.find((t) => t.color.toLowerCase() === hex);
    return matchedPreset ? matchedPreset.id : hex;
  }
  return 'cobalt';
}

export function resolveAccentHex(val) {
  const norm = normalizeAccentColor(val);
  const preset = BUTTON_THEMES.find((t) => t.id === norm);
  return (preset ? preset.color : norm).toLowerCase();
}

export function getAccentDisplayMeta(val) {
  const norm = normalizeAccentColor(val);
  const hex = resolveAccentHex(norm);
  const preset = BUTTON_THEMES.find((t) => t.id === norm);
  if (preset) return { id: preset.id, label: preset.label, hex: hex.toUpperCase() };
  const pal = ACCENT_PALETTE.find((p) => p.hex.toLowerCase() === hex);
  return {
    id: norm,
    label: pal ? pal.label : '사용자 지정 색상',
    hex: hex.toUpperCase(),
  };
}

export function computeAccentTokens(accentVal, scheme = 'light') {
  const hex = resolveAccentHex(accentVal);
  const { r, g, b } = hexToRgb(hex);
  const { h, s, l } = rgbToHsl(r, g, b);
  const isDark = scheme === 'dark';

  const baseL = isDark ? clamp01(Math.max(0.48, Math.min(0.78, l))) : clamp01(Math.min(0.78, l));
  const accentHex = baseL === l ? hex : hslToHex(h, s, baseL);
  const adjRgb = hexToRgb(accentHex);

  const topHex = hslToHex(h, clamp01(s * 1.05), clamp01(baseL + 0.14));
  const lipHex = hslToHex(h, s, clamp01(baseL - 0.11));
  const hoverHex = hslToHex(h, s, clamp01(baseL - 0.08));
  const softRgba = `rgba(${adjRgb.r}, ${adjRgb.g}, ${adjRgb.b}, ${isDark ? 0.22 : 0.13})`;
  const glowRgba = `rgba(${adjRgb.r}, ${adjRgb.g}, ${adjRgb.b}, 0.3)`;
  const ink = relativeLuminance(adjRgb.r, adjRgb.g, adjRgb.b) > 0.46 ? '#0f172a' : '#ffffff';

  return {
    '--accent': accentHex,
    '--accent-top': topHex,
    '--accent-lip': lipHex,
    '--accent-hover': hoverHex,
    '--accent-soft': softRgba,
    '--accent-glow': glowRgba,
    '--accent-ink': ink,
  };
}

export function renderAccentColorPicker(curAccent) {
  const hex = resolveAccentHex(curAccent);
  const meta = getAccentDisplayMeta(curAccent);
  return `
    <div class="accent-picker-wrap">
      <label class="accent-wheel-card">
        <span class="accent-wheel-swatch" data-accent-preview-dot style="background:${escapeAttr(hex)};"></span>
        <span class="accent-wheel-meta">
          <strong class="accent-wheel-title" data-accent-preview-label>${escapeAttr(meta.label)}</strong>
          <span class="accent-wheel-hex tabular" data-accent-preview-hex>${escapeAttr(meta.hex)} · 색상표 직접 선택</span>
        </span>
        <span class="accent-wheel-cta">색상표</span>
        <input
          type="color"
          class="accent-native-input"
          data-accent-input="true"
          value="${escapeAttr(hex)}"
          aria-label="포인트 색상표에서 직접 선택"
        />
      </label>
      <div class="accent-palette-grid" role="group" aria-label="추천 포인트 색상표">
        ${ACCENT_PALETTE.map((c) => {
          const isSelected = hex.toLowerCase() === c.hex.toLowerCase();
          const val = BUTTON_THEMES.some((t) => t.id === c.id) ? c.id : c.hex.toLowerCase();
          return `
            <button
              type="button"
              class="accent-swatch-chip ${isSelected ? 'active' : ''}"
              data-action="set-button-theme"
              data-val="${escapeAttr(val)}"
              title="${escapeAttr(c.label)} (${c.hex})"
              aria-label="${escapeAttr(c.label)} (${c.hex})"
              aria-pressed="${isSelected ? 'true' : 'false'}"
            >
              <span class="accent-swatch-fill" style="background:${c.hex};"></span>
            </button>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

export function updateAccentPickerDom(containerEl, accentVal) {
  if (!containerEl) return;
  const hex = resolveAccentHex(accentVal);
  const meta = getAccentDisplayMeta(accentVal);
  const dot = containerEl.querySelector('[data-accent-preview-dot]');
  const label = containerEl.querySelector('[data-accent-preview-label]');
  const hexEl = containerEl.querySelector('[data-accent-preview-hex]');
  const input = containerEl.querySelector('[data-accent-input]');
  if (dot) dot.style.background = hex;
  if (label) label.textContent = meta.label;
  if (hexEl) hexEl.textContent = `${meta.hex} · 색상표에서 자유 선택`;
  if (input && input.value.toLowerCase() !== hex.toLowerCase()) input.value = hex;
  containerEl.querySelectorAll('[data-action="set-button-theme"]').forEach((chip) => {
    const chipHex = resolveAccentHex(chip.dataset.val);
    const active = chipHex.toLowerCase() === hex.toLowerCase();
    chip.classList.toggle('active', active);
    chip.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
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
  applyButtonTheme(getButtonThemePreference());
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
  return normalizeAccentColor(val);
}

export function applyButtonTheme(themeId = getButtonThemePreference()) {
  const valid = normalizeAccentColor(themeId);
  localStorage.setItem(ACCENT_KEY, valid);
  const rootEl = document.documentElement;
  if (BUTTON_THEMES.some((t) => t.id === valid)) {
    rootEl.dataset.accent = valid;
    for (const prop of ACCENT_CSS_PROPS) {
      rootEl.style.removeProperty(prop);
    }
  } else {
    rootEl.dataset.accent = 'custom';
    const tokens = computeAccentTokens(valid, getResolvedColorScheme());
    for (const [prop, value] of Object.entries(tokens)) {
      rootEl.style.setProperty(prop, value);
    }
  }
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
