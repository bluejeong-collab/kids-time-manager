import { ICONS } from './icons.js';

export const DESIGN_STYLES = [
  { id: 'liquid', badge: 'A안', label: '리퀴드 글래스', desc: '3D 입체 투명 유리 · 오로라' },
  { id: 'puck', badge: 'B안', label: '소프트 퍽', desc: '쿨그레이 입체 보더 · 음양각' },
  { id: 'pop', badge: 'C안', label: '네오 팝 블록', desc: '굵은 테두리 · 3D 아케이드' },
  { id: 'dot', badge: 'D안', label: '도트 매트릭스', desc: '크림 페이퍼 · LED 도트' },
  { id: 'broth', badge: 'E안', label: '스모크 브로스', desc: '스모크 글래스 · 보글보글 육수 타이머' },
  { id: 'clay', badge: 'F안', label: '웜 클레이', desc: '알라바스터 몰딩 · 오목/돌출 버튼 · 플로팅 독' },
];

export const KOREAN_FONTS = [
  {
    id: 'pretendard',
    label: '프리텐다드',
    badge: '기본 · 표준',
    desc: '깔끔하고 가독성 높은 최신 앱 표준 고딕 (Pretendard)',
    cssFam: "'Pretendard Variable', 'Pretendard', -apple-system, BlinkMacSystemFont, 'Apple SD Gothic Neo', sans-serif",
  },
  {
    id: 'wanted',
    label: '원티드 산스',
    badge: '트렌디',
    desc: '세련된 지오메트릭 균형감의 최신 UI 산스 (Wanted Sans)',
    cssFam: "'Wanted Sans Variable', 'Wanted Sans', 'Pretendard Variable', -apple-system, sans-serif",
  },
  {
    id: 'suite',
    label: '스위트 (SUITE)',
    badge: '부드러움',
    desc: '반듯하고 친근한 인터페이스 전용 산스 (SUITE)',
    cssFam: "'SUITE Variable', 'SUITE', -apple-system, 'Apple SD Gothic Neo', sans-serif",
  },
  {
    id: 'nanumneo',
    label: '나눔스퀘어 네오',
    badge: '모던 네오',
    desc: '단정하고 산뜻한 네이버 네오 스퀘어 (NanumSquare Neo)',
    cssFam: "'NanumSquareNeoVariable', 'NanumSquareNeo', 'NanumSquare Neo', -apple-system, sans-serif",
  },
  {
    id: 'gmarket',
    label: 'G마켓 산스',
    badge: '라운드 포인트',
    desc: '시원하고 둥근 인상의 인기 오픈 산스 (Gmarket Sans)',
    cssFam: "'GmarketSans', 'Pretendard Variable', -apple-system, sans-serif",
  },
];

export const LIQUID_PRESETS = [
  { id: 'amber', label: '골든 브로스', hex: '#F59E0B' },
  { id: 'water', label: '오션 워터', hex: '#38BDF8' },
  { id: 'matcha', label: '에메랄드 티', hex: '#10B981' },
  { id: 'berry', label: '로즈 에이드', hex: '#F43F5E' },
  { id: 'grape', label: '바이올렛 소다', hex: '#8B5CF6' },
  { id: 'yuzu', label: '유자 시트러스', hex: '#EAB308' },
];

export const BUTTON_THEMES = [
  { id: 'cobalt', label: '코발트 블루', color: '#2563EB' },
  { id: 'mint', label: '에메랄드 민트', color: '#0D9488' },
  { id: 'indigo', label: '딥 인디고', color: '#4F46E5' },
  { id: 'coral', label: '선셋 코랄', color: '#EA580C' },
  { id: 'rose', label: '로즈 핑크', color: '#E11D48' },
];

const STYLE_KEY = 'ktm_design_style'; // 'liquid' | 'puck' | 'pop' | 'dot' | 'broth' | 'clay'
const MODE_KEY = 'ktm_color_mode'; // 'system' | 'light' | 'dark'
const ACCENT_KEY = 'ktm_button_theme';
const FONT_KEY = 'ktm_font_family'; // 'pretendard' | 'wanted' | 'suite' | 'nanumneo' | 'gmarket'
const LIQUID_KEY = 'ktm_liquid_color'; // hex color for E안 Smoked Broth timer water fill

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
    if (normalized === 'broth') return '#120f0d';
    if (normalized === 'clay') return '#1e1f1e';
    return '#070b15';
  }
  if (normalized === 'puck') return '#e4e7ec';
  if (normalized === 'pop') return '#fffbeb';
  if (normalized === 'dot') return '#faf2e0';
  if (normalized === 'broth') return '#ede5da';
  if (normalized === 'clay') return '#dedede';
  return '#dce9fc';
}

function safeStorageGet(key) {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function safeStorageSet(key, val) {
  try {
    globalThis.localStorage?.setItem(key, val);
  } catch {
    // Ignore storage quota or restricted-context errors
  }
}

export function getDesignStylePreference() {
  const raw = safeStorageGet(STYLE_KEY);
  return normalizeDesignStyle(raw);
}

export function applyDesignStyle(styleId = getDesignStylePreference()) {
  const valid = normalizeDesignStyle(styleId);
  safeStorageSet(STYLE_KEY, valid);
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
  const val = safeStorageGet(MODE_KEY);
  return ['system', 'light', 'dark'].includes(val) ? val : 'system';
}

export function getResolvedColorScheme() {
  const pref = getColorModePreference();
  if (pref === 'light' || pref === 'dark') return pref;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyColorMode(pref = getColorModePreference()) {
  if (['system', 'light', 'dark'].includes(pref)) {
    safeStorageSet(MODE_KEY, pref);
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
  const val = safeStorageGet(ACCENT_KEY);
  return normalizeAccentColor(val);
}

export function applyButtonTheme(themeId = getButtonThemePreference()) {
  const valid = normalizeAccentColor(themeId);
  safeStorageSet(ACCENT_KEY, valid);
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

const GOOGLE_FONT_KEY = 'ktm_google_font_name';

const GOOGLE_KO_FONT_ALIASES = {
  notosanskr: 'Noto Sans KR',
  노토산스: 'Noto Sans KR',
  노토산스kr: 'Noto Sans KR',
  본고딕: 'Noto Sans KR',
  notoserifkr: 'Noto Serif KR',
  노토세리프: 'Noto Serif KR',
  본명조: 'Noto Serif KR',
  ibmplexsanskr: 'IBM Plex Sans KR',
  아이비엠플렉스산스: 'IBM Plex Sans KR',
  gowundodum: 'Gowun Dodum',
  고운돋움: 'Gowun Dodum',
  gowunbatang: 'Gowun Batang',
  고운바탕: 'Gowun Batang',
  gothica1: 'Gothic A1',
  고딕a1: 'Gothic A1',
  nanumgothic: 'Nanum Gothic',
  나눔고딕: 'Nanum Gothic',
  nanummyeongjo: 'Nanum Myeongjo',
  나눔명조: 'Nanum Myeongjo',
  nanumgothiccoding: 'Nanum Gothic Coding',
  나눔고딕코딩: 'Nanum Gothic Coding',
  nanumpenscript: 'Nanum Pen Script',
  나눔펜: 'Nanum Pen Script',
  나눔손글씨펜: 'Nanum Pen Script',
  nanumbrushscript: 'Nanum Brush Script',
  나눔붓: 'Nanum Brush Script',
  나눔손글씨붓: 'Nanum Brush Script',
  jua: 'Jua',
  주아: 'Jua',
  배달의민족주아: 'Jua',
  dohyeon: 'Do Hyeon',
  도현: 'Do Hyeon',
  배달의민족도현: 'Do Hyeon',
  yeonsung: 'Yeon Sung',
  연성: 'Yeon Sung',
  배달의민족연성: 'Yeon Sung',
  kiranghaerang: 'Kirang Haerang',
  기랑해랑: 'Kirang Haerang',
  blackhansans: 'Black Han Sans',
  검은고딕: 'Black Han Sans',
  hahmlet: 'Hahmlet',
  함렛: 'Hahmlet',
  orbit: 'Orbit',
  오빗: 'Orbit',
  bagelfatone: 'Bagel Fat One',
  베이글팻원: 'Bagel Fat One',
  gasoekone: 'Gasoek One',
  가석원: 'Gasoek One',
  diphylleia: 'Diphylleia',
  디필레이아: 'Diphylleia',
  grandifloraone: 'Grandiflora One',
  그란디플로라원: 'Grandiflora One',
  moiraione: 'Moirai One',
  모이라이원: 'Moirai One',
  sunflower: 'Sunflower',
  해바라기: 'Sunflower',
  gaegu: 'Gaegu',
  개구쟁이: 'Gaegu',
  himelody: 'Hi Melody',
  하이멜로디: 'Hi Melody',
  gamjaflower: 'Gamja Flower',
  감자꽃: 'Gamja Flower',
  poorstory: 'Poor Story',
  푸어스토리: 'Poor Story',
  cutefont: 'Cute Font',
  큐트폰트: 'Cute Font',
  stylish: 'Stylish',
  스타일리시: 'Stylish',
  songmyung: 'Song Myung',
  송명: 'Song Myung',
  gugi: 'Gugi',
  구기: 'Gugi',
  dokdo: 'Dokdo',
  독도: 'Dokdo',
  eastseadokdo: 'East Sea Dokdo',
  동해독도: 'East Sea Dokdo',
  singleday: 'Single Day',
  싱글데이: 'Single Day',
  blackandwhitepicture: 'Black And White Picture',
  흑백사진: 'Black And White Picture',
  '42dotsans': '42dot Sans',
  포티투닷산스: '42dot Sans',
};

const UPPER_ACRONYMS = new Set(['kr', 'jp', 'tc', 'sc', 'hk', 'ibm', 'dm', 'pt']);

export function parseGoogleFontFamilyInput(rawInput) {
  let s = String(rawInput || '').trim();
  if (!s) return '';
  const urlMatch = s.match(/family=([^&:;"'<>]+)/i);
  if (urlMatch && urlMatch[1]) {
    try {
      s = decodeURIComponent(urlMatch[1].replace(/\+/g, ' ')).split(':')[0];
    } catch {
      s = urlMatch[1].replace(/\+/g, ' ').split(':')[0];
    }
  }
  s = s.replace(/["'<>;{}()]/g, '').replace(/\s+/g, ' ').trim();
  if (!s) return '';

  const compactKey = s.toLowerCase().replace(/[\s_-]+/g, '');
  if (GOOGLE_KO_FONT_ALIASES[compactKey]) {
    return GOOGLE_KO_FONT_ALIASES[compactKey];
  }

  // If typed in all-lowercase ASCII, normalize words to Title Case / acronyms so Google Fonts CSS matches
  if (/^[a-z0-9\s-]+$/.test(s)) {
    s = s
      .split(' ')
      .map((w) => {
        if (!w) return w;
        if (UPPER_ACRONYMS.has(w)) return w.toUpperCase();
        return w.charAt(0).toUpperCase() + w.slice(1);
      })
      .join(' ');
  }
  return s;
}

export function getGoogleFontName() {
  return parseGoogleFontFamilyInput(safeStorageGet(GOOGLE_FONT_KEY) || '');
}

function buildGoogleFontHref(familyName) {
  return `https://fonts.googleapis.com/css?family=${encodeURIComponent(familyName).replace(/%20/g, '+')}:300,400,500,600,700,800,900&display=swap`;
}

export function loadGoogleFontStylesheet(familyName) {
  return new Promise((resolve) => {
    if (typeof document === 'undefined' || !familyName) {
      resolve({ ok: false, family: familyName });
      return;
    }
    const href = buildGoogleFontHref(familyName);
    let link = document.getElementById('ktm-google-font-link');
    if (link && link.getAttribute('href') === href && link.dataset.loaded === '1') {
      resolve({ ok: true, family: familyName });
      return;
    }
    if (!link) {
      link = document.createElement('link');
      link.id = 'ktm-google-font-link';
      link.rel = 'stylesheet';
      document.head.appendChild(link);
    }
    link.dataset.loaded = '0';
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      link.dataset.loaded = ok ? '1' : '0';
      resolve({ ok, family: familyName });
    };
    const timer = setTimeout(() => finish(true), 5000);
    link.onload = () => {
      clearTimeout(timer);
      finish(true);
    };
    link.onerror = () => {
      clearTimeout(timer);
      finish(false);
    };
    link.setAttribute('href', href);
  });
}

export async function applyGoogleFontPreference(rawInput) {
  const family = parseGoogleFontFamilyInput(rawInput);
  if (!family) {
    return { ok: false, family: '', error: '적용할 구글 폰트 이름을 입력해 주세요.' };
  }
  const prevHref = document.getElementById('ktm-google-font-link')?.getAttribute('href') || '';
  const prevLoaded = document.getElementById('ktm-google-font-link')?.dataset?.loaded || '0';
  const loaded = await loadGoogleFontStylesheet(family);
  if (!loaded.ok) {
    const link = document.getElementById('ktm-google-font-link');
    if (link && prevHref) {
      link.setAttribute('href', prevHref);
      link.dataset.loaded = prevLoaded;
    }
    return {
      ok: false,
      family,
      error: `구글 폰트 '${family}'을(를) 불러오지 못했습니다. 정확한 폰트명(예: Gowun Dodum, Noto Sans KR, Jua)을 확인해 주세요.`,
    };
  }
  safeStorageSet(GOOGLE_FONT_KEY, family);
  safeStorageSet(FONT_KEY, 'google');
  document.documentElement.dataset.font = 'google';
  document.documentElement.style.setProperty(
    '--font-google-custom',
    `"${family}", 'Pretendard Variable', -apple-system, BlinkMacSystemFont, sans-serif`
  );
  return { ok: true, family };
}

export function normalizeFontPreference(val, customGoogleName = getGoogleFontName()) {
  const clean = String(val || '').trim().toLowerCase();
  if (clean === 'google' && customGoogleName) return 'google';
  return KOREAN_FONTS.some((f) => f.id === clean) ? clean : 'pretendard';
}

export function getFontPreference() {
  return normalizeFontPreference(safeStorageGet(FONT_KEY));
}

export function applyFontPreference(fontId = getFontPreference()) {
  const valid = normalizeFontPreference(fontId);
  if (valid === 'google') {
    const gf = getGoogleFontName();
    if (gf) {
      safeStorageSet(FONT_KEY, 'google');
      document.documentElement.dataset.font = 'google';
      document.documentElement.style.setProperty(
        '--font-google-custom',
        `"${gf}", 'Pretendard Variable', -apple-system, BlinkMacSystemFont, sans-serif`
      );
      loadGoogleFontStylesheet(gf);
      return 'google';
    }
  }
  const fallback = KOREAN_FONTS.some((f) => f.id === valid) ? valid : 'pretendard';
  safeStorageSet(FONT_KEY, fallback);
  document.documentElement.dataset.font = fallback;
  document.documentElement.style.removeProperty('--font-google-custom');
  return fallback;
}

export function renderFontFamilyPicker(curFont = getFontPreference(), customGoogleName = getGoogleFontName()) {
  const savedGoogleName = parseGoogleFontFamilyInput(customGoogleName);
  const activeId = normalizeFontPreference(curFont, savedGoogleName);
  const isGoogleActive = activeId === 'google' && Boolean(savedGoogleName);
  return `
    <div class="font-picker-stack">
      <div class="font-name-grid" role="group" aria-label="기본 제공 한글 글꼴 선택">
        ${KOREAN_FONTS.map((f) => {
          const isActive = activeId === f.id;
          return `
            <button
              type="button"
              class="font-name-btn ${isActive ? 'active' : ''}"
              data-action="set-font-family"
              data-val="${escapeAttr(f.id)}"
              style="font-family: ${escapeAttr(f.cssFam)};"
              aria-pressed="${isActive ? 'true' : 'false'}"
            >${escapeAttr(f.label)}</button>
          `;
        }).join('')}
      </div>
      <div class="google-font-box ${isGoogleActive ? 'is-active' : ''}">
        <div class="google-font-input-row">
          <input
            type="text"
            class="input"
            data-google-font-input="true"
            placeholder="구글 폰트 이름 입력 (예: Gowun Dodum, Noto Sans KR, Jua)"
            value="${escapeAttr(savedGoogleName)}"
            aria-label="구글 폰트 이름 입력"
          />
          <button type="button" class="btn btn-sm btn-primary" data-action="apply-google-font" style="flex-shrink:0;">
            적용
          </button>
        </div>
        <div class="google-font-status">
          ${
            isGoogleActive
              ? `<span class="inline-ico-label">${ICONS.check}<span>구글 폰트 적용 중: <strong>${escapeAttr(savedGoogleName)}</strong></span></span>`
              : 'Google Fonts 폰트명(영문 또는 한글 별칭)을 입력해 바로 적용할 수 있습니다.'
          }
        </div>
      </div>
    </div>
  `;
}

export function normalizeLiquidColor(val) {
  const raw = String(val || '').trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(raw)) {
    return `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`;
  }
  if (/^#[0-9a-f]{6}$/i.test(raw)) {
    return raw;
  }
  const preset = LIQUID_PRESETS.find((p) => p.id === raw);
  return preset ? preset.hex.toLowerCase() : '#f59e0b';
}

export function getLiquidColorPreference() {
  return normalizeLiquidColor(safeStorageGet(LIQUID_KEY));
}

export function getLiquidColorMeta(val = getLiquidColorPreference()) {
  const hex = normalizeLiquidColor(val);
  const preset = LIQUID_PRESETS.find((p) => p.hex.toLowerCase() === hex);
  return preset
    ? { id: preset.id, label: preset.label, hex: hex.toUpperCase() }
    : { id: 'custom', label: '사용자 지정 물 색상', hex: hex.toUpperCase() };
}

export function applyLiquidColor(val = getLiquidColorPreference()) {
  const hex = normalizeLiquidColor(val);
  safeStorageSet(LIQUID_KEY, hex);
  document.documentElement.style.setProperty('--liq-base', hex);
  return hex;
}

export function renderBrothLiquidColorPicker(curVal = getLiquidColorPreference()) {
  const hex = normalizeLiquidColor(curVal);
  const meta = getLiquidColorMeta(hex);
  return `
    <div class="liquid-picker-wrap">
      <label class="accent-wheel-card">
        <span class="accent-wheel-swatch" data-liquid-preview-dot style="background:${escapeAttr(hex)};"></span>
        <span class="accent-wheel-meta">
          <strong class="accent-wheel-title" data-liquid-preview-label>${escapeAttr(meta.label)}</strong>
          <span class="accent-wheel-hex tabular" data-liquid-preview-hex>${escapeAttr(meta.hex)} · 브로스 타이머 물 색상 직접 선택</span>
        </span>
        <span class="accent-wheel-cta">물 색상표</span>
        <input
          type="color"
          class="accent-native-input"
          data-liquid-input="true"
          value="${escapeAttr(hex)}"
          aria-label="타이머 물 색상 직접 선택"
        />
      </label>
      <div class="liquid-preset-row" role="group" aria-label="추천 타이머 물 색상">
        ${LIQUID_PRESETS.map((p) => {
          const isSelected = hex === p.hex.toLowerCase();
          return `
            <button
              type="button"
              class="chip liquid-preset-chip ${isSelected ? 'active' : ''}"
              data-action="set-liquid-color"
              data-val="${escapeAttr(p.hex.toLowerCase())}"
            >
              <span class="liquid-preset-dot" style="background:${escapeAttr(p.hex)};"></span>
              <span>${escapeAttr(p.label)}</span>
            </button>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

export function updateBrothLiquidPickerDom(containerEl, val) {
  if (!containerEl) return;
  const hex = normalizeLiquidColor(val);
  const meta = getLiquidColorMeta(hex);
  const dot = containerEl.querySelector('[data-liquid-preview-dot]');
  const label = containerEl.querySelector('[data-liquid-preview-label]');
  const hexEl = containerEl.querySelector('[data-liquid-preview-hex]');
  const input = containerEl.querySelector('[data-liquid-input]');
  if (dot) dot.style.background = hex;
  if (label) label.textContent = meta.label;
  if (hexEl) hexEl.textContent = `${meta.hex} · 브로스 타이머 물 색상 직접 선택`;
  if (input && input.value.toLowerCase() !== hex) input.value = hex;
  containerEl.querySelectorAll('[data-action="set-liquid-color"]').forEach((chip) => {
    chip.classList.toggle('active', String(chip.dataset.val || '').toLowerCase() === hex);
  });
}

export function initTheme() {
  applyDesignStyle(getDesignStylePreference());
  applyColorMode(getColorModePreference());
  applyButtonTheme(getButtonThemePreference());
  applyFontPreference(getFontPreference());
  applyLiquidColor(getLiquidColorPreference());

  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if (getColorModePreference() === 'system') {
      applyColorMode('system');
    }
  });
}
