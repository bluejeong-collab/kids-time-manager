import { escapeHtml, formatClock, formatKstTime } from './format.js';
import { getDesignStylePreference, getLiquidColorMeta } from './theme.js';

export const BROTH_QUICK_ORDERS = [
  { id: 'm15', category: 'media', min: 15, title: '가벼운 15분', sub: '짧은 영상 · 휴식 한 그릇' },
  { id: 'g30', category: 'game', min: 30, title: '기본 30분', sub: '주말 표준 게임 타이머' },
  { id: 'g45', category: 'game', min: 45, title: '넉넉한 45분', sub: '칭찬 보너스 포함 코스' },
  { id: 'm60', category: 'media', min: 60, title: '스페셜 60분', sub: '가족 영화 · 긴 세션' },
];

export function isBrothStyleActive() {
  return getDesignStylePreference() === 'broth';
}

const BUBBLE_SPECS = [
  [10, 6, 2.2, 0.1, 7],
  [20, 8, 2.8, 0.6, -6],
  [31, 5, 2.0, 1.1, 5],
  [42, 9, 3.1, 0.3, -8],
  [53, 6, 2.4, 1.5, 6],
  [64, 7, 2.6, 0.8, -5],
  [74, 5, 2.1, 1.8, 7],
  [84, 8, 2.9, 0.4, -7],
  [91, 6, 2.3, 1.2, 5],
  [15, 5, 2.5, 1.9, -4],
  [48, 7, 2.7, 2.1, 8],
  [69, 6, 2.2, 1.4, -6],
];

function buildBubblesHtml(count = 12) {
  return BUBBLE_SPECS.slice(0, count)
    .map(
      ([bx, bs, bd, bdelay, bsway]) =>
        `<span class="broth-bubble" style="--bx:${bx}%; --bs:${bs}px; --bd:${bd}s; --bdelay:${bdelay}s; --bsway:${bsway}px;"></span>`
    )
    .join('');
}

function buildWaveSvg() {
  return `
    <svg viewBox="0 0 240 16" preserveAspectRatio="none">
      <path d="M0,8 Q30,0 60,8 T120,8 T180,8 T240,8 L240,16 L0,16 Z" fill="currentColor"></path>
    </svg>
    <svg viewBox="0 0 240 16" preserveAspectRatio="none">
      <path d="M0,8 Q30,0 60,8 T120,8 T180,8 T240,8 L240,16 L0,16 Z" fill="currentColor"></path>
    </svg>
  `;
}

export function computeBrothFillPct(elapsedSec, plannedMinutes) {
  const totalSec = Math.max(1, Number(plannedMinutes || 1) * 60);
  return Math.min(100, Math.max(10, (Math.max(0, Number(elapsedSec || 0)) / totalSec) * 100));
}

export function renderRollingClockHtml(clockId, clockStr, extraCls = '') {
  const chars = [...String(clockStr || '00:00')];
  return `
    <span id="${escapeHtml(clockId)}" data-raw="${escapeHtml(clockStr)}" class="broth-clock-row ${extraCls}">
      ${chars
        .map((ch, idx) =>
          ch === ':' || ch === '+'
            ? `<span style="margin:0 1px; opacity:0.88;">${escapeHtml(ch)}</span>`
            : `<span class="broth-digit-slot" data-slot="${idx}"><span data-ch="${escapeHtml(ch)}">${escapeHtml(ch)}</span></span>`
        )
        .join('')}
    </span>
  `;
}

export function updateRollingClockDom(containerEl, clockId, nextStr) {
  if (!containerEl) return;
  const el = containerEl.querySelector(`#${CSS.escape ? CSS.escape(clockId) : clockId}`);
  if (!el || el.dataset.raw === nextStr) return;
  if (String(el.dataset.raw || '').length !== String(nextStr || '').length) {
    el.outerHTML = renderRollingClockHtml(clockId, nextStr, el.className.replace('broth-clock-row', '').trim());
    return;
  }
  el.dataset.raw = nextStr;
  const chars = [...String(nextStr)];
  chars.forEach((ch, idx) => {
    if (ch === ':' || ch === '+') return;
    const slot = el.querySelector(`[data-slot="${idx}"]`);
    if (!slot) return;
    const cur = slot.lastElementChild;
    if (cur && cur.dataset.ch === ch) return;
    if (cur) {
      cur.classList.remove('broth-digit-in');
      cur.classList.add('broth-digit-out');
      setTimeout(() => {
        if (cur.parentNode === slot) cur.remove();
      }, 230);
    }
    const next = document.createElement('span');
    next.dataset.ch = ch;
    next.className = 'broth-digit-in';
    next.textContent = ch;
    slot.appendChild(next);
  });
}

export function renderBrothActiveVessel({
  idPrefix = 'broth',
  childName = '',
  session,
  metrics,
  justUnfolded = false,
  isParent = false,
}) {
  if (!session || !metrics) return '';
  const pct = computeBrothFillPct(metrics.activeElapsed, session.planned_minutes);
  const catLabel = session.category === 'game' ? '게임' : '미디어';
  const liqMeta = getLiquidColorMeta();
  const isOver = metrics.alertPhase === 'overtime';
  const isGrace = metrics.isGrace;
  const clockStr = isOver
    ? `+${formatClock(metrics.overtimeSec)}`
    : isGrace
      ? formatClock(metrics.graceRemainingSec)
      : formatClock(Math.max(0, metrics.remainingPlanned));
  const subLabel = isOver
    ? '초과 시간 (즉시 종료 필요)'
    : isGrace
      ? `유예 남음 · ${Math.round(pct)}% 채워짐`
      : `남음 · ${Math.round(pct)}% 채워짐`;

  const endBtnHtml = isParent
    ? `<button type="button" class="broth-glass-btn is-danger" data-action="force-end" data-session-id="${session.id}" data-child-name="${escapeHtml(childName)}">원격 종료</button>`
    : `<button type="button" class="broth-glass-btn is-danger" data-action="open-end-modal">사용 종료</button>`;

  return `
    <div class="broth-vessel ${isParent ? 'is-compact' : ''} ${justUnfolded ? 'is-unfolding-in' : ''}" id="${escapeHtml(idPrefix)}-vessel">
      <div id="${escapeHtml(idPrefix)}-fill" class="broth-liquid" style="--broth-level: ${pct.toFixed(1)}%;">
        <div class="broth-wave-track is-back">${buildWaveSvg()}</div>
        <div class="broth-wave-track">${buildWaveSvg()}</div>
        ${buildBubblesHtml(12)}
      </div>
      <span class="broth-steam" style="--sx:24%; --sdelay:0s;"></span>
      <span class="broth-steam" style="--sx:58%; --sdelay:1.3s;"></span>
      <span class="broth-steam" style="--sx:78%; --sdelay:2.1s;"></span>

      <div class="broth-fg">
        <div class="broth-head-row">
          <div style="display:flex; align-items:center; gap:7px; flex-wrap:wrap;">
            <span class="broth-tag-pill">${escapeHtml(childName)} · ${catLabel} ${isOver ? '초과 경고' : '진행 중'}</span>
            <span class="broth-sub-meta">${escapeHtml(session.planned_detail || `${session.planned_minutes}분 코스`)} · ${escapeHtml(liqMeta.label)}</span>
          </div>
          <span class="broth-sub-meta tabular">목표 ${session.planned_minutes}분 (${formatKstTime(session.planned_end_at)} 종료)</span>
        </div>

        <div class="broth-big-readout">
          ${renderRollingClockHtml(`${idPrefix}-clock`, clockStr, 'broth-big-clock')}
          <span id="${escapeHtml(idPrefix)}-pct" class="broth-sub-meta tabular">${escapeHtml(subLabel)}</span>
        </div>

        <div class="broth-actions-row">
          <button type="button" class="btn btn-xs btn-primary" data-action="broth-fold" data-broth-key="${escapeHtml(idPrefix)}" style="border-radius:12px; padding:7px 12px;">
            ↗ 상단 미니 타이머로 접기
          </button>
          ${endBtnHtml}
        </div>
      </div>
    </div>
  `;
}

export function renderBrothHeaderMiniPill({ idPrefix = 'broth-mini', shortName = '', session, metrics, brothKey = 'broth' }) {
  if (!session || !metrics) return '';
  const pct = computeBrothFillPct(metrics.activeElapsed, session.planned_minutes);
  const catLabel = session.category === 'game' ? '게임' : '미디어';
  const isOver = metrics.alertPhase === 'overtime';
  const clockStr = isOver
    ? `+${formatClock(metrics.overtimeSec)}`
    : metrics.isGrace
      ? formatClock(metrics.graceRemainingSec)
      : formatClock(Math.max(0, metrics.remainingPlanned));

  return `
    <button
      type="button"
      class="broth-header-pill broth-mini-enter"
      data-action="broth-unfold"
      data-broth-key="${escapeHtml(brothKey)}"
      title="클릭하면 큰 브로스 타이머 카드로 다시 펼쳐집니다"
    >
      <div id="${escapeHtml(idPrefix)}-fill" class="broth-liquid" style="--broth-level: ${pct.toFixed(1)}%;">
        <div class="broth-wave-track">${buildWaveSvg()}</div>
        ${buildBubblesHtml(4)}
      </div>
      <span class="broth-pill-dot"></span>
      <span>${escapeHtml(shortName ? `${shortName}·${catLabel}` : catLabel)}</span>
      ${renderRollingClockHtml(`${idPrefix}-clock`, clockStr, '')}
      <span style="opacity:0.85;">↙</span>
    </button>
  `;
}

export function updateBrothLiveDom(containerEl, { idPrefix, session, metrics, isMini = false }) {
  if (!containerEl || !session || !metrics) return;
  const pct = computeBrothFillPct(metrics.activeElapsed, session.planned_minutes);
  const isOver = metrics.alertPhase === 'overtime';
  const clockStr = isOver
    ? `+${formatClock(metrics.overtimeSec)}`
    : metrics.isGrace
      ? formatClock(metrics.graceRemainingSec)
      : formatClock(Math.max(0, metrics.remainingPlanned));

  const fillEl = containerEl.querySelector(`#${idPrefix}-fill`);
  if (fillEl) fillEl.style.setProperty('--broth-level', `${pct.toFixed(1)}%`);

  if (!isMini) {
    const pctEl = containerEl.querySelector(`#${idPrefix}-pct`);
    if (pctEl) {
      pctEl.textContent = isOver
        ? '초과 시간 (즉시 종료 필요)'
        : metrics.isGrace
          ? `유예 남음 · ${Math.round(pct)}% 채워짐`
          : `남음 · ${Math.round(pct)}% 채워짐`;
    }
  }
  updateRollingClockDom(containerEl, `${idPrefix}-clock`, clockStr);
}

export function renderBrothIdleOrderCard({ maxMin = 60, menuOpen = false }) {
  const liqMeta = getLiquidColorMeta();
  const available = BROTH_QUICK_ORDERS.filter((o) => o.min <= maxMin);
  if (!menuOpen) {
    return `
      <div class="broth-vessel is-compact" style="margin-top:10px; margin-bottom:0;">
        <div class="broth-fg" style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
          <div>
            <div style="font-size:11px; font-weight:800; letter-spacing:0.04em; color:var(--liq-top);">SMOKED BROTH COUNTER · ${escapeHtml(liqMeta.label)}</div>
            <div style="font-size:13.5px; font-weight:800; margin-top:2px;">시간 메뉴를 펼쳐 바로 카운트다운을 시작하세요</div>
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button type="button" class="btn btn-sm btn-primary" data-action="broth-toggle-menu" style="border-radius:999px;">
              + 시간 주문하기
            </button>
            <button type="button" class="broth-glass-btn" data-action="open-start-modal">직접 입력</button>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="broth-vessel is-compact" style="margin-top:10px; margin-bottom:0;">
      <div class="broth-fg">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
          <div>
            <div style="font-size:11px; font-weight:800; letter-spacing:0.04em; color:var(--liq-top);">SELECT DURATION · ${escapeHtml(liqMeta.label)}</div>
            <div style="font-size:13.5px; font-weight:800;">원하는 코스를 누르면 선택한 물 색상으로 시작됩니다</div>
          </div>
          <button type="button" class="broth-glass-btn" data-action="broth-toggle-menu">닫기</button>
        </div>
        <div class="broth-menu-grid">
          ${available
            .map(
              (m, idx) => `
                <button
                  type="button"
                  class="broth-menu-card"
                  style="--mi:${idx};"
                  data-action="broth-quick-start"
                  data-cat="${m.category}"
                  data-min="${m.min}"
                  data-title="${escapeHtml(m.title)}"
                >
                  <div style="display:flex; align-items:center; justify-content:space-between; font-size:11.5px;">
                    <span style="padding:2px 8px; border-radius:999px; font-weight:750; background:var(--liq-soft); color:var(--liq-top);">
                      ${m.category === 'game' ? '게임' : '미디어'}
                    </span>
                    <strong class="tabular" style="color:var(--liq-top);">${m.min}분</strong>
                  </div>
                  <div style="font-size:13.5px; font-weight:800; margin-top:5px;">${escapeHtml(m.title)}</div>
                  <div style="font-size:11.5px; opacity:0.78; margin-top:2px;">${escapeHtml(m.sub)}</div>
                </button>
              `
            )
            .join('')}
          <button type="button" class="broth-menu-card" style="--mi:${available.length};" data-action="open-start-modal">
            <div style="font-size:11.5px; font-weight:750; color:var(--liq-top);">자유 입력</div>
            <div style="font-size:13.5px; font-weight:800; margin-top:5px;">직접 시간 · 내용 입력</div>
            <div style="font-size:11.5px; opacity:0.78; margin-top:2px;">최대 ${maxMin}분까지 자유 설정</div>
          </button>
        </div>
      </div>
    </div>
  `;
}
