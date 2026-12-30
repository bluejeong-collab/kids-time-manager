import { escapeHtml } from '../utils/format.js';
import { ICONS } from '../utils/icons.js';

const ROW_H = 46;
const WEEKDAYS_KO = ['일요일', '월요일', '화요일', '수요일', '목요일', '금요일', '토요일'];
const DOW_BY_INDEX = ['일', '월', '화', '수', '목', '금', '토'];

export function parseYmdUtc(ymd) {
  const [y, m, d] = String(ymd || '').split('-').map(Number);
  return new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
}

export function formatYmdUtc(dateObj) {
  return `${dateObj.getUTCFullYear()}-${String(dateObj.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dateObj.getUTCDate()
  ).padStart(2, '0')}`;
}

export function addDaysYmd(ymd, deltaDays) {
  const d = parseYmdUtc(ymd);
  d.setUTCDate(d.getUTCDate() + Number(deltaDays || 0));
  return formatYmdUtc(d);
}

export function normalizeWeekStartDay(weekStartDay = 1) {
  const n = Number(weekStartDay);
  if (!Number.isInteger(n)) return 1;
  return ((n % 7) + 7) % 7;
}

export function getRotatedDowShort(weekStartDay = 1) {
  const start = normalizeWeekStartDay(weekStartDay);
  return Array.from({ length: 7 }, (_, i) => DOW_BY_INDEX[(start + i) % 7]);
}

export function getWeekStartYmd(ymd, weekStartDay = 1) {
  const d = parseYmdUtc(ymd);
  const dow = d.getUTCDay(); // 0=Sun, 1=Mon...
  const start = normalizeWeekStartDay(weekStartDay);
  const diff = -((dow - start + 7) % 7);
  return addDaysYmd(ymd, diff);
}

export function getMondayWeekStart(ymd) {
  return getWeekStartYmd(ymd, 1);
}

export function formatRotatedWeekRangeKo(weekStartYmd, weekStartDay = 1) {
  const start = normalizeWeekStartDay(weekStartDay);
  const end = (start + 6) % 7;
  const endYmd = addDaysYmd(weekStartYmd, 6);
  const [, sm, sd] = String(weekStartYmd || '').split('-').map(Number);
  const [, em, ed] = String(endYmd || '').split('-').map(Number);
  return `${sm}/${sd}(${DOW_BY_INDEX[start]})~${em}/${ed}(${DOW_BY_INDEX[end]})`;
}

export function buildMonthGrid6Weeks(anchorYmd, weekStartDay = 1) {
  const sel = parseYmdUtc(anchorYmd);
  const firstOfMonth = formatYmdUtc(new Date(Date.UTC(sel.getUTCFullYear(), sel.getUTCMonth(), 1)));
  const gridStart = getWeekStartYmd(firstOfMonth, weekStartDay);
  const rows = Array.from({ length: 6 }, (_, r) =>
    Array.from({ length: 7 }, (_, c) => addDaysYmd(gridStart, r * 7 + c))
  );
  const gridEnd = rows[5][6];
  const monthKey = `${sel.getUTCFullYear()}-${String(sel.getUTCMonth() + 1).padStart(2, '0')}`;
  return { rows, gridStart, gridEnd, monthKey, weekStartDay: normalizeWeekStartDay(weekStartDay) };
}

export function formatRelativeDayKo(ymd, todayYmd) {
  const selObj = parseYmdUtc(ymd);
  const wd = WEEKDAYS_KO[selObj.getUTCDay()];
  const diff = Math.round((selObj - parseYmdUtc(todayYmd)) / 86400000);
  if (diff === 0) return '오늘';
  if (diff === 1) return '내일';
  if (diff === 2) return '모레';
  if (diff === -1) return '어제';
  if (diff === -2) return '그저께';
  if (diff === 7) return `일주일 뒤 ${wd}`;
  if (diff === -7) return `일주일 전 ${wd}`;
  if (diff > 7 && diff <= 13) return `다음 주 ${wd}, ${diff}일 뒤`;
  if (diff < -7 && diff >= -13) return `지난주 ${wd}, ${Math.abs(diff)}일 전`;
  if (diff > 0) return `${diff}일 뒤`;
  return `${Math.abs(diff)}일 전`;
}

export function resolveCalendarDayColorClass(info) {
  if (!info) return '';
  const ach = Number(info.achieved_count || 0);
  const miss = Number(info.missed_count || 0);
  const settled = Number(info.settled_count || 0);
  const total = Number(info.total_count || ach + miss);
  if (ach === 0 && miss === 0) return '';
  if (ach > 0 && miss > 0) return 'state-mixed';
  if (miss > 0) return 'state-miss';
  if (settled > 0 && total > 0 && settled >= total) return 'state-settled';
  return 'state-ok';
}

function buildCharsHtml(text, dir = 1) {
  return [...String(text || '')]
    .map(
      (ch, i) =>
        `<span class="wcal-char" style="--ci:${i}; --dir:${dir};">${ch === ' ' ? '&nbsp;' : escapeHtml(ch)}</span>`
    )
    .join('');
}

function morphStageContent(stageEl, innerText, dir) {
  if (!stageEl) return;
  const prev = stageEl.lastElementChild;
  if (prev && prev.dataset.rawText === innerText) return;
  if (prev) {
    prev.classList.remove('wcal-line-in-up', 'wcal-line-in-down');
    prev.classList.add(dir >= 0 ? 'wcal-morph-out-up' : 'wcal-morph-out-down');
    setTimeout(() => {
      if (prev.parentNode === stageEl) prev.remove();
    }, 290);
  }
  const next = document.createElement('div');
  next.dataset.rawText = innerText;
  next.className = dir >= 0 ? 'wcal-line-in-up' : 'wcal-line-in-down';
  next.textContent = innerText;
  stageEl.appendChild(next);
}

function morphWeekdayStage(stageEl, weekdayText, dir) {
  if (!stageEl) return;
  const prev = stageEl.lastElementChild;
  if (prev && prev.dataset.rawText === weekdayText) return;
  if (prev) {
    prev.classList.add(dir >= 0 ? 'wcal-morph-out-up' : 'wcal-morph-out-down');
    setTimeout(() => {
      if (prev.parentNode === stageEl) prev.remove();
    }, 290);
  }
  const next = document.createElement('div');
  next.className = 'wcal-weekday';
  next.dataset.rawText = weekdayText;
  next.innerHTML = buildCharsHtml(weekdayText, dir);
  stageEl.appendChild(next);
}

function animateSelectionTile(coreEl, dx, dy) {
  if (!coreEl || typeof coreEl.animate !== 'function') return;
  if (dx === 0 && dy === 0) return;
  const styleId = document.documentElement.dataset.style || 'liquid';

  if (styleId !== 'liquid' && styleId !== 'broth') {
    coreEl.animate(
      [
        { transform: 'scale(1)' },
        { transform: 'scale(0.92)', offset: 0.35 },
        { transform: 'scale(1.04)', offset: 0.75 },
        { transform: 'scale(1)' },
      ],
      { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
    );
    return;
  }

  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  const stretchX = absX >= absY ? Math.min(1.44, 1 + absX * 0.12) : Math.max(0.84, 1 - absY * 0.05);
  const stretchY = absY > absX ? Math.min(1.34, 1 + absY * 0.09) : Math.max(0.84, 1 - absX * 0.04);

  coreEl.animate(
    [
      { transform: 'scale(1, 1)', filter: 'brightness(1)' },
      { transform: `scale(${stretchX.toFixed(2)}, ${stretchY.toFixed(2)})`, filter: 'brightness(1.18)', offset: 0.36 },
      { transform: 'scale(0.95, 1.04)', filter: 'brightness(1.04)', offset: 0.78 },
      { transform: 'scale(1, 1)', filter: 'brightness(1)' },
    ],
    {
      duration: 420,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    }
  );
}

export function createWeeklyCalendarController({
  idPrefix = 'wcal',
  initialDate,
  getTodayStr,
  getWeekStartDay = null,
  onSelectDate,
  onToggleExpand = null,
  summaryFormatter = null,
  legendLabels = null,
  compact = false,
}) {
  const ROW_HEIGHT = compact ? 38 : ROW_H;
  const legend = {
    ok: legendLabels?.ok || '달성',
    miss: legendLabels?.miss || '미달성',
    mixed: legendLabels?.mixed || '혼합',
    settled: legendLabels?.settled || '정산완료',
  };
  const initToday = typeof getTodayStr === 'function' ? getTodayStr() : initialDate;
  const state = {
    selectedDate: initialDate || initToday,
    expanded: false,
    dayStatsMap: new Map(),
    prevCol: 0,
    prevRow: 0,
    prevDate: initialDate || initToday,
    dragStartY: null,
    suppressNextToggleClick: false,
  };

  function resolveWeekStartDay() {
    if (typeof getWeekStartDay === 'function') {
      return normalizeWeekStartDay(getWeekStartDay());
    }
    return 1;
  }

  function getToday() {
    return (typeof getTodayStr === 'function' ? getTodayStr() : '') || state.selectedDate;
  }

  function setCalendarDays(days = []) {
    state.dayStatsMap.clear();
    for (const d of days || []) {
      if (d?.check_date) {
        state.dayStatsMap.set(d.check_date, d);
      }
    }
  }

  function setSelectedDate(ymd) {
    if (ymd && /^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
      state.selectedDate = ymd;
    }
  }

  function getSelectedDate() {
    return state.selectedDate;
  }

  function isExpanded() {
    return Boolean(state.expanded);
  }

  function getSelectedWeekRange(ymd = state.selectedDate) {
    const startDow = resolveWeekStartDay();
    const weekStart = getWeekStartYmd(ymd, startDow);
    const weekEnd = addDaysYmd(weekStart, 6);
    return {
      weekStart,
      weekEnd,
      weekStartDay: startDow,
      label: formatRotatedWeekRangeKo(weekStart, startDow),
    };
  }

  function getGridRange(ymd = state.selectedDate) {
    return buildMonthGrid6Weeks(ymd, resolveWeekStartDay());
  }

  function formatDefaultDaySummary(ymd = state.selectedDate) {
    const info = state.dayStatsMap.get(ymd);
    if (typeof summaryFormatter === 'function') {
      return summaryFormatter(info, ymd);
    }
    if (!info) return '기록 없음';
    const ach = Number(info.achieved_count || 0);
    const miss = Number(info.missed_count || 0);
    if (ach > 0 && miss > 0) return `달성 ${ach}건 · 미달성 ${miss}건`;
    if (miss > 0) return `미달성(벌금) ${miss}건`;
    if (ach > 0) return `달성 ${ach}건`;
    return '기록 없음';
  }

  function render({ summaryText = null, extraControlsHtml = '' } = {}) {
    const todayStr = getToday();
    const selDate = state.selectedDate;
    const selObj = parseYmdUtc(selDate);
    const selMonth = selObj.getUTCMonth();
    const startDow = resolveWeekStartDay();
    const dowShort = getRotatedDowShort(startDow);
    const { rows } = buildMonthGrid6Weeks(selDate, startDow);

    let pos = { row: 0, col: 0 };
    for (let r = 0; r < rows.length; r++) {
      const c = rows[r].indexOf(selDate);
      if (c >= 0) {
        pos = { row: r, col: c };
        break;
      }
    }
    state.prevCol = pos.col;
    state.prevRow = pos.row;
    state.prevDate = selDate;

    const weekdayName = WEEKDAYS_KO[selObj.getUTCDay()];
    const relLine = `${selObj.getUTCMonth() + 1}월 ${selObj.getUTCDate()}일, ${formatRelativeDayKo(selDate, todayStr)}`;
    const resolvedSummary = summaryText != null ? summaryText : formatDefaultDaySummary(selDate);
    const glowVisualY = state.expanded ? pos.row * ROW_HEIGHT : 0;

    const rowsHtml = rows
      .map(
        (row) => `
          <div class="wcal-row">
            ${row
              .map((ymd) => {
                const dObj = parseYmdUtc(ymd);
                const dNum = dObj.getUTCDate();
                const isSelected = ymd === selDate;
                const isToday = ymd === todayStr;
                const isOutside = dObj.getUTCMonth() !== selMonth;
                const colorCls = resolveCalendarDayColorClass(state.dayStatsMap.get(ymd));
                return `
                  <button
                    type="button"
                    data-action="${idPrefix}-pick"
                    data-date="${ymd}"
                    class="wcal-day-btn tabular ${isSelected ? 'is-selected' : ''} ${isToday ? 'is-today' : ''} ${isOutside ? 'is-outside' : ''} ${colorCls}"
                  >
                    <span>${dNum}</span>
                    ${dNum === 1 ? `<span class="wcal-month-sub">${dObj.getUTCMonth() + 1}월</span>` : ''}
                  </button>
                `;
              })
              .join('')}
          </div>
        `
      )
      .join('');

    return `
      <div class="wcal-shell ${compact ? 'is-compact' : ''}" id="${idPrefix}-root" data-week-start-day="${startDow}">
        <div class="wcal-top-bar">
          <div class="wcal-nav-group">
            <button type="button" id="${idPrefix}-prev-btn" class="btn btn-xs btn-outline" data-action="${idPrefix}-shift" data-delta="${state.expanded ? -28 : -7}">
              ${ICONS.chevronLeft}<span>${state.expanded ? '이전 달' : '이전 주'}</span>
            </button>
            <span id="${idPrefix}-month-title" class="wcal-month-title tabular">${selObj.getUTCFullYear()}년 ${selObj.getUTCMonth() + 1}월</span>
            <button type="button" id="${idPrefix}-next-btn" class="btn btn-xs btn-outline" data-action="${idPrefix}-shift" data-delta="${state.expanded ? 28 : 7}">
              <span>${state.expanded ? '다음 달' : '다음 주'}</span>${ICONS.chevronRight}
            </button>
          </div>
          <div class="wcal-legend">
            <span class="wcal-leg-ok">● ${escapeHtml(legend.ok)}</span>
            <span class="wcal-leg-miss">● ${escapeHtml(legend.miss)}</span>
            <span class="wcal-leg-mixed">● ${escapeHtml(legend.mixed)}</span>
            <span class="wcal-leg-settled">● ${escapeHtml(legend.settled)}</span>
            ${extraControlsHtml}
          </div>
        </div>

        <div class="wcal-tray">
          <div class="wcal-stage">
            <div id="${idPrefix}-glow-y" class="wcal-glow-y" style="transform: translateY(${glowVisualY}px);">
              <div id="${idPrefix}-glow-wake" class="wcal-glow-wake" style="transform: translateX(${pos.col * 100}%);"></div>
              <div id="${idPrefix}-glow-x" class="wcal-glow-x" style="transform: translateX(${pos.col * 100}%);">
                <div id="${idPrefix}-glow-core" class="wcal-glow-core"></div>
              </div>
            </div>

            <div id="${idPrefix}-rows-wrap" class="wcal-rows-wrap" style="height: ${state.expanded ? ROW_HEIGHT * 6 : ROW_HEIGHT}px;">
              <div id="${idPrefix}-rows-inner" class="wcal-rows-inner" style="transform: translateY(${state.expanded ? 0 : -pos.row * ROW_HEIGHT}px);">
                ${rowsHtml}
              </div>
            </div>
          </div>

          <div class="wcal-dow-row">${dowShort.map((w) => `<div>${w}</div>`).join('')}</div>

          <button type="button" id="${idPrefix}-toggle-btn" data-action="${idPrefix}-toggle" class="wcal-handle-btn" title="클릭하거나 위/아래로 드래그하여 1주 ↔ 6주 전환">
            <span class="wcal-handle-bar"></span>
            <span id="${idPrefix}-toggle-label">${state.expanded ? '1주로 접기' : '6주로 펼치기'}</span>
          </button>
        </div>

        <div class="wcal-hero-foot">
          <div class="wcal-foot-left">
            <div id="${idPrefix}-weekday-stage" class="wcal-morph-stage">
              <div class="wcal-weekday" data-raw-text="${escapeHtml(weekdayName)}">${escapeHtml(weekdayName)}</div>
            </div>
            <div class="wcal-rel-line tabular">
              <div id="${idPrefix}-rel-stage" class="wcal-morph-stage">
                <div data-raw-text="${escapeHtml(relLine)}">${escapeHtml(relLine)}</div>
              </div>
            </div>
          </div>
          <div class="wcal-foot-right">
            <div id="${idPrefix}-summary-stage" class="wcal-morph-stage" style="font-weight:750;">
              <div data-raw-text="${escapeHtml(resolvedSummary)}">${escapeHtml(resolvedSummary)}</div>
            </div>
            <button type="button" data-action="${idPrefix}-today" class="wcal-today-link">
              ${selDate === todayStr ? '오늘 기록 보는 중' : `오늘(${todayStr.slice(5).replace('-', '/')})로 이동`}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  function patchDom(containerEl, { summaryText = null } = {}) {
    if (!containerEl) return false;
    const calRoot = containerEl.querySelector(`#${idPrefix}-root`);
    if (!calRoot) return false;
    if (calRoot.dataset.weekStartDay !== String(resolveWeekStartDay())) return false;
    const selDate = state.selectedDate;
    const targetBtn = calRoot.querySelector(`[data-date="${selDate}"]`);
    if (!targetBtn) return false;

    const renderedBtns = Array.from(calRoot.querySelectorAll('.wcal-day-btn'));
    const btnIdx = renderedBtns.indexOf(targetBtn);
    if (btnIdx < 0) return false;
    const domRow = Math.floor(btnIdx / 7);
    const domCol = btnIdx % 7;

    const dx = domCol - state.prevCol;
    const dy = (state.expanded ? domRow : 0) - (state.expanded ? state.prevRow : 0);
    const dir = selDate >= state.prevDate ? 1 : -1;
    const dateChanged = selDate !== state.prevDate;

    const glowY = calRoot.querySelector(`#${idPrefix}-glow-y`);
    const glowX = calRoot.querySelector(`#${idPrefix}-glow-x`);
    const glowWake = calRoot.querySelector(`#${idPrefix}-glow-wake`);
    const glowCore = calRoot.querySelector(`#${idPrefix}-glow-core`);
    const wrap = calRoot.querySelector(`#${idPrefix}-rows-wrap`);
    const inner = calRoot.querySelector(`#${idPrefix}-rows-inner`);

    const visualY = state.expanded ? domRow * ROW_HEIGHT : 0;
    if (glowY) glowY.style.transform = `translateY(${visualY}px)`;
    if (glowX) glowX.style.transform = `translateX(${domCol * 100}%)`;
    if (glowWake) glowWake.style.transform = `translateX(${domCol * 100}%)`;
    if (wrap) wrap.style.height = `${state.expanded ? ROW_HEIGHT * 6 : ROW_HEIGHT}px`;
    if (inner) inner.style.transform = `translateY(${state.expanded ? 0 : -domRow * ROW_HEIGHT}px)`;

    if (dateChanged) {
      animateSelectionTile(glowCore, dx, dy);
    }

    renderedBtns.forEach((b) => {
      const ymd = b.dataset.date;
      b.classList.toggle('is-selected', ymd === selDate);
      b.classList.remove('state-ok', 'state-miss', 'state-mixed', 'state-settled');
      const cls = resolveCalendarDayColorClass(state.dayStatsMap.get(ymd));
      if (cls) b.classList.add(cls);
    });

    const todayStr = getToday();
    const selObj = parseYmdUtc(selDate);
    const prevBtn = calRoot.querySelector(`#${idPrefix}-prev-btn`);
    const nextBtn = calRoot.querySelector(`#${idPrefix}-next-btn`);
    const titleEl = calRoot.querySelector(`#${idPrefix}-month-title`);
    const togLabel = calRoot.querySelector(`#${idPrefix}-toggle-label`);
    if (prevBtn) {
      prevBtn.dataset.delta = String(state.expanded ? -28 : -7);
      prevBtn.innerHTML = `${ICONS.chevronLeft}<span>${state.expanded ? '이전 달' : '이전 주'}</span>`;
    }
    if (nextBtn) {
      nextBtn.dataset.delta = String(state.expanded ? 28 : 7);
      nextBtn.innerHTML = `<span>${state.expanded ? '다음 달' : '다음 주'}</span>${ICONS.chevronRight}`;
    }
    if (titleEl) {
      titleEl.textContent = `${selObj.getUTCFullYear()}년 ${selObj.getUTCMonth() + 1}월`;
    }
    if (togLabel) {
      togLabel.textContent = state.expanded ? '1주로 접기' : '6주로 펼치기';
    }

    const resolvedSummary = summaryText != null ? summaryText : formatDefaultDaySummary(selDate);
    if (dateChanged) {
      morphWeekdayStage(calRoot.querySelector(`#${idPrefix}-weekday-stage`), WEEKDAYS_KO[selObj.getUTCDay()], dir);
      morphStageContent(
        calRoot.querySelector(`#${idPrefix}-rel-stage`),
        `${selObj.getUTCMonth() + 1}월 ${selObj.getUTCDate()}일, ${formatRelativeDayKo(selDate, todayStr)}`,
        dir
      );
      morphStageContent(calRoot.querySelector(`#${idPrefix}-summary-stage`), resolvedSummary, dir);
      const todayBtn = calRoot.querySelector(`[data-action="${idPrefix}-today"]`);
      if (todayBtn) {
        todayBtn.textContent =
          selDate === todayStr ? '오늘 기록 보는 중' : `오늘(${todayStr.slice(5).replace('-', '/')})로 이동`;
      }
    } else if (summaryText != null) {
      morphStageContent(calRoot.querySelector(`#${idPrefix}-summary-stage`), resolvedSummary, 1);
    }

    state.prevCol = domCol;
    state.prevRow = domRow;
    state.prevDate = selDate;
    return true;
  }

  function bindDragEvents(containerEl) {
    if (!containerEl) return () => {};
    const onPointerDown = (e) => {
      const handle = e.target.closest?.(`#${idPrefix}-toggle-btn`);
      if (!handle) return;
      state.dragStartY = e.clientY;
    };
    const onPointerUp = (e) => {
      if (state.dragStartY === null) return;
      const dy = e.clientY - state.dragStartY;
      state.dragStartY = null;
      if (Math.abs(dy) > 18) {
        state.suppressNextToggleClick = true;
        setTimeout(() => {
          state.suppressNextToggleClick = false;
        }, 140);
        const nextExpanded = dy > 0;
        if (state.expanded !== nextExpanded) {
          state.expanded = nextExpanded;
          patchDom(containerEl);
          onToggleExpand?.(state.expanded);
        }
      }
    };
    containerEl.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      containerEl.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }

  async function handleClick(btn, containerEl) {
    const act = btn?.dataset?.action;
    if (!act || !act.startsWith(`${idPrefix}-`)) return false;

    if (act === `${idPrefix}-toggle`) {
      if (state.suppressNextToggleClick) {
        state.suppressNextToggleClick = false;
        return true;
      }
      state.expanded = !state.expanded;
      patchDom(containerEl);
      onToggleExpand?.(state.expanded);
      return true;
    }

    let nextDate = null;
    if (act === `${idPrefix}-pick`) {
      nextDate = btn.dataset.date;
    } else if (act === `${idPrefix}-today`) {
      nextDate = getToday();
    } else if (act === `${idPrefix}-shift`) {
      nextDate = addDaysYmd(state.selectedDate, Number(btn.dataset.delta || 0));
    }

    if (nextDate && /^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      const prevMonth = state.selectedDate.slice(0, 7);
      const nextMonth = nextDate.slice(0, 7);
      state.selectedDate = nextDate;
      const patched = prevMonth === nextMonth ? patchDom(containerEl) : false;
      if (typeof onSelectDate === 'function') {
        await onSelectDate(nextDate, { monthChanged: prevMonth !== nextMonth, patchedInPlace: patched });
      }
      return true;
    }
    return false;
  }

  return {
    getSelectedDate,
    setSelectedDate,
    setCalendarDays,
    isExpanded,
    getSelectedWeekRange,
    getGridRange,
    render,
    patchDom,
    bindDragEvents,
    handleClick,
  };
}
