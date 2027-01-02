import { apiFetch } from '../utils/api.js';
import { escapeHtml, formatKstDateTime, getTodayKstDateStr } from '../utils/format.js';
import { showToast } from '../components/toast.js';
import { ICONS, STATUS_ICONS } from '../utils/icons.js';
import { renderQrSvg } from '../utils/qrSvg.js';
import {
  ACCOUNT_TYPE_OPTIONS,
  ACCOUNT_TYPE_LABELS,
  BANK_OPTIONS,
  buildTossSendUrl,
  cleanAccountDigits,
  maskAccountTail,
  isMobileDevice,
} from '../utils/tossTransfer.js';
import { createWeeklyCalendarController, parseYmdUtc, getWeekStartYmd, getRotatedDowShort } from './weeklyCalendar.js';
import {
  CYCLE_LABELS,
  formatCycleLabel,
  ENTRY_TYPE_LABELS,
  SOURCE_LABELS,
  ACTION_LABELS,
  ENTITY_LABELS,
  WEEKDAY_KO,
  formatWonSigned,
  formatWonPlain,
  formatShortDateNoWeekday,
  shiftDateStr,
  clampNonNegInt,
  renderRewardPills,
  renderStatusBadge,
  renderStatusIcon,
  renderAmountStepperMarkup,
  renderAuditSummary,
  renderDiffSummary,
  REMIND_TARGET_LABELS,
  parseRemindDaysCsv,
  formatRemindDaysShort,
} from './praiseUtils.js';

export function createParentPraiseController({ getChildren, getRender, onReloadOverview, getOverviewSettings = null }) {
  const today = getTodayKstDateStr();
  const readNavPref = (key, valid, fallback) => {
    try {
      const saved = localStorage.getItem(key);
      return valid.includes(saved) ? saved : fallback;
    } catch {
      return fallback;
    }
  };
  const saveNavPref = (key, val) => {
    try {
      localStorage.setItem(key, val);
    } catch {
      // ignore storage errors
    }
  };
  const state = {
    initialized: false,
    loading: false,
    subTab: readNavPref('ktm_parent_praise_subtab', ['inbox', 'items', 'history', 'allowance'], 'inbox'), // 'inbox' | 'items' | 'history' | 'allowance'
    inboxMode: readNavPref('ktm_parent_praise_inbox_mode', ['requests', 'check'], 'requests'), // 'requests' | 'check'
    inboxFilter: 'all', // 'all' | 'item_request' | 'money_settlement' | 'time_request' | 'check_confirm'
    directCheckDate: today,
    directCheckChildId: null,
    directCheckRows: [],
    directCheckPeriodRows: [],
    focusCardId: null,
    inbox: null,
    items: [],
    itemChildFilter: 'all',
    showInactiveItems: false,
    historyRows: [],
    historyAllSummaryRows: [],
    calendarCheckRows: [],
    calendarAllSummaryRows: [],
    historyViewMode: readNavPref('ktm_parent_praise_history_mode', ['calendar', 'table', 'audit'], 'calendar'), // 'calendar' | 'table' | 'audit'
    historyFrom: shiftDateStr(today, -6),
    historyTo: today,
    historyChildFilter: 'all',
    historyCycleFilter: 'all',
    historySettlementFilter: 'all',
    historyQuery: '',
    summaryChildTabId: null,
    calendarRangeKey: '',
    calendarDays: [],
    allowance: null,
    allowanceMonth: today.slice(0, 7),
    allowanceChildFilter: 'all',
    auditLogs: [],
    auditSummaryRows: [],
    auditSourceFilter: 'all',
    auditEntityFilter: 'all',
    auditQuery: '',
    bankAccounts: [],
    autoSettleSettings: null,
    modal: null, // null | { type: 'item' | 'approve_item_req' | 'reject' | 'excel_preview' | 'allowance_entry' | 'allowance_rule' | 'settle_modal' | 'account_form' | 'auto_settle_modal', ... }
    itemDraft: null,
    rejectDraft: { kind: '', id: 0, reason: '' },
    excelPreview: null,
    entryDraft: null,
    ruleDraft: null,
    settleModalDraft: null,
    accountDraft: null,
    autoSettleDraft: null,
    recentSettledOpen: false,
    busy: false,
  };

  let mountedRootEl = null;

  function getAccountsForChild(childId) {
    return (state.bankAccounts || []).filter((a) => Number(a.child_id) === Number(childId));
  }

  function formatMinSigned(mins) {
    const n = Math.round(Number(mins || 0));
    if (n > 0) return `+${n}분`;
    if (n < 0) return `${n}분`;
    return '0분';
  }

  function isCheckLocked(ck) {
    if (!ck) return false;
    return ['requested', 'settled'].includes(ck.money_status) || ['requested', 'applied'].includes(ck.time_status);
  }

  function getConfiguredCycleSettings() {
    const ov = typeof getOverviewSettings === 'function' ? getOverviewSettings() : null;
    const raw = state.autoSettleSettings || state.inbox?.auto_settle_settings || ov || {};
    const rawEnd = Number.isInteger(Number(raw.praise_cycle_end_day))
      ? Number(raw.praise_cycle_end_day)
      : Number.isInteger(Number(raw.praise_auto_settle_day))
        ? Number(raw.praise_auto_settle_day)
        : 0;
    const endDay = ((rawEnd % 7) + 7) % 7;
    const weekStartDay = (endDay + 1) % 7;
    const rawOpen = Number.isInteger(Number(raw.praise_settle_open_day))
      ? Number(raw.praise_settle_open_day)
      : (endDay + 5) % 7;
    return {
      praise_cycle_end_day: endDay,
      praise_week_start_day: weekStartDay,
      praise_settle_open_day: ((rawOpen % 7) + 7) % 7,
      praise_settle_open_time_hhmm: raw.praise_settle_open_time_hhmm || '17:00',
      praise_settle_holiday_early_open: raw.praise_settle_holiday_early_open !== false,
      praise_auto_settle_enabled: raw.praise_auto_settle_enabled !== false,
      praise_auto_settle_day: endDay,
      praise_auto_settle_time_hhmm: raw.praise_auto_settle_time_hhmm || '17:00',
    };
  }

  function getConfiguredPraiseWeekStartDay() {
    return getConfiguredCycleSettings().praise_week_start_day;
  }

  function getPraiseWeekStartStr(dateStr) {
    return getWeekStartYmd(dateStr, getConfiguredPraiseWeekStartDay());
  }

  function getEnclosingWeekMonthRange(dateStr) {
    const wkStart = getPraiseWeekStartStr(dateStr);
    const wkEndDt = parseYmdUtc(wkStart);
    wkEndDt.setUTCDate(wkEndDt.getUTCDate() + 6);
    const wkEnd = `${wkEndDt.getUTCFullYear()}-${String(wkEndDt.getUTCMonth() + 1).padStart(2, '0')}-${String(wkEndDt.getUTCDate()).padStart(2, '0')}`;
    const [y, m] = dateStr.split('-').map(Number);
    const mStart = `${dateStr.slice(0, 7)}-01`;
    const mLastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const mEnd = `${dateStr.slice(0, 7)}-${String(mLastDay).padStart(2, '0')}`;
    return {
      from: wkStart < mStart ? wkStart : mStart,
      to: wkEnd > mEnd ? wkEnd : mEnd,
      wkStart,
      monthKey: dateStr.slice(0, 7),
    };
  }

  function getParentPeriodInfo({ item, childId, selDate, periodRows }) {
    if (!item || (item.cycle !== 'weekly' && item.cycle !== 'monthly')) {
      return { count: 0, target: 1, periodDone: null };
    }
    const target = Math.max(1, Number(item.target_count || 1));
    const { wkStart, monthKey } = getEnclosingWeekMonthRange(selDate);
    let count = 0;
    const otherChecks = [];
    for (const r of periodRows || []) {
      if (Number(r.item_id) !== Number(item.id)) continue;
      if (Number(r.child_id) !== Number(childId)) continue;
      if (r.result !== 'achieved' || r.confirm_status === 'rejected') continue;
      const inPeriod =
        item.cycle === 'weekly'
          ? getPraiseWeekStartStr(r.check_date) === wkStart
          : String(r.check_date || '').startsWith(monthKey);
      if (!inPeriod) continue;
      count++;
      if (r.check_date !== selDate) otherChecks.push(r);
    }
    otherChecks.sort((a, b) => (a.check_date < b.check_date ? -1 : a.check_date > b.check_date ? 1 : 0));
    const periodDone = otherChecks.length >= target ? otherChecks[otherChecks.length - 1] : null;
    return { count, target, periodDone };
  }

  function renderParentCheckRow({ childId, childName, item, ck, selDate, isFutureDate, showChildPrefix = false, periodInfo = null }) {
    const title = item ? item.title : ck?.snapshot_title || '(삭제된 항목)';
    const description = String(item ? item.description || '' : ck?.item_description || '').trim();
    const cycle = item ? item.cycle : ck?.period_type || 'daily';
    const targetCount = item ? Math.max(1, Number(item.target_count || 1)) : Math.max(1, Number(periodInfo?.target || 1));
    const periodCount = Number(periodInfo?.count || 0);
    const periodDone = periodInfo?.periodDone || null;
    const isAch = ck?.result === 'achieved';
    const isMiss = ck?.result === 'missed';
    const isPending = ck?.confirm_status === 'pending';
    const isRejected = ck?.confirm_status === 'rejected';
    const locked = isCheckLocked(ck);
    const archivedItem = !item;
    const bAmt = item ? Number(item.bonus_amount || 0) : Number(ck?.snapshot_bonus_amount || 0);
    const bMin = item ? Number(item.bonus_minutes || 0) : Number(ck?.snapshot_bonus_minutes || 0);
    const pAmt = item ? Number(item.penalty_amount || 0) : Number(ck?.snapshot_penalty_amount || 0);
    const pMin = item ? Number(item.penalty_minutes || 0) : Number(ck?.snapshot_penalty_minutes || 0);
    const periodLbl = cycle === 'weekly' ? '이번 주' : '이번 달';
    const periodDoneLabel = periodDone
      ? targetCount === 1
        ? `${periodLbl} 완료 (${Number(periodDone.check_date.slice(5, 7))}/${Number(periodDone.check_date.slice(8, 10))})`
        : `${periodLbl} 완료 (${periodCount}/${targetCount})`
      : '';
    const periodProgressLabel =
      !periodDone && (cycle === 'weekly' || cycle === 'monthly') && targetCount > 1 && periodCount > 0
        ? `${periodLbl} ${periodCount}/${targetCount}회`
        : '';

    const showArchivedInActions = Boolean(archivedItem && ck && !locked && !isPending);
    let actionsHtml = '';
    if (locked) {
      actionsHtml = `<span class="praise-pill is-muted">정산잠김</span>`;
    } else if (isPending && ck) {
      actionsHtml = `
        <button type="button" class="btn praise-ico-btn is-solid is-round" data-action="pp-review-check" data-id="${ck.id}" data-decision="approve" title="승인" aria-label="승인" ${state.busy ? 'disabled' : ''}><span class="praise-ico-cap">${STATUS_ICONS.approved}</span></button>
        <button type="button" class="btn praise-ico-btn is-solid is-round" data-action="pp-open-reject" data-kind="check" data-id="${ck.id}" title="반려" aria-label="반려" ${state.busy ? 'disabled' : ''}><span class="praise-ico-cap">${STATUS_ICONS.rejected}</span></button>
      `;
    } else if (showArchivedInActions) {
      actionsHtml = `<span class="praise-pill is-muted">보관됨</span>`;
    } else if (item) {
      const achActive = (isAch && !isRejected) || Boolean(periodDone);
      const missActive = isMiss && !isRejected;
      const achDisabled = isFutureDate || state.busy || Boolean(periodDone);
      const achTitle = periodDone ? `${periodDoneLabel} · 기존 날짜에서 수정/취소 가능` : achActive ? '달성됨 (다시 누르면 취소)' : '달성';
      actionsHtml = `
        <div class="praise-ico-well">
          <button type="button" class="btn praise-ico-btn ${achActive ? 'is-done is-ok' : ''}" data-action="pp-parent-check" data-child-id="${childId}" data-item-id="${item.id}" data-check-id="${ck?.id || ''}" data-date="${selDate}" data-result="achieved" data-confirm="${ck?.confirm_status || ''}" title="${escapeHtml(achTitle)}" aria-label="${escapeHtml(periodDone ? periodDoneLabel : achActive ? '달성됨' : '달성')}" aria-pressed="${achActive ? 'true' : 'false'}" ${achDisabled ? 'disabled' : ''}><span class="praise-ico-cap">${STATUS_ICONS.achieved}<span class="puck-slit" data-led="ok" aria-hidden="true"></span></span></button>
          <button type="button" class="btn praise-ico-btn ${missActive ? 'is-done is-danger' : ''}" data-action="pp-parent-check" data-child-id="${childId}" data-item-id="${item.id}" data-check-id="${ck?.id || ''}" data-date="${selDate}" data-result="missed" data-confirm="${ck?.confirm_status || ''}" title="${missActive ? '미달성됨 (다시 누르면 취소)' : '미달성'}" aria-label="${missActive ? '미달성됨' : '미달성'}" aria-pressed="${missActive ? 'true' : 'false'}" ${isFutureDate || state.busy ? 'disabled' : ''}><span class="praise-ico-cap">${STATUS_ICONS.missed}<span class="puck-slit" data-led="danger" aria-hidden="true"></span></span></button>
        </div>
      `;
    }

    const statusBadges = [];
    if (ck?.confirm_status && ck.confirm_status !== 'auto_approved') {
      statusBadges.push(renderStatusBadge('확인', ck.confirm_status));
    }
    if (ck?.money_status && ck.money_status !== 'none') {
      statusBadges.push(renderStatusBadge('금액', ck.money_status));
    }
    if (ck?.time_status && ck.time_status !== 'none') {
      statusBadges.push(renderStatusBadge('시간', ck.time_status));
    }
    if (ck && !locked && !isPending && !isFutureDate && (archivedItem || isRejected)) {
      statusBadges.push(
        `<button type="button" class="praise-inline-del" data-action="pp-del-check" data-id="${ck.id}" ${state.busy ? 'disabled' : ''}>기록 삭제</button>`
      );
    }

    return `
      <div class="rec-day-row praise-parent-day-row ${isPending ? 'is-pending' : (isAch && !isRejected) || periodDone ? 'is-achieved' : isMiss && !isRejected ? 'is-missed' : ''}">
        <div class="praise-parent-day-main">
          <div class="praise-parent-day-title">
            ${showChildPrefix ? `<span class="praise-target-pill">${escapeHtml(childName)}</span>` : ''}
            <strong>${escapeHtml(title)}</strong>
            <span class="praise-pill is-muted">${escapeHtml(formatCycleLabel(cycle, targetCount))}</span>
            ${periodDoneLabel ? `<span class="praise-pill is-ok">${escapeHtml(periodDoneLabel)}</span>` : ''}
            ${periodProgressLabel ? `<span class="praise-pill is-muted tabular">${escapeHtml(periodProgressLabel)}</span>` : ''}
            ${archivedItem && !showArchivedInActions ? `<span class="praise-pill is-muted">보관됨</span>` : ''}
          </div>
          ${description ? `<div class="helper-text" style="margin-top:2px;">${escapeHtml(description)}</div>` : ''}
          <div class="praise-pill-row" style="margin-top:4px;">
            ${renderRewardPills(bAmt, bMin, pAmt, pMin)}
            ${statusBadges.join('')}
          </div>
          ${isRejected && ck?.confirm_note ? `<div class="helper-text praise-neg" style="margin-top:2px;">반려 사유: ${escapeHtml(ck.confirm_note)}</div>` : ''}
        </div>
        <div class="praise-parent-day-actions">
          ${actionsHtml}
        </div>
      </div>
    `;
  }

  function formatMinutesSigned(mins) {
    const n = Number(mins || 0);
    if (n > 0) return `+${n.toLocaleString('ko-KR')}분`;
    if (n < 0) return `−${Math.abs(n).toLocaleString('ko-KR')}분`;
    return '0분';
  }

  function formatCheckAmountTime(r) {
    const amt =
      r.result === 'achieved'
        ? Number(r.snapshot_bonus_amount || 0)
        : -Number(r.snapshot_penalty_amount || 0);
    const mins =
      r.result === 'achieved'
        ? Number(r.snapshot_bonus_minutes || 0)
        : -Number(r.snapshot_penalty_minutes || 0);
    const parts = [];
    if (amt !== 0) parts.push(formatWonSigned(amt));
    if (mins !== 0) parts.push(formatMinutesSigned(mins));
    return parts.length ? parts.join(' / ') : '-';
  }

  function renderDesignTabs({ items, activeId, actionName, ariaLabel, compact = false, fullWidth = false }) {
    if (!Array.isArray(items) || items.length === 0) return '';
    const activeIdx = Math.max(
      0,
      items.findIndex((it) => String(it.id) === String(activeId))
    );
    return `
      <div class="tabs praise-design-tabs ${compact ? 'is-compact' : ''} ${fullWidth ? 'is-full' : ''}" role="tablist" aria-label="${escapeHtml(ariaLabel)}" style="--tab-count: ${items.length};">
        <div class="nav-slider" style="transform: translateX(${activeIdx * 100}%);"></div>
        ${items
          .map((it, idx) => {
            const active = idx === activeIdx;
            const dotHtml = it.color
              ? `<span class="praise-tab-dot" style="--dot-color:${escapeHtml(it.color)};" aria-hidden="true"></span>`
              : '';
            const badgeHtml =
              Number(it.badge || 0) > 0
                ? `<span class="praise-tab-badge tabular">${Number(it.badge)}</span>`
                : '';
            return `<button type="button" role="tab" aria-selected="${active ? 'true' : 'false'}" class="tab-btn ${active ? 'active' : ''}" data-action="${escapeHtml(actionName)}" data-val="${escapeHtml(String(it.id))}">${dotHtml}<span>${escapeHtml(it.label)}</span>${badgeHtml}</button>`;
          })
          .join('')}
      </div>
    `;
  }

  function buildDayItemsHtml(selDate) {
    const selObj = parseYmdUtc(selDate);
    const allChildren = getChildren();
    const targetChildren =
      state.historyChildFilter === 'all'
        ? allChildren
        : allChildren.filter((c) => String(c.id) === String(state.historyChildFilter));

    const sections = [];
    for (const child of targetChildren) {
      const childChecks = (state.calendarCheckRows || []).filter(
        (r) => r.check_date === selDate && Number(r.child_id) === Number(child.id)
      );
      if (childChecks.length === 0) continue;

      const achCnt = childChecks.filter((r) => r.result === 'achieved' && r.confirm_status !== 'rejected').length;
      const missCnt = childChecks.filter((r) => r.result === 'missed' && r.confirm_status !== 'rejected').length;
      const metaParts = [];
      if (achCnt > 0) metaParts.push(`달성 ${achCnt}`);
      if (missCnt > 0) metaParts.push(`미달성 ${missCnt}`);

      const rowsHtml = childChecks
        .map((r) => {
          const confirmBadgeStatus =
            r.confirm_status === 'auto_approved' || !r.confirm_status ? 'approved' : r.confirm_status;
          const desc = String(r.item_description || '').trim();
          const valText = formatCheckAmountTime(r);
          return `
            <div class="rec-day-row praise-parent-day-row praise-hist-row ${r.confirm_status === 'pending' ? 'is-pending' : r.result === 'achieved' && r.confirm_status !== 'rejected' ? 'is-achieved' : r.result === 'missed' && r.confirm_status !== 'rejected' ? 'is-missed' : ''}">
              <div class="praise-parent-day-main">
                <div class="praise-parent-day-title">
                  <strong>${escapeHtml(r.snapshot_title)}</strong>
                  ${renderStatusIcon(r.result === 'achieved' ? 'achieved' : 'missed', { size: 'sm' })}
                  ${valText !== '-' ? `<span class="helper-text tabular" style="margin:0;">${escapeHtml(valText)}</span>` : ''}
                </div>
                ${desc ? `<div class="helper-text" style="margin-top:2px;">${escapeHtml(desc)}</div>` : ''}
                ${r.confirm_status === 'rejected' && r.confirm_note ? `<div class="helper-text praise-neg" style="margin-top:2px;">반려 사유: ${escapeHtml(r.confirm_note)}</div>` : ''}
              </div>
              <div class="praise-parent-day-actions">
                ${renderStatusIcon(confirmBadgeStatus, { size: 'md' })}
              </div>
            </div>
          `;
        })
        .join('');

      sections.push(`
        <div class="praise-child-day-group">
          <div class="praise-child-day-head">
            <strong>${escapeHtml(child.name)}</strong>
            <span class="helper-text tabular">${escapeHtml(metaParts.join(' · ') || `${childChecks.length}건`)}</span>
          </div>
          ${rowsHtml}
        </div>
      `);
    }

    if (sections.length === 0) {
      return `<div style="padding:18px; text-align:center;" class="helper-text">${selObj.getUTCMonth() + 1}월 ${selObj.getUTCDate()}일에는 등록된 칭찬·벌금 기록이 없습니다.</div>`;
    }
    return sections.join('');
  }

  const calCtrl = createWeeklyCalendarController({
    idPrefix: 'pp-wcal',
    initialDate: today,
    getTodayStr: getTodayKstDateStr,
    getWeekStartDay: getConfiguredPraiseWeekStartDay,
    onToggleExpand: () => getRender()(),
    onSelectDate: async (nextDate, { monthChanged, patchedInPlace }) => {
      if (monthChanged) {
        await loadTabData('history');
        return;
      }
      if (patchedInPlace && mountedRootEl) {
        const listEl = mountedRootEl.querySelector('#pp-wcal-day-list');
        if (listEl) {
          listEl.innerHTML = buildDayItemsHtml(nextDate);
          listEl.classList.remove('rb-panel-enter');
          void listEl.offsetWidth;
          listEl.classList.add('rb-panel-enter');
        }
        if (!calCtrl.isExpanded()) {
          const sumWrap = mountedRootEl.querySelector('#pp-cal-summary-wrap');
          if (sumWrap) {
            const wk = calCtrl.getSelectedWeekRange(nextDate);
            const allRows = state.calendarAllSummaryRows?.length ? state.calendarAllSummaryRows : state.calendarCheckRows || [];
            const wkRows = allRows.filter((r) => r.check_date >= wk.weekStart && r.check_date <= wk.weekEnd);
            sumWrap.innerHTML = buildCalSummarySectionHtml(wkRows, `${wk.label} 주간 합계`);
          }
        }
      } else {
        getRender()();
      }
    },
  });

  function defaultItemDraft(existing = null, reqOverride = null) {
    if (existing) {
      return {
        id: existing.id,
        child_id: existing.child_id == null ? 'all' : String(existing.child_id),
        category: existing.category || '생활',
        title: existing.title || '',
        description: existing.description || '',
        bonus_amount: Number(existing.bonus_amount ?? 500),
        bonus_minutes: Number(existing.bonus_minutes ?? 0),
        penalty_amount: Number(existing.penalty_amount ?? 0),
        penalty_minutes: Number(existing.penalty_minutes ?? 0),
        cycle: existing.cycle || 'daily',
        target_count: Math.max(1, Number(existing.target_count || 1)),
        start_date: existing.start_date || getTodayKstDateStr(),
        end_date: existing.end_date || '',
        requires_parent_confirm: Boolean(existing.requires_parent_confirm),
        remind_enabled: Boolean(existing.remind_enabled),
        remind_time_hhmm: existing.remind_time_hhmm || '19:00',
        remind_days: parseRemindDaysCsv(existing.remind_days || '0,1,2,3,4,5,6'),
        remind_target: ['child', 'parent', 'both'].includes(existing.remind_target) ? existing.remind_target : 'child',
      };
    }
    if (reqOverride) {
      return {
        requestId: reqOverride.id,
        child_id: String(reqOverride.child_id),
        category: reqOverride.category || '생활',
        title: reqOverride.title || '',
        description: reqOverride.description || '',
        bonus_amount: Number(reqOverride.proposed_bonus_amount ?? 500),
        bonus_minutes: Number(reqOverride.proposed_bonus_minutes ?? 0),
        penalty_amount: Number(reqOverride.proposed_penalty_amount ?? 0),
        penalty_minutes: Number(reqOverride.proposed_penalty_minutes ?? 0),
        cycle: reqOverride.proposed_cycle || 'daily',
        target_count: Math.max(1, Number(reqOverride.proposed_target_count || 1)),
        start_date: reqOverride.proposed_start_date || getTodayKstDateStr(),
        end_date: reqOverride.proposed_end_date || '',
        requires_parent_confirm: true,
        remind_enabled: false,
        remind_time_hhmm: '19:00',
        remind_days: [0, 1, 2, 3, 4, 5, 6],
        remind_target: 'child',
      };
    }
    // User-requested defaults: bonus 500 won / 0 min, penalty 0 won / 0 min
    return {
      id: null,
      child_id: 'all',
      category: '생활',
      title: '',
      description: '',
      bonus_amount: 500,
      bonus_minutes: 0,
      penalty_amount: 0,
      penalty_minutes: 0,
      cycle: 'daily',
      target_count: 1,
      start_date: getTodayKstDateStr(),
      end_date: '',
      requires_parent_confirm: true,
      remind_enabled: false,
      remind_time_hhmm: '19:00',
      remind_days: [0, 1, 2, 3, 4, 5, 6],
      remind_target: 'child',
    };
  }

  async function loadTabData(tab = state.subTab, doRender = true) {
    state.initialized = true;
    state.loading = true;
    try {
      if (tab === 'inbox') {
        const dDate = state.directCheckDate || getTodayKstDateStr();
        const { from: pFrom, to: pTo } = getEnclosingWeekMonthRange(dDate);
        const [inboxRes, itemsRes, periodHistRes] = await Promise.all([
          apiFetch('/api/parent/praise/inbox'),
          apiFetch('/api/parent/praise/items?include_inactive=1'),
          apiFetch(`/api/parent/praise/history?from=${pFrom}&to=${pTo}&limit=500`),
        ]);
        state.inbox = inboxRes;
        if (Array.isArray(inboxRes?.bank_accounts)) state.bankAccounts = inboxRes.bank_accounts;
        if (inboxRes?.auto_settle_settings) state.autoSettleSettings = inboxRes.auto_settle_settings;
        state.items = itemsRes.items || [];
        const pRows = periodHistRes.rows || [];
        state.directCheckPeriodRows = pRows;
        state.directCheckRows = pRows.filter((r) => r.check_date === dDate);
      } else if (tab === 'items') {
        const res = await apiFetch('/api/parent/praise/items?include_inactive=1');
        state.items = res.items || [];
      } else if (tab === 'history') {
        if (state.historyViewMode === 'calendar') {
          const { gridStart, gridEnd } = calCtrl.getGridRange();
          const qs = new URLSearchParams({ from: gridStart, to: gridEnd });
          const qsAll = new URLSearchParams({ from: gridStart, to: gridEnd, limit: '500' });
          if (state.historyChildFilter !== 'all') qs.set('child_id', state.historyChildFilter);
          const reqs = [
            apiFetch(`/api/parent/praise/calendar?${qs.toString()}`),
            apiFetch(`/api/parent/praise/history?${qs.toString()}&limit=500`),
          ];
          if (state.historyChildFilter !== 'all') {
            reqs.push(apiFetch(`/api/parent/praise/history?${qsAll.toString()}`));
          }
          const [cal, hist, allHist] = await Promise.all(reqs);
          state.calendarDays = cal.days || [];
          calCtrl.setCalendarDays(state.calendarDays);
          state.calendarCheckRows = hist.rows || [];
          state.calendarAllSummaryRows = allHist ? allHist.rows || [] : state.calendarCheckRows;
        } else if (state.historyViewMode === 'audit') {
          const qs = new URLSearchParams();
          if (state.auditEntityFilter !== 'all') qs.set('entity_type', state.auditEntityFilter);
          if (state.auditSourceFilter !== 'all') qs.set('source', state.auditSourceFilter);
          if (state.auditQuery.trim()) qs.set('q', state.auditQuery.trim());
          const selDate = calCtrl.getSelectedDate();
          const monthKey = selDate.slice(0, 7);
          const [mY, mM] = monthKey.split('-');
          const monthStart = `${monthKey}-01`;
          const lastDay = new Date(Date.UTC(Number(mY), Number(mM), 0)).getUTCDate();
          const monthEnd = `${monthKey}-${String(lastDay).padStart(2, '0')}`;
          const [res, sumRes] = await Promise.all([
            apiFetch(`/api/parent/praise/audit-logs?${qs.toString()}`),
            apiFetch(`/api/parent/praise/history?from=${monthStart}&to=${monthEnd}&limit=500`),
          ]);
          state.auditLogs = res.logs || [];
          state.auditSummaryRows = sumRes.rows || [];
        } else {
          const qs = new URLSearchParams({
            from: state.historyFrom,
            to: state.historyTo,
          });
          const qsAll = new URLSearchParams({
            from: state.historyFrom,
            to: state.historyTo,
            limit: '500',
          });
          if (state.historyChildFilter !== 'all') qs.set('child_id', state.historyChildFilter);
          if (state.historyCycleFilter !== 'all') {
            qs.set('cycle', state.historyCycleFilter);
            qsAll.set('cycle', state.historyCycleFilter);
          }
          if (state.historySettlementFilter !== 'all') {
            qs.set('settlement', state.historySettlementFilter);
            qsAll.set('settlement', state.historySettlementFilter);
          }
          if (state.historyQuery.trim()) {
            qs.set('q', state.historyQuery.trim());
            qsAll.set('q', state.historyQuery.trim());
          }
          const reqs = [apiFetch(`/api/parent/praise/history?${qs.toString()}`)];
          if (state.historyChildFilter !== 'all') {
            reqs.push(apiFetch(`/api/parent/praise/history?${qsAll.toString()}`));
          }
          const [res, allRes] = await Promise.all(reqs);
          state.historyRows = res.rows || [];
          state.historyAllSummaryRows = allRes ? allRes.rows || [] : state.historyRows;
        }
      } else if (tab === 'allowance') {
        const qs = new URLSearchParams({ month: state.allowanceMonth });
        if (state.allowanceChildFilter !== 'all') qs.set('child_id', state.allowanceChildFilter);
        state.allowance = await apiFetch(`/api/parent/allowance?${qs.toString()}`);
        if (Array.isArray(state.allowance?.bank_accounts)) state.bankAccounts = state.allowance.bank_accounts;
      } else if (tab === 'audit') {
        const qs = new URLSearchParams();
        if (state.auditEntityFilter !== 'all') qs.set('entity_type', state.auditEntityFilter);
        if (state.auditSourceFilter !== 'all') qs.set('source', state.auditSourceFilter);
        if (state.auditQuery.trim()) qs.set('q', state.auditQuery.trim());
        const res = await apiFetch(`/api/parent/praise/audit-logs?${qs.toString()}`);
        state.auditLogs = res.logs || [];
      }
    } catch (err) {
      showToast(err.message, true);
    } finally {
      state.loading = false;
      if (doRender) getRender()();
    }
  }

  function ensureLoaded() {
    if (!state.initialized && !state.loading) {
      loadTabData(state.subTab);
    }
  }

  function refreshIfVisible() {
    if (state.initialized && !state.loading) {
      loadTabData(state.subTab);
    }
  }

  function renderDirectCheckPanel() {
    const allChildren = getChildren();
    if (allChildren.length === 0) {
      return `<div class="card" style="padding:20px; text-align:center;"><p class="helper-text">등록된 자녀가 없습니다.</p></div>`;
    }
    const todayStr = getTodayKstDateStr();
    const selDate = state.directCheckDate || todayStr;
    const isFutureDate = selDate > todayStr;
    const activeChild =
      allChildren.find((c) => String(c.id) === String(state.directCheckChildId)) || allChildren[0];
    if (state.directCheckChildId !== activeChild.id) {
      state.directCheckChildId = activeChild.id;
    }

    const childTabItems = allChildren.map((c) => {
      const pendCnt = (state.directCheckRows || []).filter(
        (r) => Number(r.child_id) === Number(c.id) && r.confirm_status === 'pending'
      ).length;
      return {
        id: c.id,
        label: c.name,
        color: c.avatar_color || '',
        badge: pendCnt,
      };
    });

    const applicableItems = (state.items || []).filter(
      (it) =>
        it.is_active &&
        (it.child_id == null || Number(it.child_id) === Number(activeChild.id)) &&
        it.start_date <= selDate &&
        (!it.end_date || it.end_date >= selDate)
    );
    const childChecks = (state.directCheckRows || []).filter(
      (r) => r.check_date === selDate && Number(r.child_id) === Number(activeChild.id)
    );
    const checkByItemId = new Map();
    const matchedItemIds = new Set();
    for (const ck of childChecks) {
      if (ck.item_id != null) checkByItemId.set(Number(ck.item_id), ck);
    }

    const rowsHtml = [];
    let achievedCnt = 0;
    let missedCnt = 0;
    let pendingCnt = 0;
    for (const it of applicableItems) {
      const ck = checkByItemId.get(Number(it.id)) || null;
      if (ck) {
        matchedItemIds.add(Number(it.id));
        if (ck.result === 'achieved' && ck.confirm_status !== 'rejected') achievedCnt++;
        if (ck.result === 'missed' && ck.confirm_status !== 'rejected') missedCnt++;
        if (ck.confirm_status === 'pending') pendingCnt++;
      }
      rowsHtml.push(
        renderParentCheckRow({
          childId: activeChild.id,
          childName: activeChild.name,
          item: it,
          ck,
          selDate,
          isFutureDate,
          showChildPrefix: false,
          periodInfo: getParentPeriodInfo({
            item: it,
            childId: activeChild.id,
            selDate,
            periodRows: state.directCheckPeriodRows,
          }),
        })
      );
    }
    for (const ck of childChecks) {
      if (ck.item_id != null && matchedItemIds.has(Number(ck.item_id))) continue;
      if (ck.result === 'achieved' && ck.confirm_status !== 'rejected') achievedCnt++;
      if (ck.result === 'missed' && ck.confirm_status !== 'rejected') missedCnt++;
      if (ck.confirm_status === 'pending') pendingCnt++;
      rowsHtml.push(
        renderParentCheckRow({
          childId: activeChild.id,
          childName: activeChild.name,
          item: null,
          ck,
          selDate,
          isFutureDate,
          showChildPrefix: false,
        })
      );
    }

    const metaParts = [`달성 ${achievedCnt} / ${applicableItems.length}`];
    if (missedCnt > 0) metaParts.push(`미달성 ${missedCnt}`);
    if (pendingCnt > 0) metaParts.push(`대기 ${pendingCnt}`);

    return `
      <div class="card praise-toolbar">
        <div class="praise-date-range">
          <input type="date" class="input" data-pp-direct="date" value="${escapeHtml(selDate)}" />
          ${selDate !== todayStr ? `<button type="button" class="btn btn-sm btn-outline" data-action="pp-direct-today">오늘</button>` : `<span class="praise-pill is-accent">오늘</span>`}
        </div>
        ${renderDesignTabs({
          items: childTabItems,
          activeId: activeChild.id,
          actionName: 'pp-direct-child',
          ariaLabel: '직접 체크할 자녀 선택',
          compact: true,
        })}
      </div>
      ${
        isFutureDate
          ? `<div class="praise-warn-box">미래 날짜(${escapeHtml(selDate)})는 항목 미리보기만 가능하며, 달성·미달성 처리는 오늘 이전 날짜에 할 수 있습니다.</div>`
          : ''
      }
      <section class="card records-card">
        <div class="records-card-head">
          <strong style="font-size:14px;">${escapeHtml(activeChild.name)} · ${escapeHtml(formatShortDateNoWeekday(selDate))} 칭찬·벌금 체크</strong>
          <span class="helper-text tabular" style="margin:0;">${escapeHtml(metaParts.join(' · '))}</span>
        </div>
        ${
          rowsHtml.length === 0
            ? `<div style="padding:22px; text-align:center;" class="helper-text">이 날짜에 적용되는 칭찬·벌금 항목이 없습니다.</div>`
            : rowsHtml.join('')
        }
      </section>
      <p class="helper-text">※ 부모가 직접 누른 달성·미달성은 대기 없이 바로 <strong>승인</strong> 상태로 저장되며, 이미 눌린 버튼을 다시 누르면 취소됩니다. <strong>조회·이력</strong> 탭에서 합계와 기록을 볼 수 있습니다.</p>
    `;
  }

  function renderInbox() {
    const inbox = state.inbox;
    if (!inbox) return `<div class="card" style="padding:20px; text-align:center;"><p class="helper-text">승인·체크 목록 불러오는 중...</p></div>`;

    const sum = inbox.summary || {};
    const topTabsHtml = renderDesignTabs({
      items: [
        { id: 'requests', label: '대기 요청', badge: Number(sum.total || 0) },
        { id: 'check', label: '직접 체크' },
      ],
      activeId: state.inboxMode || 'requests',
      actionName: 'pp-inbox-mode',
      ariaLabel: '승인·체크 보기 전환',
      fullWidth: true,
    });

    if (state.inboxMode === 'check') {
      return `
        <div class="praise-stack">
          ${topTabsHtml}
          ${renderDirectCheckPanel()}
        </div>
      `;
    }

    const f = state.inboxFilter || 'all';
    const cards = [];

    if (f === 'all' || f === 'item_request') {
      for (const r of inbox.item_requests || []) {
        const fid = `req-${r.id}`;
        cards.push(`
          <article class="card praise-inbox-card ${state.focusCardId === fid ? 'focus-ring' : ''}" data-focus-id="${fid}">
            <div class="praise-req-top">
              <span class="praise-pill is-accent">${ICONS.plus}<span>새 항목 요청</span></span>
              <span class="helper-text">${escapeHtml(r.child_name)} · ${escapeHtml(formatKstDateTime(r.created_at))}</span>
            </div>
            <h4 class="praise-card-h">${escapeHtml(r.title)}</h4>
            ${r.description ? `<p class="helper-text" style="margin-top:-2px;">${escapeHtml(r.description)}</p>` : ''}
            <div class="praise-pill-row">${renderRewardPills(r.proposed_bonus_amount, r.proposed_bonus_minutes, r.proposed_penalty_amount, r.proposed_penalty_minutes)}</div>
            <p class="helper-text">주기: ${escapeHtml(formatCycleLabel(r.proposed_cycle, r.proposed_target_count))} ${r.child_note ? `· 메모: "${escapeHtml(r.child_note)}"` : ''}</p>
            <div class="praise-inbox-actions">
              <button type="button" class="btn btn-sm praise-ok-btn" data-action="pp-approve-item-req" data-id="${r.id}">
                <span class="status-ico-only is-xs" aria-hidden="true">${STATUS_ICONS.approved}</span><span>승인</span>
              </button>
              <button type="button" class="btn btn-sm" data-action="pp-edit-approve-req" data-id="${r.id}">수정 후 승인</button>
              <button type="button" class="btn btn-sm praise-danger-btn" data-action="pp-open-reject" data-kind="item_request" data-id="${r.id}">
                <span class="status-ico-only is-xs" aria-hidden="true">${STATUS_ICONS.rejected}</span><span>반려</span>
              </button>
            </div>
          </article>
        `);
      }
    }

    const settledChildIds = new Set((inbox.money_settlements || []).map((s) => s.child_id));
    const uncoveredRegularEntries = (inbox.pending_regular_entries || []).filter(
      (e) => !settledChildIds.has(e.child_id)
    );

    // Show standalone settlement/time cards when explicitly filtered (or deep-linked via focusCardId), keeping '전체' focused on check & item approvals since the unified Settlement Hub sits right above
    const hasSettleFocus = Boolean(state.focusCardId && (state.focusCardId.startsWith('settle-') || state.focusCardId.startsWith('reg-')));
    if (f === 'money_settlement' || hasSettleFocus) {
      for (const s of inbox.money_settlements || []) {
        const isNeg = s.net_amount < 0;
        const pendingReg = Number(s.pending_regular_amount || 0);
        const totalPayout = pendingReg + Number(s.net_amount || 0);
        const isRegularOnly = Number(s.item_count || 0) === 0 && pendingReg > 0;
        const childTimeNet = Number(s.unapplied_net_minutes || 0) + Number(s.requested_time_net_minutes || 0);
        const hasChildTime =
          Number(s.unapplied_time_count || 0) > 0 || Number(s.requested_time_count || 0) > 0;
        const fid = `settle-${s.id}`;
        const srcBadge = s.source_device === 'scheduler' ? '자동 정산 요청' : '정산 요청 도착';
        cards.push(`
          <article class="card praise-inbox-card ${state.focusCardId === fid ? 'focus-ring' : ''}" data-focus-id="${fid}">
            <div class="praise-req-top">
              <span class="praise-pill is-ok">${ICONS.wallet}<span>${srcBadge}</span></span>
              <span class="helper-text">${escapeHtml(s.child_name)} · ${escapeHtml(formatKstDateTime(s.requested_at))}</span>
            </div>
            <h4 class="praise-card-h">${isRegularOnly ? `${escapeHtml(s.period_week_start)} 주차 정기 용돈 정산` : `${escapeHtml(s.period_week_start)} 주차 정산 (${s.item_count}건)`}</h4>
            ${
              isRegularOnly
                ? `<p class="helper-text tabular">정기 용돈(미지급) <strong>${pendingReg.toLocaleString('ko-KR')}원</strong> · 칭찬·벌금 0건 = 총 송금액 <strong class="praise-pos">${pendingReg.toLocaleString('ko-KR')}원</strong></p>`
                : `<p class="helper-text tabular">보너스 +${Number(s.total_bonus_amount).toLocaleString('ko-KR')}원 − 벌금 ${Number(s.total_penalty_amount).toLocaleString('ko-KR')}원 = <strong class="${isNeg ? 'praise-neg' : 'praise-pos'}">${escapeHtml(formatWonSigned(s.net_amount))}</strong></p>`
            }
            ${
              !isRegularOnly && pendingReg > 0
                ? `<div class="praise-warn-box tabular">정기 용돈(미지급) <strong>${pendingReg.toLocaleString('ko-KR')}원</strong> + 칭찬 정산 <strong>${escapeHtml(formatWonSigned(s.net_amount))}</strong> = 총 송금액 <strong>${totalPayout.toLocaleString('ko-KR')}원</strong></div>`
                : isNeg
                  ? `<div class="praise-warn-box">벌금 초과분 ${Math.abs(s.net_amount).toLocaleString('ko-KR')}원은 정기 용돈에서 차감 반영됩니다.</div>`
                  : ''
            }
            ${
              hasChildTime
                ? `<div class="praise-time-banner tabular">${ICONS.clock}<span>미반영 칭찬·벌칙 시간 <strong>${escapeHtml(formatMinSigned(childTimeNet))}</strong> — 정산 시 게임·미디어 시간에 함께 반영 가능</span></div>`
                : ''
            }
            <div class="praise-inbox-actions">
              <button type="button" class="btn btn-sm praise-ok-btn" data-action="pp-open-settle-modal" data-mode="settlement" data-id="${s.id}" title="토스 송금 및 정산 완료">
                <span class="status-ico-only is-xs" aria-hidden="true">${STATUS_ICONS.approved}</span>
                <span>${totalPayout > 0 ? '토스 송금 · 정산하기' : '정산 완료하기'}</span>
              </button>
              <button type="button" class="btn btn-sm praise-danger-btn" data-action="pp-open-reject" data-kind="settlement" data-id="${s.id}">
                <span class="status-ico-only is-xs" aria-hidden="true">${STATUS_ICONS.rejected}</span><span>반려</span>
              </button>
            </div>
          </article>
        `);
      }

      for (const e of uncoveredRegularEntries) {
        const fid = `reg-${e.id}`;
        cards.push(`
          <article class="card praise-inbox-card ${state.focusCardId === fid ? 'focus-ring' : ''}" data-focus-id="${fid}">
            <div class="praise-req-top">
              <span class="praise-pill is-warn">${ICONS.wallet}<span>정기 용돈 지급 대기</span></span>
              <span class="helper-text">${escapeHtml(e.child_name)} · ${escapeHtml(formatShortDateNoWeekday(e.entry_date))}</span>
            </div>
            <h4 class="praise-card-h">${escapeHtml(e.title)}</h4>
            <p class="helper-text tabular">송금 예정 금액: <strong class="praise-pos">${Number(e.amount).toLocaleString('ko-KR')}원</strong></p>
            <div class="praise-inbox-actions">
              <button type="button" class="btn btn-sm praise-ok-btn" data-action="pp-open-settle-modal" data-mode="regular_entry" data-id="${e.id}" title="토스 송금 · 정산 완료"><span class="status-ico-only is-xs" aria-hidden="true">${STATUS_ICONS.approved}</span><span>토스 송금 · 지급 완료</span></button>
            </div>
          </article>
        `);
      }
    }

    const hasTimeFocus = Boolean(state.focusCardId && state.focusCardId.startsWith('time-'));
    if (f === 'time_request' || hasTimeFocus) {
      for (const t of inbox.time_requests || []) {
        const fid = `time-${t.id}`;
        cards.push(`
          <article class="card praise-inbox-card ${state.focusCardId === fid ? 'focus-ring' : ''}" data-focus-id="${fid}">
            <div class="praise-req-top">
              <span class="praise-pill is-accent">${ICONS.clock}<span>${t.source_device === 'scheduler' ? '자동 시간 적용 요청' : '시간 적용 요청'}</span></span>
              <span class="helper-text">${escapeHtml(t.child_name)} · ${escapeHtml(formatKstDateTime(t.requested_at))}</span>
            </div>
            <h4 class="praise-card-h">미디어 시간 ${t.net_minutes >= 0 ? '+' : ''}${t.net_minutes}분 (${t.item_count}건)</h4>
            <p class="helper-text tabular">적용 주차: <strong>${escapeHtml(t.target_week_start)}</strong> (+${t.total_bonus_minutes}분 / −${t.total_penalty_minutes}분)</p>
            <div class="praise-inbox-actions">
              <button type="button" class="btn btn-sm praise-ok-btn" data-action="pp-review-time" data-id="${t.id}" data-decision="approve" title="승인 · 시간 반영"><span class="status-ico-only is-xs" aria-hidden="true">${STATUS_ICONS.approved}</span><span>시간 반영</span></button>
              <button type="button" class="btn btn-sm praise-danger-btn" data-action="pp-open-reject" data-kind="time_request" data-id="${t.id}">
                <span class="status-ico-only is-xs" aria-hidden="true">${STATUS_ICONS.rejected}</span><span>반려</span>
              </button>
            </div>
          </article>
        `);
      }
    }

    const checkConfirms = inbox.check_confirms || [];
    let batchApproveBarHtml = '';
    if ((f === 'all' || f === 'check_confirm') && checkConfirms.length > 0) {
      const byChild = new Map();
      for (const ck of checkConfirms) {
        const cur = byChild.get(ck.child_id) || { id: ck.child_id, name: ck.child_name, count: 0 };
        cur.count += 1;
        byChild.set(ck.child_id, cur);
      }
      const childBatchBtns =
        byChild.size > 1
          ? Array.from(byChild.values())
              .map(
                (g) => `
                  <button type="button" class="btn btn-xs praise-ok-btn" data-action="pp-batch-approve-checks" data-child-id="${g.id}" ${state.busy ? 'disabled' : ''}>
                    ${escapeHtml(g.name)} ${g.count}건 승인
                  </button>
                `
              )
              .join('')
          : '';
      batchApproveBarHtml = `
        <div class="card praise-batch-approve-bar">
          <div class="praise-batch-approve-meta">
            <strong>달성 · 벌금 확인 대기 <span class="tabular">${checkConfirms.length}건</span></strong>
            <span class="helper-text" style="margin:0;">승인하면 아이의 미정산 금액·시간에 즉시 반영됩니다</span>
          </div>
          <div class="praise-batch-approve-btns">
            ${childBatchBtns}
            <button type="button" class="btn btn-sm praise-ok-btn" data-action="pp-batch-approve-checks" data-child-id="all" ${state.busy ? 'disabled' : ''}>
              <span class="status-ico-only is-xs" aria-hidden="true">${STATUS_ICONS.approved}</span>
              <span>전체 ${checkConfirms.length}건 한 번에 승인</span>
            </button>
          </div>
        </div>
      `;

      for (const ck of checkConfirms) {
        const fid = `check-${ck.id}`;
        cards.push(`
          <article class="card praise-inbox-card ${state.focusCardId === fid ? 'focus-ring' : ''}" data-focus-id="${fid}">
            <div class="praise-req-top">
              <span class="praise-pill is-warn">${renderStatusIcon(ck.result === 'achieved' ? 'achieved' : 'missed', { size: 'xs' })}<span>${ck.result === 'achieved' ? '달성 확인' : '벌금 확인'}</span></span>
              <span class="helper-text">${escapeHtml(ck.child_name)} · ${escapeHtml(formatShortDateNoWeekday(ck.check_date))}</span>
            </div>
            <h4 class="praise-card-h">${escapeHtml(ck.snapshot_title)}</h4>
            ${ck.item_description ? `<p class="helper-text" style="margin-top:-2px;">${escapeHtml(ck.item_description)}</p>` : ''}
            <div class="praise-pill-row">${renderRewardPills(ck.result === 'achieved' ? ck.snapshot_bonus_amount : 0, ck.result === 'achieved' ? ck.snapshot_bonus_minutes : 0, ck.result === 'missed' ? ck.snapshot_penalty_amount : 0, ck.result === 'missed' ? ck.snapshot_penalty_minutes : 0)}</div>
            <div class="praise-inbox-actions">
              <button type="button" class="btn btn-sm praise-ok-btn" data-action="pp-review-check" data-id="${ck.id}" data-decision="approve">
                <span class="status-ico-only is-xs" aria-hidden="true">${STATUS_ICONS.approved}</span><span>승인</span>
              </button>
              <button type="button" class="btn btn-sm praise-danger-btn" data-action="pp-open-reject" data-kind="check" data-id="${ck.id}">
                <span class="status-ico-only is-xs" aria-hidden="true">${STATUS_ICONS.rejected}</span><span>반려</span>
              </button>
            </div>
          </article>
        `);
      }
    }

    const settleTotalCount = (inbox.money_settlements || []).length + uncoveredRegularEntries.length;
    const reviewItemCount = (sum.check_confirms || 0) + (sum.item_requests || 0);
    const filterChips = [
      ['all', `확인·승인 (${reviewItemCount})`],
      ['check_confirm', `달성/벌금 확인 (${sum.check_confirms || 0})`],
      ['item_request', `항목 요청 (${sum.item_requests || 0})`],
      ['money_settlement', `정산 요청서 (${settleTotalCount})`],
      ['time_request', `시간 요청서 (${sum.time_requests || 0})`],
    ];

    const autoCfg = getConfiguredCycleSettings();
    const startDayKo = WEEKDAY_KO[autoCfg.praise_week_start_day] || '월';
    const endDayKo = WEEKDAY_KO[autoCfg.praise_cycle_end_day] || '일';
    const openDayKo = WEEKDAY_KO[autoCfg.praise_settle_open_day] || '금';
    const openTimeStr = autoCfg.praise_settle_open_time_hhmm || '17:00';
    const autoTimeStr = autoCfg.praise_auto_settle_time_hhmm || '17:00';
    const autoScheduleLabel = autoCfg.praise_auto_settle_enabled
      ? `${startDayKo}~${endDayKo} · 오픈 ${openDayKo} ${openTimeStr} · 자동 ${endDayKo} ${autoTimeStr}`
      : `${startDayKo}~${endDayKo} · 오픈 ${openDayKo} ${openTimeStr} · 자동 꺼짐`;

    const openSettleByChild = new Map();
    for (const s of inbox.money_settlements || []) {
      if (!openSettleByChild.has(s.child_id)) openSettleByChild.set(s.child_id, s);
    }
    const openTimeByChild = new Map();
    for (const t of inbox.time_requests || []) {
      if (!openTimeByChild.has(t.child_id)) openTimeByChild.set(t.child_id, t);
    }

    const candidates = inbox.manual_settle_candidates || [];
    const manualSettleHtml = `
      <div class="card praise-manual-settle-card">
        <div class="praise-req-top" style="margin-bottom:${candidates.length > 0 ? '10px' : '0'}; flex-wrap:wrap; gap:6px;">
          <div style="display:flex; flex-direction:column; gap:2px;">
            <strong style="font-size:14px;">통합 정산 허브 (토스 용돈 · 미디어 시간)</strong>
            <span class="helper-text" style="margin:0;">자녀 요청이나 수시 미정산 항목을 선택해 토스 송금과 시간 가감을 한 번에 처리</span>
          </div>
          <button type="button" class="btn btn-xs btn-ghost praise-auto-pill-btn" data-action="pp-open-auto-settle" title="주간 정산 주기 및 오픈·자동요청 시각 설정">
            ${ICONS.clock}<span>${escapeHtml(autoScheduleLabel)}</span>
          </button>
        </div>
        ${
          candidates.length > 0
            ? `<div class="praise-stack" style="gap:8px;">
                ${candidates
                  .map((c) => {
                    const openS = openSettleByChild.get(c.child_id) || null;
                    const openT = openTimeByChild.get(c.child_id) || null;
                    const hasReqArrived = Boolean(
                      c.requested_settlement_count > 0 || c.requested_time_count > 0 || openS || openT
                    );
                    const parts = [];
                    if (c.pending_check_count > 0) parts.push(`미확인 ${c.pending_check_count}건`);
                    const praiseAmtTotal =
                      Number(c.unsettled_net_amount || 0) +
                      Number(c.requested_settlement_net || 0) +
                      Number(c.pending_check_money_net || 0);
                    if (c.unsettled_check_count > 0 || Number(c.pending_check_money_net || 0) !== 0) {
                      parts.push(`칭찬 ${formatWonSigned(Number(c.unsettled_net_amount || 0) + Number(c.pending_check_money_net || 0))}`);
                    }
                    if (c.requested_settlement_count > 0 && Number(c.requested_settlement_net || 0) !== 0) {
                      parts.push(`요청됨 ${formatWonSigned(c.requested_settlement_net)}`);
                    }
                    if (c.pending_regular_amount > 0) parts.push(`정기용돈 ${c.pending_regular_amount.toLocaleString('ko-KR')}원`);
                    const totalAmt = praiseAmtTotal + Number(c.pending_regular_amount || 0);
                    const hasMoney =
                      c.unsettled_check_count > 0 ||
                      Number(c.pending_check_money_net || 0) !== 0 ||
                      Number(c.requested_settlement_net || 0) !== 0 ||
                      c.pending_regular_amount > 0;
                    const totalTimeMin =
                      Number(c.unapplied_net_minutes || 0) +
                      Number(c.requested_time_net_minutes || 0) +
                      Number(c.pending_check_time_net || 0);
                    const hasTime =
                      Number(c.unapplied_time_count || 0) > 0 ||
                      Number(c.requested_time_count || 0) > 0 ||
                      Number(c.pending_check_time_count || 0) > 0;
                    const totalLabel =
                      totalAmt >= 0
                        ? `총 ${totalAmt.toLocaleString('ko-KR')}원`
                        : `총 ${formatWonSigned(totalAmt)}`;
                    return `
                      <div class="praise-manual-settle-row ${hasReqArrived ? 'has-request' : ''}">
                        <div class="praise-manual-settle-meta">
                          <strong style="font-size:13.5px;">${escapeHtml(c.child_name)}</strong>
                          ${hasReqArrived ? `<span class="praise-pill is-req-arrived">요청 도착</span>` : ''}
                          ${parts.length > 0 ? `<span class="helper-text tabular" style="margin:0;">${escapeHtml(parts.join(' · '))}</span>` : ''}
                          ${hasMoney ? `<span class="praise-pill ${totalAmt < 0 ? 'is-danger' : 'is-ok'} tabular">${escapeHtml(totalLabel)}</span>` : ''}
                          ${hasTime ? `<span class="praise-pill ${totalTimeMin < 0 ? 'is-danger' : 'is-accent'} tabular">시간 ${escapeHtml(formatMinSigned(totalTimeMin))}</span>` : ''}
                        </div>
                        <div class="praise-settle-group" role="group" aria-label="${escapeHtml(c.child_name)} 정산">
                          ${
                            openS
                              ? `<button type="button" class="btn btn-xs praise-danger-btn" data-action="pp-open-reject" data-kind="settlement" data-id="${openS.id}" title="정산 요청 반려">반려</button>`
                              : openT
                                ? `<button type="button" class="btn btn-xs praise-danger-btn" data-action="pp-open-reject" data-kind="time_request" data-id="${openT.id}" title="시간 요청 반려">반려</button>`
                                : ''
                          }
                          <button type="button" class="btn btn-sm praise-settle-seg is-complete" data-action="pp-open-settle-modal" data-mode="manual" data-child-id="${c.child_id}" title="토스 송금 및 용돈·시간 통합 정산 팝업을 엽니다" ${state.busy ? 'disabled' : ''}>
                            <span class="status-ico-only is-xs" aria-hidden="true">${STATUS_ICONS.approved}</span>
                            <span>${totalAmt > 0 ? '토스 송금 · 정산하기' : '정산하기'}</span>
                          </button>
                        </div>
                      </div>
                    `;
                  })
                  .join('')}
              </div>`
            : `<p class="helper-text" style="margin:6px 0 0;">현재 미정산 금액·시간이 없습니다. 승인된 미정산 항목이 남으면 매주 ${endDayKo}요일 ${escapeHtml(autoTimeStr)}에 자동으로 정산 요청됩니다.</p>`
        }
      </div>
    `;

    const recentSettlements = inbox.recent_settled_settlements || [];
    const recentRegulars = inbox.recent_settled_regular_entries || [];
    const recentTimes = inbox.recent_settled_time_requests || [];
    const recentCount = recentSettlements.length + recentRegulars.length + recentTimes.length;
    const recentSettledHtml =
      recentCount > 0
        ? `
          <details class="card praise-recent-card" data-pp-recent-details="1" ${state.recentSettledOpen ? 'open' : ''}>
            <summary class="praise-recent-summary" data-action="pp-toggle-recent">
              <span>최근 정산 완료 (${recentCount}건)</span>
              <span class="helper-text" style="margin:0;">실수 시 펼쳐서 취소</span>
            </summary>
            <div class="praise-recent-body">
              ${recentSettlements
                .map((s) => {
                  const regAmt = Number(s.linked_regular_amount || 0);
                  const netAmt = Number(s.net_amount || 0);
                  const timeMin = Number(s.linked_time_minutes || 0);
                  const hasLinkedTime = Number(s.linked_time_count || 0) > 0;
                  const amtParts = [];
                  if (regAmt > 0) amtParts.push(`정기 ${regAmt.toLocaleString('ko-KR')}원`);
                  if (Number(s.item_count || 0) > 0 || netAmt !== 0) {
                    amtParts.push(`칭찬 ${formatWonSigned(netAmt)}`);
                  }
                  if (hasLinkedTime) amtParts.push(`시간 ${formatMinSigned(timeMin)}`);
                  return `
                    <div class="praise-recent-row">
                      <div style="min-width:0;">
                        <strong style="font-size:12.5px;">${escapeHtml(s.child_name)}</strong>
                        <span class="helper-text tabular" style="margin-left:6px;">${escapeHtml(s.period_week_start)}주 · ${escapeHtml(amtParts.join(' + ') || '0원')}</span>
                        <span class="helper-text" style="margin-left:6px;">${escapeHtml(formatKstDateTime(s.reviewed_at || s.requested_at))}</span>
                      </div>
                      <button type="button" class="praise-inline-del" data-action="pp-undo-settle" data-id="${s.id}" ${state.busy ? 'disabled' : ''}>정산 취소</button>
                    </div>
                  `;
                })
                .join('')}
              ${recentRegulars
                .map(
                  (e) => `
                    <div class="praise-recent-row">
                      <div style="min-width:0;">
                        <strong style="font-size:12.5px;">${escapeHtml(e.child_name)}</strong>
                        <span class="helper-text tabular" style="margin-left:6px;">${escapeHtml(e.title)} · ${Number(e.amount).toLocaleString('ko-KR')}원</span>
                        <span class="helper-text" style="margin-left:6px;">${escapeHtml(formatKstDateTime(e.settled_at || e.updated_at))}</span>
                      </div>
                      <button type="button" class="praise-inline-del" data-action="pp-unsettle-entry" data-id="${e.id}" ${state.busy ? 'disabled' : ''}>지급 취소</button>
                    </div>
                  `
                )
                .join('')}
              ${recentTimes
                .map(
                  (t) => `
                    <div class="praise-recent-row">
                      <div style="min-width:0;">
                        <strong style="font-size:12.5px;">${escapeHtml(t.child_name)}</strong>
                        <span class="helper-text tabular" style="margin-left:6px;">${escapeHtml(t.target_week_start)}주 · 시간 ${escapeHtml(formatMinSigned(t.net_minutes))}</span>
                        <span class="helper-text" style="margin-left:6px;">${escapeHtml(formatKstDateTime(t.reviewed_at || t.requested_at))}</span>
                      </div>
                      <button type="button" class="praise-inline-del" data-action="pp-undo-time" data-id="${t.id}" ${state.busy ? 'disabled' : ''}>반영 취소</button>
                    </div>
                  `
                )
                .join('')}
            </div>
          </details>
        `
        : '';

    return `
      <div class="praise-stack">
        ${topTabsHtml}
        ${manualSettleHtml}
        <div class="praise-chip-scroll">
          ${filterChips
            .map(
              ([id, lbl]) =>
                `<button type="button" class="chip ${f === id ? 'active' : ''}" data-action="pp-inbox-filter" data-val="${id}">${escapeHtml(lbl)}</button>`
            )
            .join('')}
        </div>
        ${batchApproveBarHtml}
        ${
          cards.length === 0
            ? `<div class="card" style="text-align:center; padding:22px;"><p class="helper-text">${f === 'all' ? '현재 확인 대기 중인 달성 체크나 항목 요청이 없습니다.' : '선택한 분류에 해당하는 대기 요청이 없습니다.'}</p></div>`
            : `<div class="praise-inbox-grid">${cards.join('')}</div>`
        }
        ${recentSettledHtml}
      </div>
    `;
  }

  function renderItems() {
    const children = getChildren();
    const archivedCount = (state.items || []).filter((it) => !it.is_active).length;
    const filtered = (state.items || []).filter((it) => {
      if (!state.showInactiveItems && !it.is_active) return false;
      if (state.itemChildFilter === 'all') return true;
      if (state.itemChildFilter === 'common') return it.child_id == null;
      return it.child_id == null || String(it.child_id) === String(state.itemChildFilter);
    });

    return `
      <div class="praise-stack">
        <div class="card praise-toolbar">
          <div class="praise-chip-scroll">
            <button type="button" class="chip ${state.itemChildFilter === 'all' ? 'active' : ''}" data-action="pp-item-filter" data-val="all">전체</button>
            <button type="button" class="chip ${state.itemChildFilter === 'common' ? 'active' : ''}" data-action="pp-item-filter" data-val="common">공통</button>
            ${children
              .map(
                (c) => `<button type="button" class="chip ${String(state.itemChildFilter) === String(c.id) ? 'active' : ''}" data-action="pp-item-filter" data-val="${c.id}">${escapeHtml(c.name)}</button>`
              )
              .join('')}
            ${
              archivedCount > 0 || state.showInactiveItems
                ? `<button type="button" class="chip ${state.showInactiveItems ? 'active' : ''}" data-action="pp-toggle-inactive">보관됨 보기 (${archivedCount})</button>`
                : ''
            }
          </div>
          <div class="praise-toolbar-btns">
            <button type="button" class="btn btn-sm" data-action="pp-export-xlsx">${ICONS.download}<span>현재 항목 엑셀(.xlsx) 받기</span></button>
            <button type="button" class="btn btn-sm praise-accent-outline" data-action="pp-trigger-import">${ICONS.upload}<span>수정한 엑셀 업로드</span></button>
            <button type="button" class="btn btn-sm btn-primary" data-action="pp-open-add-item">${ICONS.plus}<span>항목 추가</span></button>
          </div>
        </div>

        <div class="card records-card">
          <div class="records-table-desktop praise-table-scroll">
            <table class="data-table praise-items-table">
              <thead>
                <tr>
                  <th class="nowrap">ID</th>
                  <th class="nowrap praise-col-target">대상</th>
                  <th>항목명</th>
                  <th>칭찬 · 벌금 (혼합 가능)</th>
                  <th class="nowrap">주기</th>
                  <th class="nowrap">적용 기간</th>
                  <th class="nowrap">확인 방식</th>
                  <th class="nowrap" style="text-align:right;">관리</th>
                </tr>
              </thead>
              <tbody>
                ${
                  filtered.length === 0
                    ? `<tr><td colspan="8" style="text-align:center; padding:24px;" class="helper-text">등록된 항목이 없습니다. [+ 항목 추가]로 시작해 보세요.</td></tr>`
                    : filtered
                        .map(
                          (it) => {
                            const ovNotes = (it.child_reminders || [])
                              .filter((ov) => ov.remind_enabled != null || ov.remind_time_hhmm != null)
                              .map((ov) => `${ov.child_name} ${ov.remind_enabled === false ? '꺼짐' : ov.remind_time_hhmm || it.remind_time_hhmm}`);
                            const remindTip = it.remind_enabled
                              ? `알림 켜짐 · ${it.remind_time_hhmm || ''} · ${formatRemindDaysShort(it.remind_days)} · ${REMIND_TARGET_LABELS[it.remind_target] || '자녀만'}${ovNotes.length ? ` (개별: ${ovNotes.join(', ')})` : ''}`
                              : '';
                            const remindIconHtml = it.remind_enabled
                              ? `<span class="praise-item-remind-dot ${it.remind_target === 'parent' ? 'is-parent' : ''}" title="${escapeHtml(remindTip)}" aria-label="알림 켜짐">${ICONS.bell}</span>`
                              : '';
                            return `
                            <tr class="${it.is_active ? '' : 'praise-row-archived'}">
                              <td class="tabular muted nowrap">#${it.id}</td>
                              <td class="nowrap praise-col-target"><span class="praise-target-pill">${escapeHtml(it.child_name || '공통')}</span></td>
                              <td class="praise-col-title">
                                <div class="praise-item-title-inline">
                                  <strong>${escapeHtml(it.title)}</strong>${remindIconHtml}${it.is_active ? '' : ' <span class="praise-pill is-muted">보관됨</span>'}
                                </div>
                                ${it.description ? `<div class="helper-text">${escapeHtml(it.description)}</div>` : ''}
                              </td>
                              <td><div class="praise-pill-row" style="margin:0;">${renderRewardPills(it.bonus_amount, it.bonus_minutes, it.penalty_amount, it.penalty_minutes)}</div></td>
                              <td class="nowrap">${escapeHtml(formatCycleLabel(it.cycle, it.target_count))}</td>
                              <td class="tabular muted nowrap">${escapeHtml(it.start_date)} ~ ${escapeHtml(it.end_date || '상시')}</td>
                              <td class="nowrap muted">부모 승인 필요</td>
                              <td class="nowrap" style="text-align:right;">
                                <button type="button" class="btn btn-sm" data-action="pp-edit-item" data-id="${it.id}">수정</button>
                                ${
                                  it.is_active
                                    ? `<button type="button" class="btn btn-sm praise-danger-btn" data-action="pp-archive-item" data-id="${it.id}">보관</button>`
                                    : `<button type="button" class="btn btn-sm praise-ok-btn" data-action="pp-restore-item" data-id="${it.id}">복원</button>`
                                }
                              </td>
                            </tr>
                          `;
                          }
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>

          <div class="records-table-mobile">
            ${
              filtered.length === 0
                ? `<p class="helper-text" style="text-align:center; padding:18px;">등록된 항목이 없습니다.</p>`
                : filtered
                    .map(
                      (it) => {
                        const ovNotes = (it.child_reminders || [])
                          .filter((ov) => ov.remind_enabled != null || ov.remind_time_hhmm != null)
                          .map((ov) => `${ov.child_name} ${ov.remind_enabled === false ? '꺼짐' : ov.remind_time_hhmm || it.remind_time_hhmm}`);
                        const remindTip = it.remind_enabled
                          ? `알림 켜짐 · ${it.remind_time_hhmm || ''} · ${formatRemindDaysShort(it.remind_days)} · ${REMIND_TARGET_LABELS[it.remind_target] || '자녀만'}${ovNotes.length ? ` (개별: ${ovNotes.join(', ')})` : ''}`
                          : '';
                        const remindIconHtml = it.remind_enabled
                          ? `<span class="praise-item-remind-dot ${it.remind_target === 'parent' ? 'is-parent' : ''}" title="${escapeHtml(remindTip)}" aria-label="알림 켜짐">${ICONS.bell}</span>`
                          : '';
                        return `
                        <div class="praise-mobile-card ${it.is_active ? '' : 'praise-row-archived'}">
                          <div class="praise-req-top">
                            <div style="display:flex; align-items:center; gap:6px; min-width:0;">
                              <span class="praise-target-pill">${escapeHtml(it.child_name || '공통')}</span>
                              <strong class="praise-ellipsis">${escapeHtml(it.title)}</strong>
                              ${remindIconHtml}
                            </div>
                            <span class="helper-text nowrap">${escapeHtml(formatCycleLabel(it.cycle, it.target_count))}</span>
                          </div>
                          ${it.description ? `<div class="helper-text" style="margin-top:3px;">${escapeHtml(it.description)}</div>` : ''}
                          <div class="praise-pill-row">${renderRewardPills(it.bonus_amount, it.bonus_minutes, it.penalty_amount, it.penalty_minutes)}</div>
                          <div class="praise-req-top" style="margin-top:6px;">
                            <span class="helper-text tabular">${escapeHtml(it.start_date)} ~ ${escapeHtml(it.end_date || '상시')}</span>
                            <div style="display:flex; gap:6px;">
                              <button type="button" class="btn btn-sm" data-action="pp-edit-item" data-id="${it.id}">수정</button>
                              ${
                                it.is_active
                                  ? `<button type="button" class="btn btn-sm praise-danger-btn" data-action="pp-archive-item" data-id="${it.id}">보관</button>`
                                  : `<button type="button" class="btn btn-sm praise-ok-btn" data-action="pp-restore-item" data-id="${it.id}">복원</button>`
                              }
                            </div>
                          </div>
                        </div>
                      `;
                      }
                    )
                    .join('')
            }
          </div>
        </div>
        <p class="helper-text">※ ID가 비어 있는 이전 엑셀 파일을 다시 올려도 같은 대상·항목명은 자동 매칭되어 중복 등록되지 않으며, 엑셀에서 행을 삭제해 올리면 미리보기에서 보관(비활성화) 여부를 선택할 수 있습니다.</p>
      </div>
    `;
  }

  function renderHistoryChildSummary(rows, periodLabel, { headerRightHtml = '', footerHtml = '' } = {}) {
    const allChildren = getChildren();
    if (allChildren.length === 0) return '';

    const cardsHtml = allChildren
      .map((child) => {
        const cRows = (rows || []).filter((r) => Number(r.child_id) === Number(child.id));
        let bonusAmount = 0;
        let bonusMinutes = 0;
        let penaltyAmount = 0;
        let penaltyMinutes = 0;
        let pendingCount = 0;
        let rejectedCount = 0;
        let validCount = 0;

        for (const r of cRows) {
          if (r.confirm_status === 'rejected') {
            rejectedCount++;
            continue;
          }
          if (r.confirm_status === 'pending') pendingCount++;
          if (r.result === 'achieved') {
            validCount++;
            bonusAmount += Number(r.snapshot_bonus_amount || 0);
            bonusMinutes += Number(r.snapshot_bonus_minutes || 0);
          } else if (r.result === 'missed') {
            validCount++;
            penaltyAmount += Number(r.snapshot_penalty_amount || 0);
            penaltyMinutes += Number(r.snapshot_penalty_minutes || 0);
          }
        }

        const netAmount = bonusAmount - penaltyAmount;
        const netMinutes = bonusMinutes - penaltyMinutes;
        const metaBadges = [];
        if (pendingCount > 0) {
          metaBadges.push(
            `<span class="praise-ico-count is-warn" title="대기 ${pendingCount}건" aria-label="대기 ${pendingCount}건">${STATUS_ICONS.pending}<span class="tabular">${pendingCount}</span></span>`
          );
        }
        if (rejectedCount > 0) {
          metaBadges.push(
            `<span class="praise-ico-count" title="반려 ${rejectedCount}건 제외" aria-label="반려 ${rejectedCount}건 제외">${STATUS_ICONS.rejected}<span class="tabular">${rejectedCount}</span></span>`
          );
        }

        const dotColor = child.avatar_color || 'var(--accent)';
        const amtHtml = `<span class="${netAmount < 0 ? 'praise-neg' : netAmount > 0 ? 'praise-pos' : ''}">${escapeHtml(formatWonSigned(netAmount))}</span>`;
        const minHtml =
          netMinutes !== 0
            ? `<span class="muted"> · </span><span class="${netMinutes < 0 ? 'praise-neg' : 'praise-accent'}">${escapeHtml(formatMinutesSigned(netMinutes))}</span>`
            : '';

        return `
          <div class="praise-child-sum-total-card">
            <div class="praise-child-sum-total-top">
              <span class="praise-child-sum-name">
                <span class="praise-tab-dot" style="background:${escapeHtml(dotColor)};"></span>
                <strong>${escapeHtml(child.name)}</strong>
              </span>
              ${metaBadges.length ? `<span class="praise-pill-row" style="margin:0;">${metaBadges.join('')}</span>` : `<span class="helper-text tabular" style="margin:0;">${validCount}건</span>`}
            </div>
            <div class="praise-child-sum-total-val tabular">
              ${amtHtml}${minHtml}
            </div>
          </div>
        `;
      })
      .join('');

    return `
      <section class="card records-card praise-child-sum-section">
        <div class="records-card-head praise-sum-head">
          <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; min-width:0;">
            <strong style="font-size:14px;">아이별 요약 집계</strong>
            <span class="helper-text tabular" style="margin:0;">${escapeHtml(periodLabel)}</span>
          </div>
          ${headerRightHtml}
        </div>
        <div class="praise-child-sum-totals">
          ${cardsHtml}
        </div>
        ${footerHtml}
      </section>
    `;
  }

  function buildCalModeTabsHtml() {
    return `
      <div class="praise-sum-mode-bar">
        <div class="seg-switch" role="group" aria-label="조회·이력 보기 방식">
          <button type="button" class="seg-switch-btn ${state.historyViewMode === 'calendar' ? 'active' : ''}" data-action="pp-hist-mode" data-val="calendar">${ICONS.calendar}<span>주간·월간 달력</span></button>
          <button type="button" class="seg-switch-btn ${state.historyViewMode === 'table' ? 'active' : ''}" data-action="pp-hist-mode" data-val="table">${ICONS.table}<span>기간 검색 표</span></button>
          <button type="button" class="seg-switch-btn ${state.historyViewMode === 'audit' ? 'active' : ''}" data-action="pp-hist-mode" data-val="audit">${ICONS.history}<span>변경 이력</span></button>
        </div>
      </div>
    `;
  }

  function buildCalChildSelectHtml() {
    const children = getChildren();
    return `
      <select class="input praise-compact-select" data-pp-hist="child" aria-label="자녀 필터">
        <option value="all" ${state.historyChildFilter === 'all' ? 'selected' : ''}>전체 자녀</option>
        ${children
          .map(
            (c) =>
              `<option value="${c.id}" ${String(state.historyChildFilter) === String(c.id) ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
          )
          .join('')}
      </select>
    `;
  }

  function buildCalSummarySectionHtml(rows, periodLabel) {
    return renderHistoryChildSummary(rows, periodLabel, {
      headerRightHtml: buildCalChildSelectHtml(),
      footerHtml: buildCalModeTabsHtml(),
    });
  }

  function renderHistory() {
    const children = getChildren();
    const modeTabsHtml = buildCalModeTabsHtml();

    if (state.historyViewMode === 'audit') {
      const selDate = calCtrl.getSelectedDate();
      const monthKey = selDate.slice(0, 7);
      const [mY, mM] = monthKey.split('-');
      const auditRows = state.auditSummaryRows?.length
        ? state.auditSummaryRows
        : (state.calendarAllSummaryRows || []).filter((r) => String(r.check_date || '').startsWith(monthKey));
      return `
        <div class="praise-stack">
          ${renderHistoryChildSummary(auditRows, `${mY}년 ${Number(mM)}월 전체`, { footerHtml: modeTabsHtml })}
          ${renderAudit()}
        </div>
      `;
    }

    if (state.historyViewMode === 'calendar') {
      const selDate = calCtrl.getSelectedDate();
      const allRows = state.calendarAllSummaryRows?.length ? state.calendarAllSummaryRows : state.calendarCheckRows || [];
      let summaryRows;
      let summaryLabel;
      if (calCtrl.isExpanded()) {
        const monthKey = selDate.slice(0, 7);
        const [mY, mM] = monthKey.split('-');
        summaryRows = allRows.filter((r) => String(r.check_date || '').startsWith(monthKey));
        summaryLabel = `${mY}년 ${Number(mM)}월 전체`;
      } else {
        const wk = calCtrl.getSelectedWeekRange(selDate);
        summaryRows = allRows.filter((r) => r.check_date >= wk.weekStart && r.check_date <= wk.weekEnd);
        summaryLabel = `${wk.label} 주간 합계`;
      }
      return `
        <div class="praise-stack">
          <div id="pp-cal-summary-wrap">
            ${buildCalSummarySectionHtml(summaryRows, summaryLabel)}
          </div>
          ${calCtrl.render()}
          <section class="card records-card">
            <div class="records-card-head">
              <strong style="font-size:14px;">선택한 날짜의 칭찬 · 벌금 기록</strong>
              <span class="helper-text" style="margin:0;">처리는 승인·체크 탭에서</span>
            </div>
            <div id="pp-wcal-day-list" class="rb-panel-enter">
              ${buildDayItemsHtml(selDate)}
            </div>
          </section>
        </div>
      `;
    }

    const tablePeriodLabel = `${formatShortDateNoWeekday(state.historyFrom)} ~ ${formatShortDateNoWeekday(state.historyTo)}`;
    const sortedRows = [...(state.historyRows || [])].sort((a, b) => {
      if (a.check_date !== b.check_date) return a.check_date < b.check_date ? 1 : -1;
      const cmpChild = String(a.child_name || '').localeCompare(String(b.child_name || ''), 'ko');
      if (cmpChild !== 0) return cmpChild;
      return Number(b.id || 0) - Number(a.id || 0);
    });

    const dateSpans = new Array(sortedRows.length).fill(0);
    const childSpans = new Array(sortedRows.length).fill(0);
    for (let i = 0; i < sortedRows.length; ) {
      const d = sortedRows[i].check_date;
      let j = i + 1;
      while (j < sortedRows.length && sortedRows[j].check_date === d) j++;
      dateSpans[i] = j - i;
      for (let k = i; k < j; ) {
        const cid = sortedRows[k].child_id;
        let m = k + 1;
        while (m < j && sortedRows[m].child_id === cid) m++;
        childSpans[k] = m - k;
        k = m;
      }
      i = j;
    }

    return `
      <div class="praise-stack">
        ${renderHistoryChildSummary(state.historyChildFilter === 'all' ? sortedRows : state.historyAllSummaryRows || [], tablePeriodLabel, { footerHtml: modeTabsHtml })}
        <div class="card praise-toolbar">
          <div class="praise-date-range">
            <input type="date" class="input" data-pp-hist="from" value="${escapeHtml(state.historyFrom)}" />
            <span class="helper-text">~</span>
            <input type="date" class="input" data-pp-hist="to" value="${escapeHtml(state.historyTo)}" />
            <select class="input praise-compact-select" data-pp-hist="child">
              <option value="all" ${state.historyChildFilter === 'all' ? 'selected' : ''}>전체 자녀</option>
              ${children.map((c) => `<option value="${c.id}" ${String(state.historyChildFilter) === String(c.id) ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
            </select>
            <select class="input praise-compact-select" data-pp-hist="settlement">
              <option value="all" ${state.historySettlementFilter === 'all' ? 'selected' : ''}>정산 전체</option>
              <option value="unsettled" ${state.historySettlementFilter === 'unsettled' ? 'selected' : ''}>미정산/미적용</option>
              <option value="requested" ${state.historySettlementFilter === 'requested' ? 'selected' : ''}>요청됨</option>
              <option value="settled" ${state.historySettlementFilter === 'settled' ? 'selected' : ''}>완료</option>
            </select>
            <input type="text" class="input" style="max-width:160px;" placeholder="항목명 검색" data-pp-hist="q" value="${escapeHtml(state.historyQuery)}" />
            <button type="button" class="btn btn-sm btn-primary" data-action="pp-search-history">검색</button>
          </div>
        </div>
        <div class="card records-card">
          <div class="praise-table-scroll">
            <table class="data-table praise-history-table">
              <thead>
                <tr>
                  <th class="nowrap">일자</th>
                  <th class="nowrap">자녀</th>
                  <th class="praise-col-item">항목<span class="praise-desktop-only"> (스냅샷)</span></th>
                  <th class="nowrap" style="text-align:center;">결과</th>
                  <th class="nowrap" style="text-align:right;">금액<span class="praise-desktop-only"> / </span><br class="praise-mobile-only" />시간</th>
                  <th class="nowrap" style="text-align:center;">확인<span class="praise-desktop-only">상태</span></th>
                </tr>
              </thead>
              <tbody>
                ${
                  sortedRows.length === 0
                    ? `<tr><td colspan="6" style="text-align:center; padding:22px;" class="helper-text">조건에 맞는 기록이 없습니다.</td></tr>`
                    : sortedRows
                        .map((r, idx) => {
                          const confirmBadgeStatus =
                            r.confirm_status === 'auto_approved' || !r.confirm_status ? 'approved' : r.confirm_status;
                          const isNewDateGroup = idx > 0 && dateSpans[idx] > 0;
                          const isAch = r.result === 'achieved';
                          const amt = isAch
                            ? Number(r.snapshot_bonus_amount || 0)
                            : -Number(r.snapshot_penalty_amount || 0);
                          const mins = isAch
                            ? Number(r.snapshot_bonus_minutes || 0)
                            : -Number(r.snapshot_penalty_minutes || 0);
                          const amtMinHtml =
                            amt === 0 && mins === 0
                              ? `<span class="muted">-</span>`
                              : `<div class="praise-amt-time">
                                   ${amt !== 0 ? `<span>${escapeHtml(formatWonSigned(amt))}</span>` : ''}
                                   ${amt !== 0 && mins !== 0 ? `<span class="praise-desktop-only muted">/</span>` : ''}
                                   ${mins !== 0 ? `<span>${escapeHtml(formatMinutesSigned(mins))}</span>` : ''}
                                 </div>`;
                          const resultIconHtml = renderStatusIcon(isAch ? 'achieved' : 'missed', { size: 'md' });
                          const confirmIconHtml = renderStatusIcon(confirmBadgeStatus, { size: 'md' });
                          return `
                            <tr class="${isNewDateGroup ? 'praise-date-group-start' : ''}">
                              ${
                                dateSpans[idx] > 0
                                  ? `<td rowspan="${dateSpans[idx]}" class="tabular nowrap praise-merge-cell praise-date-group-cell">${escapeHtml(formatShortDateNoWeekday(r.check_date))}</td>`
                                  : ''
                              }
                              ${
                                childSpans[idx] > 0
                                  ? `<td rowspan="${childSpans[idx]}" class="nowrap praise-merge-cell"><strong>${escapeHtml(r.child_name)}</strong></td>`
                                  : ''
                              }
                              <td class="praise-col-item">
                                ${escapeHtml(r.snapshot_title)}<span class="helper-text praise-desktop-only"> (${escapeHtml(r.period_type === 'weekly' ? '주간' : r.period_type === 'monthly' ? '월간' : CYCLE_LABELS[r.period_type] || r.period_type)})</span>
                                ${r.item_description ? `<div class="helper-text praise-desktop-only" style="margin-top:2px;">${escapeHtml(r.item_description)}</div>` : ''}
                              </td>
                              <td class="nowrap" style="text-align:center;">${resultIconHtml}</td>
                              <td class="tabular nowrap" style="text-align:right;">${amtMinHtml}</td>
                              <td class="nowrap" style="text-align:center;">${confirmIconHtml}</td>
                            </tr>
                          `;
                        })
                        .join('')
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;
  }

  // Exact ledger column order requested by user:
  // 일자(요일 제외) | 자녀 | 정산 | 금액 | 내용 | 구분/출처
  function renderAllowance() {
    const a = state.allowance;
    if (!a) return `<div class="card" style="padding:20px; text-align:center;"><p class="helper-text">용돈·지출 정보를 불러오는 중...</p></div>`;
    const balances = a.balances || [];
    const rules = a.rules || [];
    const entries = a.entries || [];
    const totals = a.totals || {};

    return `
      <div class="praise-stack">
        <div class="records-kpi-grid praise-kpi-4">
          ${balances
            .map(
              (b) => `
                <div class="records-kpi-card">
                  <div class="records-kpi-label">${escapeHtml(b.child_name)} 잔액</div>
                  <div class="records-kpi-val tabular praise-pos">${escapeHtml(formatWonPlain(b.balance))}</div>
                </div>
              `
            )
            .join('')}
          <div class="records-kpi-card"><div class="records-kpi-label">이달 비정기·칭찬</div><div class="records-kpi-val tabular">${escapeHtml(formatWonSigned((totals.irregular || 0) + (totals.praise_bonus || 0)))}</div></div>
          <div class="records-kpi-card"><div class="records-kpi-label">이달 지출 누계</div><div class="records-kpi-val tabular praise-neg">${escapeHtml(formatWonSigned(totals.expense || 0))}</div></div>
        </div>

        <div class="card">
          <div class="praise-req-top" style="margin-bottom:10px;">
            <h3 class="card-title">정기 용돈 자동 규칙</h3>
            <button type="button" class="btn btn-sm btn-primary" data-action="pp-open-rule">${ICONS.plus}<span>규칙 추가</span></button>
          </div>
          ${
            rules.length === 0
              ? `<p class="helper-text">설정된 정기 용돈 규칙이 없습니다. 규칙을 추가하면 지정 요일·시각에 미지급 정기 용돈 원장이 자동 생성되어 주간 정산 시 칭찬 용돈과 함께 송금·정산할 수 있습니다.</p>`
              : `<div class="praise-rule-grid">
                  ${rules
                    .map(
                      (r) => `
                        <div class="praise-rule-card">
                          <div class="praise-req-top">
                            <strong>${escapeHtml(r.child_name)} · ${escapeHtml(r.title)}</strong>
                            <strong class="tabular">${Number(r.amount).toLocaleString('ko-KR')}원</strong>
                          </div>
                          <div class="praise-req-top helper-text" style="margin-top:4px;">
                            <span>${r.cycle === 'weekly' ? `매주 ${WEEKDAY_KO[r.pay_day] || ''}요일` : `매월 ${r.pay_day}일`} ${escapeHtml(r.pay_time_hhmm || '09:00')}</span>
                            <div style="display:flex; gap:6px; align-items:center;">
                              <span class="praise-pill ${r.is_active ? 'is-ok' : 'is-muted'}">${r.is_active ? '자동 ON' : '중지'}</span>
                              <button type="button" class="btn btn-sm" data-action="pp-toggle-rule" data-id="${r.id}" data-active="${r.is_active ? '0' : '1'}">${r.is_active ? '중지' : '켜기'}</button>
                              <button type="button" class="btn btn-sm praise-danger-btn" data-action="pp-del-rule" data-id="${r.id}">삭제</button>
                            </div>
                          </div>
                        </div>
                      `
                    )
                    .join('')}
                </div>`
          }
        </div>

        <div class="card">
          <div class="praise-req-top" style="margin-bottom:10px; gap:8px; flex-wrap:wrap;">
            <div>
              <h3 class="card-title" style="margin:0;">자녀 토스 · 송금 계좌</h3>
              <p class="helper-text" style="margin:2px 0 0;">토스 유스카드(토스머니 가상계좌)와 토스뱅크 아이통장을 모두 등록해 두고 정산 시 골라 송금할 수 있어요.</p>
            </div>
            <button type="button" class="btn btn-sm btn-primary" data-action="pp-open-account">${ICONS.plus}<span>계좌 추가</span></button>
          </div>
          ${(() => {
            const accs = state.bankAccounts || a.bank_accounts || [];
            if (accs.length === 0) {
              return `<p class="helper-text">등록된 자녀 계좌가 없습니다. 계좌를 추가하면 정산 시 토스 앱 송금 화면(은행·계좌·금액 자동 입력)이 바로 열립니다.</p>`;
            }
            return `<div class="praise-rule-grid">
              ${accs
                .map(
                  (acc) => `
                    <div class="praise-rule-card">
                      <div class="praise-req-top" style="gap:6px;">
                        <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                          <strong>${escapeHtml(acc.child_name)} · ${escapeHtml(acc.label)}</strong>
                          <span class="praise-pill ${acc.account_type === 'kids_account' ? 'is-accent' : 'is-muted'}">${escapeHtml(ACCOUNT_TYPE_LABELS[acc.account_type] || '계좌')}</span>
                          ${acc.is_default ? `<span class="praise-pill is-ok">기본</span>` : ''}
                        </div>
                      </div>
                      <div class="praise-req-top helper-text" style="margin-top:6px; gap:6px; flex-wrap:wrap;">
                        <span class="tabular" style="font-weight:600; color:var(--ink);">${escapeHtml(acc.bank_name)} ${escapeHtml(acc.account_number)}</span>
                        <div style="display:flex; gap:6px; align-items:center; margin-left:auto;">
                          ${
                            acc.is_default
                              ? ''
                              : `<button type="button" class="btn btn-sm" data-action="pp-default-account" data-id="${acc.id}">기본 지정</button>`
                          }
                          <button type="button" class="btn btn-sm" data-action="pp-open-account" data-id="${acc.id}">수정</button>
                          <button type="button" class="btn btn-sm praise-danger-btn" data-action="pp-del-account" data-id="${acc.id}">삭제</button>
                        </div>
                      </div>
                    </div>
                  `
                )
                .join('')}
            </div>`;
          })()}
        </div>

        <div class="card records-card">
          <div class="records-card-head praise-ledger-head">
            <div class="praise-ledger-title-group">
              <h3 class="card-title" style="margin:0;">정기 · 비정기 · 지출 원장</h3>
              <input type="month" class="input praise-compact-select" style="max-width:152px;" value="${escapeHtml(state.allowanceMonth)}" data-pp-allow="month" />
            </div>
            <div class="praise-ledger-actions">
              <button type="button" class="btn btn-sm praise-ok-btn" data-action="pp-open-entry" data-type="gift">${ICONS.plus}<span>비정기 용돈</span></button>
              <button type="button" class="btn btn-sm praise-danger-btn" data-action="pp-open-entry" data-type="expense">${ICONS.minus}<span>지출 기록</span></button>
            </div>
          </div>
          ${(() => {
            const renderEntryStatus = (e) =>
              e.settlement_status === 'settled'
                ? e.linked_settlement_id
                  ? `<span class="praise-ledger-status-cell"><span class="praise-pill is-ok">완료</span><button type="button" class="praise-inline-del" data-action="pp-undo-settle" data-id="${e.linked_settlement_id}" ${state.busy ? 'disabled' : ''}>취소</button></span>`
                  : e.entry_type === 'regular'
                    ? `<span class="praise-ledger-status-cell"><span class="praise-pill is-ok">완료</span><button type="button" class="praise-inline-del" data-action="pp-unsettle-entry" data-id="${e.id}" ${state.busy ? 'disabled' : ''}>취소</button></span>`
                    : `<span class="praise-pill is-ok">완료</span>`
                : `<button type="button" class="btn btn-sm praise-warn-btn" data-action="pp-open-settle-modal" data-mode="regular_entry" data-id="${e.id}">미지급 · 송금</button>`;
            return `
              <div class="records-table-desktop praise-table-scroll">
                <table class="data-table praise-ledger-table">
                  <thead>
                    <tr>
                      <th class="nowrap">일자</th>
                      <th class="nowrap">자녀</th>
                      <th class="nowrap">정산</th>
                      <th class="nowrap" style="text-align:right;">금액</th>
                      <th class="nowrap">내용</th>
                      <th class="nowrap">구분 / 출처</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${
                      entries.length === 0
                        ? `<tr><td colspan="6" style="text-align:center; padding:24px 16px;" class="helper-text">해당 월의 용돈·지출 내역이 없습니다.</td></tr>`
                        : entries
                            .map(
                              (e) => `
                                <tr>
                                  <td class="tabular nowrap">${escapeHtml(formatShortDateNoWeekday(e.entry_date))}</td>
                                  <td class="nowrap"><strong>${escapeHtml(e.child_name)}</strong></td>
                                  <td class="nowrap">${renderEntryStatus(e)}</td>
                                  <td class="tabular nowrap ${e.amount < 0 ? 'praise-neg' : 'praise-pos'}" style="text-align:right; font-weight:800;">${escapeHtml(formatWonSigned(e.amount))}</td>
                                  <td class="nowrap">${escapeHtml(e.title)}</td>
                                  <td class="nowrap">
                                    <span class="praise-pill is-muted">${escapeHtml(ENTRY_TYPE_LABELS[e.entry_type] || e.entry_type)}</span>
                                    <span class="helper-text" style="margin-left:4px;">${escapeHtml(e.source_person || '')}</span>
                                  </td>
                                </tr>
                              `
                            )
                            .join('')
                    }
                  </tbody>
                </table>
              </div>
              <div class="records-table-mobile">
                ${
                  entries.length === 0
                    ? `<p class="helper-text" style="text-align:center; padding:18px;">해당 월의 용돈·지출 내역이 없습니다.</p>`
                    : entries
                        .map(
                          (e) => `
                            <div class="praise-mobile-card">
                              <div class="praise-req-top" style="gap:8px;">
                                <div style="display:flex; align-items:center; gap:6px; min-width:0;">
                                  <span class="praise-target-pill">${escapeHtml(e.child_name)}</span>
                                  <strong class="praise-ellipsis">${escapeHtml(e.title)}</strong>
                                </div>
                                <strong class="tabular nowrap ${e.amount < 0 ? 'praise-neg' : 'praise-pos'}" style="font-weight:800;">${escapeHtml(formatWonSigned(e.amount))}</strong>
                              </div>
                              <div class="praise-req-top" style="margin-top:6px; gap:8px;">
                                <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                                  <span class="helper-text tabular" style="margin:0;">${escapeHtml(formatShortDateNoWeekday(e.entry_date))}</span>
                                  <span class="praise-pill is-muted">${escapeHtml(ENTRY_TYPE_LABELS[e.entry_type] || e.entry_type)}</span>
                                  ${e.source_person ? `<span class="helper-text" style="margin:0;">${escapeHtml(e.source_person)}</span>` : ''}
                                </div>
                                <div style="flex-shrink:0;">${renderEntryStatus(e)}</div>
                              </div>
                            </div>
                          `
                        )
                        .join('')
                }
              </div>
            `;
          })()}
          <p class="helper-text records-card-foot praise-desktop-only">※ 열 순서: 일자(요일 제외) · 자녀 · 정산 · 금액 · 내용 · 구분/출처</p>
        </div>
      </div>
    `;
  }

  function renderAudit() {
    const children = getChildren();
    return `
      <div class="praise-stack">
        <div class="card praise-toolbar">
          <div class="praise-date-range">
            <select class="input praise-compact-select" data-pp-audit="source">
              <option value="all" ${state.auditSourceFilter === 'all' ? 'selected' : ''}>출처 전체</option>
              <option value="web_ui" ${state.auditSourceFilter === 'web_ui' ? 'selected' : ''}>부모 웹</option>
              <option value="excel_import" ${state.auditSourceFilter === 'excel_import' ? 'selected' : ''}>PC 엑셀</option>
              <option value="child_ui" ${state.auditSourceFilter === 'child_ui' ? 'selected' : ''}>자녀폰</option>
              <option value="tablet_ui" ${state.auditSourceFilter === 'tablet_ui' ? 'selected' : ''}>태블릿</option>
              <option value="scheduler" ${state.auditSourceFilter === 'scheduler' ? 'selected' : ''}>스케줄러</option>
            </select>
            <input type="text" class="input" style="max-width:190px;" placeholder="실행자·요청자·사유 검색" data-pp-audit="q" value="${escapeHtml(state.auditQuery)}" />
            <button type="button" class="btn btn-sm btn-primary" data-action="pp-search-audit">검색</button>
          </div>
        </div>
        <div class="card records-card">
          <div class="records-table-desktop praise-table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th class="nowrap">일시</th>
                  <th class="nowrap" style="text-align:center;">요청자 → 처리자</th>
                  <th class="nowrap">출처</th>
                  <th class="nowrap" style="text-align:center;">대상 / 동작</th>
                  <th>변경 내용 / 사유</th>
                </tr>
              </thead>
              <tbody>
                ${
                  state.auditLogs.length === 0
                    ? `<tr><td colspan="5" style="text-align:center; padding:22px;" class="helper-text">변경 이력이 없습니다.</td></tr>`
                    : state.auditLogs
                        .map(
                          (l) => `
                            <tr>
                              <td class="tabular muted nowrap">${escapeHtml(formatKstDateTime(l.created_at))}</td>
                              <td class="nowrap" style="text-align:center;"><span class="muted">${escapeHtml(l.requested_by_name || '-')}</span> → <strong>${escapeHtml(l.actor_name || '-')}</strong></td>
                              <td class="nowrap"><span class="praise-pill is-muted">${escapeHtml(SOURCE_LABELS[l.source] || l.source)}</span></td>
                              <td class="nowrap" style="text-align:center;"><strong>${escapeHtml(ENTITY_LABELS[l.entity_type] || l.entity_type)}</strong> · ${escapeHtml(ACTION_LABELS[l.action] || l.action)}</td>
                              <td class="praise-audit-diff-cell">
                                <div class="praise-diff-wrap">${renderAuditSummary(l, { children })}</div>
                                ${l.reason ? `<div class="helper-text" style="margin-top:2px;">사유: ${escapeHtml(l.reason)}</div>` : ''}
                              </td>
                            </tr>
                          `
                        )
                        .join('')
                }
              </tbody>
            </table>
          </div>
          <div class="records-table-mobile">
            ${
              state.auditLogs.length === 0
                ? `<p class="helper-text" style="text-align:center; padding:18px;">변경 이력이 없습니다.</p>`
                : state.auditLogs
                    .map(
                      (l) => `
                        <div class="praise-mobile-card">
                          <div class="praise-req-top" style="gap:6px;">
                            <strong>${escapeHtml(ENTITY_LABELS[l.entity_type] || l.entity_type)} · ${escapeHtml(ACTION_LABELS[l.action] || l.action)}</strong>
                            <span class="praise-pill is-muted">${escapeHtml(SOURCE_LABELS[l.source] || l.source)}</span>
                          </div>
                          <div class="praise-req-top helper-text" style="margin-top:3px; gap:6px; flex-wrap:wrap;">
                            <span class="tabular">${escapeHtml(formatKstDateTime(l.created_at))}</span>
                            <span>${escapeHtml(l.requested_by_name || '-')} → <strong>${escapeHtml(l.actor_name || '-')}</strong></span>
                          </div>
                          <div class="praise-diff-wrap" style="margin-top:6px;">${renderAuditSummary(l, { children })}</div>
                          ${l.reason ? `<div class="helper-text" style="margin-top:4px;">사유: ${escapeHtml(l.reason)}</div>` : ''}
                        </div>
                      `
                    )
                    .join('')
            }
          </div>
        </div>
      </div>
    `;
  }

  function renderPanel() {
    ensureLoaded();
    let body = '';
    if (state.subTab === 'items') body = renderItems();
    else if (state.subTab === 'history') body = renderHistory();
    else if (state.subTab === 'allowance') body = renderAllowance();
    else if (state.subTab === 'audit') body = renderAudit();
    else body = renderInbox();

    return `
      <div class="praise-wrap rb-panel-enter">
        ${body}
      </div>
    `;
  }

  function renderModal() {
    if (!state.modal) return '';
    const children = getChildren();

    if (state.modal.type === 'item' || state.modal.type === 'approve_item_req') {
      const d = state.itemDraft;
      const isApproveMode = state.modal.type === 'approve_item_req';
      return `
        <div class="modal-backdrop" data-action="pp-close-modal-bg">
          <div class="modal praise-modal-lg">
            <div class="modal-head">
              <h3 class="modal-title">${isApproveMode ? '조건 수정 후 승인 · 항목 등록' : d.id ? '칭찬 · 벌금 항목 수정' : '칭찬 · 벌금 항목 등록'}</h3>
              <button type="button" class="btn btn-sm" data-action="pp-close-modal">닫기</button>
            </div>
            <div class="modal-body praise-stack">
              <div class="praise-field">
                <label class="praise-label" for="pp-item-title">항목명</label>
                <input id="pp-item-title" class="input" placeholder="예: 학교 숙제 마감 전 완료" value="${escapeHtml(d.title)}" data-pp-item="title" />
              </div>
              <div class="praise-grid-2">
                <div class="praise-field">
                  <label class="praise-label" for="pp-item-target">대상 자녀</label>
                  <select id="pp-item-target" class="input" data-pp-item="child_id">
                    <option value="all" ${d.child_id === 'all' ? 'selected' : ''}>전체 공통</option>
                    ${children.map((c) => `<option value="${c.id}" ${String(d.child_id) === String(c.id) ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
                  </select>
                </div>
                <div class="praise-field">
                  <label class="praise-label" for="pp-item-cycle">주기</label>
                  <select id="pp-item-cycle" class="input" data-pp-item="cycle">
                    <option value="daily" ${d.cycle === 'daily' ? 'selected' : ''}>일간 (매일)</option>
                    <option value="weekly" ${d.cycle === 'weekly' ? 'selected' : ''}>주간 (주 N회)</option>
                    <option value="monthly" ${d.cycle === 'monthly' ? 'selected' : ''}>월간 (월 N회)</option>
                    <option value="once" ${d.cycle === 'once' ? 'selected' : ''}>수시 (자유 체크)</option>
                  </select>
                </div>
              </div>
              ${
                d.cycle === 'weekly' || d.cycle === 'monthly'
                  ? `<div class="praise-field">
                       <label class="praise-label" for="pp-item-target-count">${d.cycle === 'weekly' ? '주간 목표 횟수 (한 주 최대 달성 가능 횟수)' : '월간 목표 횟수 (한 달 최대 달성 가능 횟수)'}</label>
                       <select id="pp-item-target-count" class="input" data-pp-item="target_count">
                         ${Array.from({ length: d.cycle === 'weekly' ? 7 : 31 }, (_, i) => i + 1)
                           .map((n) => `<option value="${n}" ${Number(d.target_count || 1) === n ? 'selected' : ''}>${d.cycle === 'weekly' ? '주' : '월'} ${n}회</option>`)
                           .join('')}
                       </select>
                     </div>`
                  : ''
              }

              <div class="praise-dual-box">
                <div class="praise-sub-card is-ok">
                  <div class="praise-sub-title">달성 시 칭찬 (기본 500원 / 0분)</div>
                  ${renderAmountStepperMarkup({ idPrefix: 'pp-item', field: 'bonus_amount', value: d.bonus_amount, label: '보너스 금액 (원 · 500원 단위)', actionName: 'pp-step-item' })}
                  <div class="praise-field">
                    <label class="praise-label" for="pp-item-bonus_minutes">보너스 시간 (분 · 0 이상)</label>
                    <input id="pp-item-bonus_minutes" type="number" min="0" step="1" value="${d.bonus_minutes}" data-praise-input="bonus_minutes" class="input tabular" />
                  </div>
                </div>

                <div class="praise-sub-card is-danger">
                  <div class="praise-sub-title">미달성 시 벌금 (기본 0원 / 0분)</div>
                  ${renderAmountStepperMarkup({ idPrefix: 'pp-item', field: 'penalty_amount', value: d.penalty_amount, label: '벌금 금액 (원 · 500원 단위)', actionName: 'pp-step-item' })}
                  <div class="praise-field">
                    <label class="praise-label" for="pp-item-penalty_minutes">차감 시간 (분 · 0 이상, 음수 불가)</label>
                    <input id="pp-item-penalty_minutes" type="number" min="0" step="1" value="${d.penalty_minutes}" data-praise-input="penalty_minutes" class="input tabular" />
                  </div>
                </div>
              </div>

              <div class="praise-grid-2">
                <div class="praise-field">
                  <label class="praise-label" for="pp-item-start">적용 시작일</label>
                  <input id="pp-item-start" type="date" class="input" value="${escapeHtml(d.start_date)}" data-pp-item="start_date" />
                </div>
                <div class="praise-field">
                  <label class="praise-label" for="pp-item-end">적용 종료일 (비우면 상시)</label>
                  <input id="pp-item-end" type="date" class="input" value="${escapeHtml(d.end_date)}" data-pp-item="end_date" />
                </div>
              </div>

              <div class="praise-field">
                <label class="praise-label" for="pp-item-desc">설명 / 달성 기준 (선택)</label>
                <input id="pp-item-desc" class="input" value="${escapeHtml(d.description)}" data-pp-item="description" />
              </div>

              ${(() => {
                const daysArr = Array.isArray(d.remind_days) ? d.remind_days : parseRemindDaysCsv(d.remind_days);
                const daysKey = [...daysArr].sort((a, b) => a - b).join(',');
                const isEveryday = daysKey === '0,1,2,3,4,5,6';
                const isWeekday = daysKey === '1,2,3,4,5';
                const isWeekend = daysKey === '0,6';
                return `
                  <div class="praise-remind-box">
                    <div class="praise-remind-head">
                      <div class="praise-remind-head-text">
                        <span class="praise-remind-ico">${d.remind_enabled ? ICONS.bell : ICONS.bellOff}</span>
                        <div>
                          <div class="praise-remind-title">알림 설정</div>
                          <div class="helper-text">설정한 시각에 미체크 상태면 휴대폰으로 알려줘요.</div>
                        </div>
                      </div>
                      <button type="button" role="switch" aria-checked="${d.remind_enabled ? 'true' : 'false'}" aria-label="항목 알림 사용" class="praise-switch ${d.remind_enabled ? 'is-on' : ''}" data-action="pp-toggle-item-remind">
                        <span class="praise-switch-thumb"></span>
                      </button>
                    </div>
                    ${
                      d.remind_enabled
                        ? `<div class="praise-remind-body">
                             <div class="praise-grid-2">
                               <div class="praise-field">
                                 <label class="praise-label" for="pp-item-remind-time">알림 시각</label>
                                 <input id="pp-item-remind-time" type="time" class="input tabular" value="${escapeHtml(d.remind_time_hhmm || '19:00')}" data-pp-item="remind_time_hhmm" />
                               </div>
                               <div class="praise-field">
                                 <span class="praise-label">알림 받을 대상</span>
                                 <div class="praise-seg-3">
                                   ${['child', 'parent', 'both']
                                     .map(
                                       (t) => `<button type="button" class="praise-seg-btn ${d.remind_target === t ? 'is-active' : ''}" data-action="pp-remind-target" data-val="${t}">${REMIND_TARGET_LABELS[t]}</button>`
                                     )
                                     .join('')}
                                 </div>
                               </div>
                             </div>
                             <div class="praise-field">
                               <div class="praise-remind-days-head">
                                 <span class="praise-label" style="margin:0;">반복 요일</span>
                                 <div class="praise-remind-presets">
                                   <button type="button" class="praise-preset-btn ${isEveryday ? 'is-active' : ''}" data-action="pp-remind-preset" data-preset="everyday">매일</button>
                                   <button type="button" class="praise-preset-btn ${isWeekday ? 'is-active' : ''}" data-action="pp-remind-preset" data-preset="weekday">평일</button>
                                   <button type="button" class="praise-preset-btn ${isWeekend ? 'is-active' : ''}" data-action="pp-remind-preset" data-preset="weekend">주말</button>
                                 </div>
                               </div>
                               <div class="praise-day-chips">
                                 ${WEEKDAY_KO.map(
                                   (lbl, idx) => `<button type="button" class="praise-day-chip ${daysArr.includes(idx) ? 'is-active' : ''}" data-action="pp-remind-day" data-day="${idx}">${lbl}</button>`
                                 ).join('')}
                               </div>
                             </div>
                             <p class="helper-text" style="margin:0;">
                               ※ 오늘 이미 체크했거나 기간 목표를 달성한 날은 건너뜁니다.${d.remind_target === 'parent' ? ' 부모님 전용 알림은 자녀 화면에서 끌 수 없어요.' : ' 자녀도 본인 화면에서 알림 켜기/끄기와 시각을 조정할 수 있어요.'}
                             </p>
                           </div>`
                        : `<p class="helper-text" style="margin:4px 0 0;">기본 알림이 꺼져 있습니다. 필요하면 자녀가 본인 화면에서 개별적으로 알림을 켤 수 있어요.</p>`
                    }
                  </div>
                `;
              })()}

              ${(() => {
                const cyc = getConfiguredCycleSettings();
                const openKo = WEEKDAY_KO[cyc.praise_settle_open_day] || '금';
                const endKo = WEEKDAY_KO[cyc.praise_cycle_end_day] || '일';
                return `<p class="helper-text" style="margin:2px 0 0;">
                  ※ 자녀가 직접 체크한 항목은 모두 <strong>부모 승인 대기</strong>로 등록되며, 승인 후 ${openKo}요일 ${escapeHtml(cyc.praise_settle_open_time_hhmm)}~${endKo}요일 정산 요청에 반영됩니다. (부모 직접 체크는 즉시 승인)
                </p>`;
              })()}
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="pp-close-modal">취소</button>
              <button type="button" class="btn btn-primary" data-action="pp-save-item" ${state.busy ? 'disabled' : ''}>${isApproveMode ? '승인 및 항목 등록' : '저장'}</button>
            </div>
          </div>
        </div>
      `;
    }

    if (state.modal.type === 'reject') {
      return `
        <div class="modal-backdrop" data-action="pp-close-modal-bg">
          <div class="modal">
            <div class="modal-head">
              <h3 class="modal-title">요청 반려 및 사유 작성</h3>
              <button type="button" class="btn btn-sm" data-action="pp-close-modal">닫기</button>
            </div>
            <div class="modal-body praise-stack">
              <p class="helper-text">반려 시 사유 입력이 필수이며, 자녀 화면에 바로 표시되고 알림이 발송됩니다.</p>
              <textarea id="pp-reject-reason" class="input" rows="3" placeholder="반려 사유를 입력해 주세요">${escapeHtml(state.rejectDraft.reason)}</textarea>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="pp-close-modal">취소</button>
              <button type="button" class="btn praise-danger-btn" data-action="pp-confirm-reject" ${state.busy ? 'disabled' : ''}>반려 확정</button>
            </div>
          </div>
        </div>
      `;
    }

    if (state.modal.type === 'excel_preview' && state.excelPreview) {
      const p = state.excelPreview;
      const s = p.summary || {};
      const rows = p.rows || [];
      const createCnt = rows.filter((r) => r.mode === 'create').length;
      const updateCnt = rows.filter((r) => r.mode === 'update').length;
      const archiveRows = rows.filter((r) => r.mode === 'archive');
      const archiveTotalCnt = archiveRows.length;
      const archiveSelectedCnt = archiveRows.filter((r) => r.selected !== false).length;
      const allArchiveChecked = archiveTotalCnt > 0 && archiveSelectedCnt === archiveTotalCnt;
      const totalActionCnt = createCnt + updateCnt + archiveSelectedCnt;
      const commitParts = [];
      if (createCnt > 0) commitParts.push(`신규 ${createCnt}`);
      if (updateCnt > 0) commitParts.push(`수정 ${updateCnt}`);
      if (archiveSelectedCnt > 0) commitParts.push(`보관 ${archiveSelectedCnt}`);
      const commitLabel = totalActionCnt > 0 ? `반영하기 (${commitParts.join(' · ')})` : '반영할 변경 없음';
      return `
        <div class="modal-backdrop" data-action="pp-close-modal-bg">
          <div class="modal praise-modal-lg">
            <div class="modal-head">
              <h3 class="modal-title">Excel(.xlsx) 업로드 미리보기</h3>
              <button type="button" class="btn btn-sm" data-action="pp-close-modal">닫기</button>
            </div>
            <div class="modal-body praise-stack">
              <div class="praise-pill-row">
                <span class="praise-pill is-ok">신규 ${createCnt}건</span>
                <span class="praise-pill is-accent">수정 ${updateCnt}건</span>
                ${archiveTotalCnt > 0 ? `<span class="praise-pill is-warn">보관(삭제) ${archiveSelectedCnt}/${archiveTotalCnt}건</span>` : ''}
                <span class="praise-pill is-muted">변경없음 ${s.unchanged_count || 0}건</span>
                <span class="praise-pill is-danger">오류 ${s.error_count || 0}건 (반영 제외)</span>
              </div>
              ${
                archiveTotalCnt > 0
                  ? `<label class="praise-toggle-row praise-warn-box" style="cursor:pointer; margin:0;">
                       <input type="checkbox" ${allArchiveChecked ? 'checked' : ''} data-pp-xlsx-arch-all="1" />
                       <span>엑셀에서 삭제된 기존 활성 항목 <strong>${archiveTotalCnt}건</strong> 함께 보관(비활성화)하기 (과거 체크 기록 보존)</span>
                     </label>`
                  : ''
              }
              ${
                createCnt + updateCnt + archiveTotalCnt === 0 && (s.error_count || 0) > 0
                  ? `<div class="praise-reject-box" style="margin:0;"><strong>반영 가능한 정상 행이 없습니다.</strong> 아래 오류 내용을 수정해 다시 업로드해 주세요.</div>`
                  : ''
              }
              <div class="praise-table-scroll" style="max-height:52vh;">
                <table class="data-table">
                  <thead>
                    <tr><th class="nowrap">행</th><th class="nowrap">구분</th><th class="nowrap">대상</th><th>항목명</th><th>변경 / 오류 내용</th></tr>
                  </thead>
                  <tbody>
                    ${rows
                      .map((r, idx) => {
                        const startStr = r.payload?.start_date || '';
                        const isFutureStart = r.mode === 'create' && startStr && startStr > getTodayKstDateStr();
                        const isArchChecked = r.mode === 'archive' && r.selected !== false;
                        return `
                          <tr class="${r.mode === 'archive' && !isArchChecked ? 'praise-row-archived' : ''}">
                            <td class="tabular muted nowrap">${r.row_num != null ? r.row_num : '제외'}</td>
                            <td class="nowrap">
                              ${
                                r.mode === 'archive'
                                  ? `<label style="display:inline-flex; align-items:center; gap:5px; cursor:pointer;">
                                       <input type="checkbox" ${isArchChecked ? 'checked' : ''} data-pp-xlsx-arch-idx="${idx}" />
                                       <span class="praise-pill ${isArchChecked ? 'is-warn' : 'is-muted'}">${isArchChecked ? '보관' : '유지'}</span>
                                     </label>`
                                  : `<span class="praise-pill ${r.mode === 'create' ? 'is-ok' : r.mode === 'update' ? 'is-accent' : r.mode === 'error' ? 'is-danger' : 'is-muted'}">
                                       ${r.mode === 'create' ? '신규' : r.mode === 'update' ? '수정' : r.mode === 'error' ? '오류' : '유지'}
                                     </span>`
                              }
                            </td>
                            <td class="nowrap">${escapeHtml(r.payload?.target_label || '전체 공통')}</td>
                            <td>
                              ${r.payload?.id ? `<span class="muted tabular">#${r.payload.id}</span> ` : ''}${escapeHtml(r.payload?.title || '')}
                              ${r.payload?.description ? `<div class="helper-text" style="margin-top:2px;">${escapeHtml(r.payload.description)}</div>` : ''}
                            </td>
                            <td>
                              ${
                                r.mode === 'error'
                                  ? `<span class="praise-neg">${escapeHtml((r.errors || []).join(', '))}</span>`
                                  : r.mode === 'archive'
                                    ? `<div class="helper-text">${isArchChecked ? '업로드한 엑셀에서 삭제됨 → 보관(비활성화) 예정' : '보관하지 않고 활성 상태 유지'}</div>`
                                    : r.mode === 'update'
                                      ? `<div class="praise-diff-wrap">${renderDiffSummary(r.diffs, { children })}</div>${r.match_note ? `<div class="helper-text" style="margin-top:3px;">${escapeHtml(r.match_note)}</div>` : ''}`
                                      : r.mode === 'create'
                                        ? `<div class="helper-text">신규 등록 예정 · 시작일 <strong class="tabular">${escapeHtml(startStr)}</strong>${r.payload?.end_date ? ` ~ ${escapeHtml(r.payload.end_date)}` : ' (상시)'}</div>${isFutureStart ? `<div class="praise-warn-box" style="margin-top:4px;">시작일이 오늘 이후(${escapeHtml(startStr)})입니다. 연도를 잘못 입력하지 않았는지 확인해 주세요.</div>` : ''}`
                                        : `<span class="helper-text">${r.match_note ? escapeHtml(r.match_note) : '변경 없음'}</span>`
                              }
                            </td>
                          </tr>
                        `;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="pp-close-modal">취소</button>
              <button type="button" class="btn btn-primary" data-action="pp-commit-xlsx" ${totalActionCnt === 0 || state.busy ? 'disabled' : ''}>
                ${escapeHtml(commitLabel)}
              </button>
            </div>
          </div>
        </div>
      `;
    }

    if (state.modal.type === 'allowance_entry') {
      const e = state.entryDraft;
      return `
        <div class="modal-backdrop" data-action="pp-close-modal-bg">
          <div class="modal">
            <div class="modal-head">
              <h3 class="modal-title">${e.entry_type === 'expense' ? '지출 기록 (부모)' : '비정기 용돈 등록'}</h3>
              <button type="button" class="btn btn-sm" data-action="pp-close-modal">닫기</button>
            </div>
            <div class="modal-body praise-stack">
              <div class="praise-grid-2">
                <div class="praise-field">
                  <label class="praise-label">대상 자녀</label>
                  <select class="input" data-pp-entry="child_id">
                    ${children.map((c) => `<option value="${c.id}" ${String(e.child_id) === String(c.id) ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
                  </select>
                </div>
                <div class="praise-field">
                  <label class="praise-label">구분</label>
                  <select class="input" data-pp-entry="entry_type">
                    <option value="gift" ${e.entry_type === 'gift' ? 'selected' : ''}>비정기(선물/특별)</option>
                    <option value="regular" ${e.entry_type === 'regular' ? 'selected' : ''}>정기 용돈</option>
                    <option value="other" ${e.entry_type === 'other' ? 'selected' : ''}>기타 수입</option>
                    <option value="penalty" ${e.entry_type === 'penalty' ? 'selected' : ''}>벌금 차감</option>
                    <option value="expense" ${e.entry_type === 'expense' ? 'selected' : ''}>지출</option>
                  </select>
                </div>
                <div class="praise-field">
                  <label class="praise-label">일자</label>
                  <input type="date" class="input" value="${escapeHtml(e.entry_date)}" data-pp-entry="entry_date" />
                </div>
                <div class="praise-field">
                  <label class="praise-label">금액 (원)</label>
                  <input type="number" min="1" step="100" class="input tabular" value="${e.amount}" data-pp-entry="amount" />
                </div>
              </div>
              <div class="praise-field">
                <label class="praise-label">내용</label>
                <input class="input" placeholder="예: 할머니 설날 특별 용돈" value="${escapeHtml(e.title)}" data-pp-entry="title" />
              </div>
              <div class="praise-field">
                <label class="praise-label">출처 / 주는 사람</label>
                <input class="input" placeholder="예: 할머니, 할아버지, 아빠" value="${escapeHtml(e.source_person)}" data-pp-entry="source_person" />
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="pp-close-modal">취소</button>
              <button type="button" class="btn btn-primary" data-action="pp-save-entry" ${state.busy ? 'disabled' : ''}>저장</button>
            </div>
          </div>
        </div>
      `;
    }

    if (state.modal.type === 'allowance_rule') {
      const r = state.ruleDraft;
      return `
        <div class="modal-backdrop" data-action="pp-close-modal-bg">
          <div class="modal">
            <div class="modal-head">
              <h3 class="modal-title">정기 용돈 자동 규칙 추가</h3>
              <button type="button" class="btn btn-sm" data-action="pp-close-modal">닫기</button>
            </div>
            <div class="modal-body praise-stack">
              <div class="praise-grid-2">
                <div class="praise-field">
                  <label class="praise-label">대상 자녀</label>
                  <select class="input" data-pp-rule="child_id">
                    ${children.map((c) => `<option value="${c.id}" ${String(r.child_id) === String(c.id) ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
                  </select>
                </div>
                <div class="praise-field">
                  <label class="praise-label">주기</label>
                  <select class="input" data-pp-rule="cycle">
                    <option value="weekly" ${r.cycle === 'weekly' ? 'selected' : ''}>매주</option>
                    <option value="monthly" ${r.cycle === 'monthly' ? 'selected' : ''}>매월</option>
                  </select>
                </div>
                <div class="praise-field">
                  <label class="praise-label">${r.cycle === 'weekly' ? '지급 요일' : '지급 일자 (1~31)'}</label>
                  ${
                    r.cycle === 'weekly'
                      ? `<select class="input" data-pp-rule="pay_day">${WEEKDAY_KO.map((w, idx) => `<option value="${idx}" ${Number(r.pay_day) === idx ? 'selected' : ''}>${w}요일</option>`).join('')}</select>`
                      : `<input type="number" min="1" max="31" class="input tabular" value="${r.pay_day}" data-pp-rule="pay_day" />`
                  }
                </div>
                <div class="praise-field">
                  <label class="praise-label">자동 생성 시각</label>
                  <input type="time" class="input" value="${escapeHtml(r.pay_time_hhmm)}" data-pp-rule="pay_time_hhmm" />
                </div>
              </div>
              <div class="praise-grid-2">
                <div class="praise-field">
                  <label class="praise-label">규칙 이름</label>
                  <input class="input" placeholder="예: 주간 정기 용돈" value="${escapeHtml(r.title)}" data-pp-rule="title" />
                </div>
                <div class="praise-field">
                  <label class="praise-label">금액 (원)</label>
                  <input type="number" min="500" step="500" class="input tabular" value="${r.amount}" data-pp-rule="amount" />
                </div>
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="pp-close-modal">취소</button>
              <button type="button" class="btn btn-primary" data-action="pp-save-rule" ${state.busy ? 'disabled' : ''}>규칙 저장</button>
            </div>
          </div>
        </div>
      `;
    }

    if (state.modal.type === 'settle_modal' && state.settleModalDraft) {
      const d = state.settleModalDraft;
      const childAccounts = getAccountsForChild(d.childId);
      const selectedAcc =
        childAccounts.find((a) => Number(a.id) === Number(d.selectedAccountId)) ||
        childAccounts[0] ||
        null;

      const regularItems = Array.isArray(d.regularItems) ? d.regularItems : [];
      const moneyItems = Array.isArray(d.moneyItems) ? d.moneyItems : [];
      const timeItems = Array.isArray(d.timeItems) ? d.timeItems : [];
      const selRegSet = new Set(Array.isArray(d.selectedRegularIds) ? d.selectedRegularIds.map(Number) : []);
      const selMoneySet = new Set(Array.isArray(d.selectedMoneyCheckIds) ? d.selectedMoneyCheckIds.map(Number) : []);
      const selTimeSet = new Set(Array.isArray(d.selectedTimeCheckIds) ? d.selectedTimeCheckIds.map(Number) : []);

      const hasSelectableList = d.mode !== 'regular_entry' && (regularItems.length > 0 || moneyItems.length > 0);
      const effectiveRegAmt =
        d.mode === 'regular_entry'
          ? Number(d.pendingRegularAmount || 0)
          : regularItems.length > 0
            ? regularItems.filter((r) => selRegSet.has(Number(r.id))).reduce((sum, r) => sum + Number(r.amount || 0), 0)
            : d.includeRegular
              ? Number(d.pendingRegularAmount || 0)
              : 0;
      const praiseAmt =
        d.mode === 'regular_entry'
          ? 0
          : moneyItems.length > 0
            ? moneyItems.filter((it) => selMoneySet.has(Number(it.id))).reduce((sum, it) => sum + Number(it.amount || 0), 0)
            : Number(d.praiseNetAmount || 0);

      const selectedRegCount =
        d.mode === 'regular_entry' ? 1 : regularItems.filter((r) => selRegSet.has(Number(r.id))).length;
      const selectedMoneyCount = moneyItems.filter((it) => selMoneySet.has(Number(it.id))).length;
      const unselectedMoneyCount = moneyItems.length - selectedMoneyCount;
      const unselectedRegCount = regularItems.length - selectedRegCount;

      let timeBonus = Number(d.timeBonusMinutes || 0);
      let timePenalty = Number(d.timePenaltyMinutes || 0);
      let selectedTimeCount = timeItems.length;
      if (timeItems.length > 0) {
        timeBonus = 0;
        timePenalty = 0;
        selectedTimeCount = 0;
        for (const t of timeItems) {
          if (!selTimeSet.has(Number(t.id))) continue;
          selectedTimeCount += 1;
          const m = Number(t.minutes || 0);
          if (m >= 0) timeBonus += m;
          else timePenalty += Math.abs(m);
        }
      }
      const timeNet = timeBonus - timePenalty;
      const unselectedTimeCount = timeItems.length - selectedTimeCount;
      const willApplyTime = Boolean(d.hasTime && d.timeApplyMode !== 'skip' && (timeItems.length === 0 || selectedTimeCount > 0));

      const hasAnySelection =
        d.mode === 'regular_entry' ||
        selectedRegCount > 0 ||
        selectedMoneyCount > 0 ||
        willApplyTime ||
        (!hasSelectableList && (effectiveRegAmt !== 0 || praiseAmt !== 0));
      const isPartial =
        d.mode !== 'regular_entry' &&
        (unselectedMoneyCount > 0 || unselectedRegCount > 0 || (d.timeApplyMode !== 'skip' && unselectedTimeCount > 0));

      const totalPayout = effectiveRegAmt + praiseAmt;
      const hasTransfer = totalPayout > 0;
      const tossUrl =
        hasTransfer && selectedAcc
          ? buildTossSendUrl({
              bankName: selectedAcc.bank_name,
              accountNumber: selectedAcc.account_number,
              amount: totalPayout,
            })
          : '';
      const qrSvg = tossUrl && d.showQr ? renderQrSvg(tossUrl, { pixelSize: 168, label: `${d.childName} 토스 송금 QR` }) : '';

      const allMoneyChecked = moneyItems.length > 0 && selectedMoneyCount === moneyItems.length;
      const allTimeChecked = timeItems.length > 0 && selectedTimeCount === timeItems.length;

      return `
        <div class="modal-backdrop" data-action="pp-close-modal-bg">
          <div class="modal praise-modal-lg praise-settle-modal">
            <div class="modal-head">
              <h3 class="modal-title">${escapeHtml(d.childName)} 정산 · 토스 송금</h3>
              <button type="button" class="btn btn-sm" data-action="pp-close-modal">닫기</button>
            </div>
            <div class="modal-body praise-stack" style="gap:12px;">
              <div class="praise-settle-summary-box">
                ${
                  d.mode === 'regular_entry'
                    ? `<div class="praise-settle-line"><span>정기 용돈</span><strong class="tabular">${escapeHtml(d.entryTitle || '정기 용돈')} · ${Number(d.pendingRegularAmount || 0).toLocaleString('ko-KR')}원</strong></div>`
                    : `
                      ${
                        regularItems.length > 0
                          ? `<div class="praise-settle-group-block">
                               <div class="praise-settle-group-head">
                                 <span>미지급 정기 용돈 (${selectedRegCount}/${regularItems.length}건 선택)</span>
                               </div>
                               <div class="praise-settle-checklist">
                                 ${regularItems
                                   .map((r) => {
                                     const checked = selRegSet.has(Number(r.id));
                                     return `
                                       <label class="praise-settle-check-row ${checked ? 'is-checked' : ''}">
                                         <input type="checkbox" data-pp-sel-reg="${r.id}" ${checked ? 'checked' : ''} />
                                         <span class="praise-settle-check-main">
                                           <span class="muted tabular">${escapeHtml(formatShortDateNoWeekday(r.entry_date))}</span>
                                           <strong>${escapeHtml(r.title)}</strong>
                                         </span>
                                         <strong class="tabular praise-pos">${Number(r.amount || 0).toLocaleString('ko-KR')}원</strong>
                                       </label>
                                     `;
                                   })
                                   .join('')}
                               </div>
                             </div>`
                          : Number(d.pendingRegularAmount || 0) > 0
                            ? `<div class="praise-settle-line">
                                 <label style="display:inline-flex; align-items:center; gap:6px; margin:0; font-weight:600; cursor:pointer;">
                                   <input type="checkbox" data-pp-settle="includeRegular" ${d.includeRegular ? 'checked' : ''} ${d.isRegularOnly ? 'disabled' : ''} />
                                   <span>미지급 정기 용돈 포함</span>
                                 </label>
                                 <strong class="tabular ${d.includeRegular ? 'praise-pos' : 'muted'}">${Number(d.pendingRegularAmount).toLocaleString('ko-KR')}원</strong>
                               </div>`
                            : ''
                      }
                      ${
                        moneyItems.length > 0
                          ? `<div class="praise-settle-group-block">
                               <div class="praise-settle-group-head">
                                 <span>칭찬 · 벌금 항목 (${selectedMoneyCount}/${moneyItems.length}건 선택)</span>
                                 <button type="button" class="praise-inline-link" data-action="pp-settle-toggle-all-money">
                                   ${allMoneyChecked ? '전체 해제' : '전체 선택'}
                                 </button>
                               </div>
                               <div class="praise-settle-checklist">
                                 ${moneyItems
                                   .map((it) => {
                                     const checked = selMoneySet.has(Number(it.id));
                                     const amt = Number(it.amount || 0);
                                     const statusTag =
                                       it.confirm_status === 'pending'
                                         ? `<span class="praise-mini-tag is-warn">승인대기</span>`
                                         : it.money_status === 'requested'
                                           ? `<span class="praise-mini-tag">요청됨</span>`
                                           : '';
                                     return `
                                       <label class="praise-settle-check-row ${checked ? 'is-checked' : ''}">
                                         <input type="checkbox" data-pp-sel-money="${it.id}" ${checked ? 'checked' : ''} />
                                         <span class="praise-settle-check-main">
                                           <span class="muted tabular">${escapeHtml(formatShortDateNoWeekday(it.check_date))}</span>
                                           <strong>${escapeHtml(it.snapshot_title)}</strong>
                                           ${statusTag}
                                         </span>
                                         <strong class="tabular ${amt < 0 ? 'praise-neg' : amt > 0 ? 'praise-pos' : 'muted'}">${escapeHtml(formatWonSigned(amt))}</strong>
                                       </label>
                                     `;
                                   })
                                   .join('')}
                               </div>
                             </div>`
                          : !d.isRegularOnly && praiseAmt !== 0
                            ? `<div class="praise-settle-line">
                                 <span>칭찬 · 벌금 정산</span>
                                 <strong class="tabular ${praiseAmt < 0 ? 'praise-neg' : praiseAmt > 0 ? 'praise-pos' : ''}">${escapeHtml(formatWonSigned(praiseAmt))}</strong>
                               </div>`
                            : ''
                      }
                    `
                }
                <div class="praise-settle-total-row">
                  <div style="display:flex; flex-direction:column; gap:2px;">
                    <span>${isPartial ? '선택 항목 송금 금액' : '총 송금 금액'}</span>
                    ${
                      isPartial
                        ? `<span class="helper-text" style="margin:0; font-weight:500;">선택하지 않은 항목(${unselectedRegCount + unselectedMoneyCount}건)은 미정산으로 남습니다.</span>`
                        : ''
                    }
                  </div>
                  <strong class="tabular ${totalPayout < 0 ? 'praise-neg' : 'praise-pos'}" style="font-size:20px;">
                    ${totalPayout > 0 ? `${totalPayout.toLocaleString('ko-KR')}원` : totalPayout < 0 ? `${formatWonSigned(totalPayout)} (차감)` : '0원 (송금 없음)'}
                  </strong>
                </div>
              </div>

              ${
                d.hasTime
                  ? `<div class="praise-settle-time-box">
                       <div class="praise-req-top" style="margin-bottom:6px;">
                         <strong style="font-size:13.5px; display:flex; align-items:center; gap:6px;">${ICONS.clock}<span>칭찬 · 벌칙 게임/미디어 시간 반영</span></strong>
                         <span class="praise-pill ${timeNet < 0 ? 'is-danger' : 'is-accent'} tabular">${escapeHtml(formatMinSigned(d.timeApplyMode === 'skip' ? 0 : timeNet))}</span>
                       </div>
                       <p class="helper-text tabular" style="margin:0 0 8px;">
                         선택 합계: 보너스 +${timeBonus}분 / 벌칙 차감 −${timePenalty}분 → 정산 확정 시 게임·미디어 잔여 시간에 반영됩니다.
                       </p>
                       <div class="chip-row" style="margin-bottom:${d.timeApplyMode !== 'skip' && timeItems.length > 0 ? '8px' : '0'};">
                         <button type="button" class="chip ${d.timeApplyMode === 'current' ? 'active' : ''}" data-action="pp-settle-time-mode" data-val="current">이번 주 반영</button>
                         <button type="button" class="chip ${d.timeApplyMode === 'next' ? 'active' : ''}" data-action="pp-settle-time-mode" data-val="next">다음 주 반영</button>
                         <button type="button" class="chip ${d.timeApplyMode === 'skip' ? 'active' : ''}" data-action="pp-settle-time-mode" data-val="skip">시간 미반영</button>
                       </div>
                       ${
                         d.timeApplyMode !== 'skip' && timeItems.length > 0
                           ? `<div class="praise-settle-group-block">
                                <div class="praise-settle-group-head">
                                  <span>시간 반영 항목 (${selectedTimeCount}/${timeItems.length}건 선택)</span>
                                  <button type="button" class="praise-inline-link" data-action="pp-settle-toggle-all-time">
                                    ${allTimeChecked ? '전체 해제' : '전체 선택'}
                                  </button>
                                </div>
                                <div class="praise-settle-checklist">
                                  ${timeItems
                                    .map((t) => {
                                      const checked = selTimeSet.has(Number(t.id));
                                      const min = Number(t.minutes || 0);
                                      return `
                                        <label class="praise-settle-check-row ${checked ? 'is-checked' : ''}">
                                          <input type="checkbox" data-pp-sel-time="${t.id}" ${checked ? 'checked' : ''} />
                                          <span class="praise-settle-check-main">
                                            <span class="muted tabular">${escapeHtml(formatShortDateNoWeekday(t.check_date))}</span>
                                            <strong>${escapeHtml(t.snapshot_title)}</strong>
                                          </span>
                                          <strong class="tabular ${min < 0 ? 'praise-neg' : 'praise-pos'}">${escapeHtml(formatMinSigned(min))}</strong>
                                        </label>
                                      `;
                                    })
                                    .join('')}
                                </div>
                              </div>`
                           : ''
                       }
                     </div>`
                  : ''
              }

              ${
                hasTransfer
                  ? `<div class="praise-toss-box">
                       <div class="praise-req-top" style="margin-bottom:8px;">
                         <strong style="font-size:13.5px;">토스 송금 계좌 선택</strong>
                         <button type="button" class="btn btn-xs btn-ghost" data-action="pp-open-account" data-child-id="${d.childId}" data-from-settle="1">${ICONS.plus}<span>계좌 추가</span></button>
                       </div>
                       ${
                         childAccounts.length === 0
                           ? `<div class="praise-warn-box" style="display:flex; flex-direction:column; gap:8px;">
                                <span>${escapeHtml(d.childName)}의 등록된 계좌가 없습니다. 토스 유스카드(토스머니 가상계좌)나 토스뱅크 아이통장을 등록하면 버튼 한 번으로 송금 화면이 열립니다.</span>
                                <div>
                                  <button type="button" class="btn btn-sm btn-primary" data-action="pp-open-account" data-child-id="${d.childId}" data-from-settle="1">${ICONS.plus}<span>유스카드 / 아이통장 등록하기</span></button>
                                </div>
                              </div>`
                           : `
                             <div class="chip-row" style="margin-bottom:10px;">
                               ${childAccounts
                                 .map(
                                   (acc) => `
                                     <button type="button" class="chip ${selectedAcc && Number(selectedAcc.id) === Number(acc.id) ? 'active' : ''}" data-action="pp-settle-pick-account" data-id="${acc.id}">
                                       ${escapeHtml(acc.label)} (${escapeHtml(acc.bank_name)} ${escapeHtml(maskAccountTail(acc.account_number))})
                                     </button>
                                   `
                                 )
                                 .join('')}
                             </div>
                             ${
                               selectedAcc
                                 ? `<div class="praise-toss-acc-strip">
                                      <div style="min-width:0;">
                                        <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                                          <strong>${escapeHtml(selectedAcc.label)}</strong>
                                          <span class="praise-pill is-muted">${escapeHtml(ACCOUNT_TYPE_LABELS[selectedAcc.account_type] || '계좌')}</span>
                                        </div>
                                        <div class="tabular helper-text" style="margin:2px 0 0; color:var(--ink); font-weight:600;">
                                          ${escapeHtml(selectedAcc.bank_name)} ${escapeHtml(selectedAcc.account_number)}
                                        </div>
                                      </div>
                                      <div style="display:flex; gap:6px; flex-wrap:wrap;">
                                        <button type="button" class="btn btn-xs" data-action="pp-copy-account" data-val="${escapeHtml(`${selectedAcc.bank_name} ${selectedAcc.account_number}`)}">계좌 복사</button>
                                        <button type="button" class="btn btn-xs" data-action="pp-copy-amount" data-val="${totalPayout}">금액 복사</button>
                                        <button type="button" class="btn btn-xs" data-action="pp-toggle-qr">${d.showQr ? 'QR 숨기기' : 'PC용 QR 보기'}</button>
                                      </div>
                                    </div>
                                    ${
                                      d.tossOpened
                                        ? `<p class="helper-text" style="margin:6px 0 0; color:var(--ok); font-weight:600;">토스 앱 송금 화면을 열었습니다. 송금을 마친 뒤 하단 [2. 송금 완료 · 정산 확정]을 눌러 주세요.</p>`
                                        : `<p class="helper-text" style="margin:6px 0 0;">하단 [1. 토스 송금]을 누르면 은행·계좌·금액이 자동 입력된 토스 화면이 열리며, 송금 후 [2. 정산 확정]을 눌러 마감합니다.</p>`
                                    }
                                    ${
                                      qrSvg
                                        ? `<div class="praise-qr-box">
                                             <div class="praise-qr-frame">${qrSvg}</div>
                                             <p class="helper-text" style="margin:6px 0 0; text-align:center;">PC에서는 스마트폰 카메라로 QR을 스캔하면 토스 송금 화면이 바로 열립니다.</p>
                                           </div>`
                                        : ''
                                    }`
                                 : ''
                             }
                           `
                       }
                     </div>`
                  : ''
              }
            </div>
            <div class="modal-foot praise-settle-sticky-foot">
              <button type="button" class="btn" data-action="pp-close-modal">취소</button>
              <div class="praise-settle-foot-actions">
                ${
                  hasTransfer && selectedAcc && tossUrl && hasAnySelection
                    ? `<a href="${escapeHtml(tossUrl)}" class="btn praise-toss-btn" data-action="pp-launch-toss">
                         <span>1. 토스 ${totalPayout.toLocaleString('ko-KR')}원 송금</span>
                       </a>`
                    : ''
                }
                <button type="button" class="btn praise-ok-btn" data-action="pp-confirm-settle-modal" ${state.busy || !hasAnySelection ? 'disabled' : ''}>
                  <span class="status-ico-only is-xs" aria-hidden="true">${STATUS_ICONS.approved}</span>
                  <span>${
                    !hasAnySelection
                      ? '항목을 선택해 주세요'
                      : isPartial
                        ? d.tossOpened
                          ? '2. 선택 항목 송금 완료 · 정산 확정'
                          : hasTransfer && selectedAcc
                            ? '2. 선택 항목 일부 정산 확정'
                            : '선택 항목 일부 정산 확정'
                        : hasTransfer && d.tossOpened
                          ? '2. 송금 완료 · 정산 확정'
                          : hasTransfer && selectedAcc
                            ? '2. 정산 완료 확정'
                            : '정산 완료 확정'
                  }</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      `;
    }

    if (state.modal.type === 'account_form' && state.accountDraft) {
      const a = state.accountDraft;
      const children = getChildren();
      const typeMeta = ACCOUNT_TYPE_OPTIONS.find((o) => o.value === a.account_type) || ACCOUNT_TYPE_OPTIONS[0];
      const isCustomBank = a.bank_select === '__custom__';
      return `
        <div class="modal-backdrop" data-action="pp-close-modal-bg">
          <div class="modal">
            <div class="modal-head">
              <h3 class="modal-title">${a.id ? '자녀 송금 계좌 수정' : '자녀 송금 계좌 추가'}</h3>
              <button type="button" class="btn btn-sm" data-action="pp-close-account-modal">닫기</button>
            </div>
            <div class="modal-body praise-stack">
              <div class="praise-field">
                <label class="praise-label">대상 자녀</label>
                <select class="input" data-pp-acc="child_id" ${a.id || a.lockChild ? 'disabled' : ''}>
                  ${children.map((c) => `<option value="${c.id}" ${String(a.child_id) === String(c.id) ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}
                </select>
              </div>
              <div class="praise-field">
                <label class="praise-label">계좌 유형</label>
                <div class="chip-row">
                  ${ACCOUNT_TYPE_OPTIONS.map(
                    (opt) => `
                      <button type="button" class="chip ${a.account_type === opt.value ? 'active' : ''}" data-action="pp-acc-type" data-val="${opt.value}">
                        ${escapeHtml(opt.label)}
                      </button>
                    `
                  ).join('')}
                </div>
                <p class="helper-text" style="margin:4px 0 0;">${escapeHtml(typeMeta.hint)}</p>
              </div>
              <div class="praise-grid-2">
                <div class="praise-field">
                  <label class="praise-label">계좌 별칭</label>
                  <input class="input" placeholder="예: 유스카드, 아이통장" maxlength="24" value="${escapeHtml(a.label)}" data-pp-acc="label" />
                </div>
                <div class="praise-field">
                  <label class="praise-label">은행</label>
                  <select class="input" data-pp-acc="bank_select">
                    <option value="">은행 선택...</option>
                    ${BANK_OPTIONS.map(
                      (bk) => `<option value="${escapeHtml(bk)}" ${a.bank_select === bk ? 'selected' : ''}>${escapeHtml(bk)}</option>`
                    ).join('')}
                    <option value="__custom__" ${isCustomBank ? 'selected' : ''}>직접 입력</option>
                  </select>
                </div>
              </div>
              ${
                isCustomBank
                  ? `<div class="praise-field">
                       <label class="praise-label">은행명 직접 입력</label>
                       <input class="input" placeholder="예: 하나은행" maxlength="30" value="${escapeHtml(a.bank_name)}" data-pp-acc="bank_name" />
                     </div>`
                  : ''
              }
              <div class="praise-field">
                <label class="praise-label">계좌번호</label>
                <input class="input tabular" inputmode="numeric" placeholder="예: 1000-1234-5678 (숫자·하이픈)" maxlength="30" value="${escapeHtml(a.account_number)}" data-pp-acc="account_number" />
              </div>
              <label class="praise-toggle-row">
                <input type="checkbox" ${a.is_default ? 'checked' : ''} data-pp-acc="is_default" />
                <span>이 자녀의 기본 송금 계좌로 지정</span>
              </label>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="pp-close-account-modal">취소</button>
              <button type="button" class="btn btn-primary" data-action="pp-save-account" ${state.busy ? 'disabled' : ''}>계좌 저장</button>
            </div>
          </div>
        </div>
      `;
    }

    if (state.modal.type === 'auto_settle_modal' && state.autoSettleDraft) {
      const cfg = state.autoSettleDraft;
      const endDay = Number.isInteger(Number(cfg.praise_cycle_end_day))
        ? ((Number(cfg.praise_cycle_end_day) % 7) + 7) % 7
        : Number.isInteger(Number(cfg.praise_auto_settle_day))
          ? ((Number(cfg.praise_auto_settle_day) % 7) + 7) % 7
          : 0;
      const startDay = (endDay + 1) % 7;
      const openDay = Number.isInteger(Number(cfg.praise_settle_open_day))
        ? ((Number(cfg.praise_settle_open_day) % 7) + 7) % 7
        : (endDay + 5) % 7;
      const rotatedOrder = Array.from({ length: 7 }, (_, i) => (startDay + i) % 7);
      const rotatedCols = getRotatedDowShort(startDay).join(' · ');
      const openTime = cfg.praise_settle_open_time_hhmm || '17:00';
      const autoTime = cfg.praise_auto_settle_time_hhmm || '17:00';
      return `
        <div class="modal-backdrop" data-action="pp-close-modal-bg">
          <div class="modal praise-modal-lg">
            <div class="modal-head">
              <h3 class="modal-title">칭찬 · 용돈 주간 정산 주기 설정</h3>
              <button type="button" class="btn btn-sm" data-action="pp-close-modal">닫기</button>
            </div>
            <div class="modal-body praise-stack" style="gap:14px;">
              <div class="praise-field">
                <label class="praise-label">1. 주간 마감 요일 (마지막 날 · 7일 모두 선택 가능)</label>
                <div class="chip-row">
                  ${WEEKDAY_KO.map(
                    (lbl, idx) => `
                      <button type="button" class="chip ${endDay === idx ? 'active' : ''}" data-action="pp-autosettle-end-day" data-val="${idx}">
                        ${lbl}요일 마감${idx === 0 ? ' (기본)' : ''}
                      </button>
                    `
                  ).join('')}
                </div>
                <div class="praise-cycle-preview-box">
                  <div class="praise-cycle-preview-main">
                    <span>칭찬 주간 주기: <strong>${WEEKDAY_KO[startDay]}요일 ~ ${WEEKDAY_KO[endDay]}요일</strong></span>
                    <span class="helper-text tabular" style="margin:0;">달력 열: ${escapeHtml(rotatedCols)}</span>
                  </div>
                  <p class="helper-text" style="margin:4px 0 0;">
                    주간 목표(주 N회)·칭찬 달력·주간 합계가 이 주기에 맞춰 회전하며, 게임/미디어 타이머(월~일)는 주말 플레이 시간이 쪼개지지 않도록 분리 유지됩니다.
                  </p>
                </div>
              </div>

              <div class="praise-field">
                <label class="praise-label">2. 자녀 정산 요청 오픈 시각</label>
                <div class="chip-row" style="margin-bottom:8px;">
                  ${rotatedOrder
                    .map(
                      (dIdx) => `
                        <button type="button" class="chip ${openDay === dIdx ? 'active' : ''}" data-action="pp-autosettle-open-day" data-val="${dIdx}">
                          ${WEEKDAY_KO[dIdx]}요일${dIdx === endDay ? ' (마감일)' : ''}
                        </button>
                      `
                    )
                    .join('')}
                </div>
                <div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center; margin-bottom:8px;">
                  ${[
                    ['15:00', '오후 3시'],
                    ['17:00', '오후 5시 (기본)'],
                    ['18:00', '오후 6시'],
                    ['09:00', '오전 9시'],
                  ]
                    .map(
                      ([t, lbl]) => `
                        <button type="button" class="chip ${openTime === t ? 'active' : ''}" data-action="pp-autosettle-open-time" data-val="${t}">
                          ${lbl}
                        </button>
                      `
                    )
                    .join('')}
                  <input type="time" class="input tabular" style="max-width:142px;" value="${escapeHtml(openTime)}" data-pp-autosettle="open_time" aria-label="정산 요청 오픈 시각" />
                </div>
                <label class="praise-toggle-row">
                  <input type="checkbox" ${cfg.praise_settle_holiday_early_open !== false ? 'checked' : ''} data-pp-autosettle="holiday_early" />
                  <span>등록된 휴일·방학 날에는 오픈 요일 전이라도 당일 조기 정산 요청 허용</span>
                </label>
              </div>

              <div class="praise-field">
                <label class="praise-label">3. 주간 자동 정산 요청 시각 설정 (${WEEKDAY_KO[endDay]}요일 마감일 미요청 시)</label>
                <label class="praise-toggle-row" style="margin-bottom:8px;">
                  <input type="checkbox" ${cfg.praise_auto_settle_enabled ? 'checked' : ''} data-pp-autosettle="enabled" />
                  <span>마감일(${WEEKDAY_KO[endDay]}요일) 지정 시각까지 요청하지 않은 승인 완료 항목을 자동으로 정산 요청</span>
                </label>
                <div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center;">
                  ${[
                    ['17:00', '오후 5시 (기본)'],
                    ['18:00', '오후 6시'],
                    ['20:00', '오후 8시'],
                    ['09:00', '오전 9시'],
                  ]
                    .map(
                      ([t, lbl]) => `
                        <button type="button" class="chip ${autoTime === t ? 'active' : ''}" data-action="pp-autosettle-time" data-val="${t}" ${cfg.praise_auto_settle_enabled ? '' : 'disabled'}>
                          ${lbl}
                        </button>
                      `
                    )
                    .join('')}
                  <input type="time" class="input tabular" style="max-width:142px;" value="${escapeHtml(autoTime)}" data-pp-autosettle="time" aria-label="자동 정산 요청 시각" ${cfg.praise_auto_settle_enabled ? '' : 'disabled'} />
                </div>
                <p class="helper-text" style="margin:6px 0 0;">
                  부모가 아직 확인하지 않은 승인 대기 항목은 강제 승인되지 않고 다음 정산으로 안전하게 남으며, 시간 보너스·벌칙은 다음 게임 주간 반영으로 자동 요청됩니다.
                </p>
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="pp-close-modal">취소</button>
              <button type="button" class="btn btn-primary" data-action="pp-save-auto-settle" ${state.busy ? 'disabled' : ''}>주기 · 시각 저장</button>
            </div>
          </div>
        </div>
      `;
    }

    return '';
  }

  function handleInput(e) {
    const pField = e.target.dataset.praiseInput;
    if (pField && state.itemDraft) {
      const raw = Number(e.target.value);
      if (raw < 0) showToast('음수(-) 값은 입력할 수 없어 0으로 보정했습니다.', true);
      const val = clampNonNegInt(raw, 0);
      state.itemDraft[pField] = val;
      if (raw < 0) e.target.value = String(val);
      return true;
    }
    const iField = e.target.dataset.ppItem;
    if (iField && state.itemDraft) {
      if (iField === 'cycle') {
        const nextCycle = e.target.value;
        state.itemDraft.cycle = nextCycle;
        if (nextCycle === 'weekly') {
          state.itemDraft.target_count = Math.min(7, Math.max(1, Number(state.itemDraft.target_count || 1)));
        } else if (nextCycle === 'monthly') {
          state.itemDraft.target_count = Math.min(31, Math.max(1, Number(state.itemDraft.target_count || 1)));
        } else {
          state.itemDraft.target_count = 1;
        }
        getRender()();
      } else if (iField === 'target_count') {
        const max = state.itemDraft.cycle === 'weekly' ? 7 : 31;
        state.itemDraft.target_count = Math.min(max, Math.max(1, Number(e.target.value) || 1));
      } else {
        state.itemDraft[iField] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
      }
      return true;
    }
    if (e.target.id === 'pp-reject-reason') {
      state.rejectDraft.reason = e.target.value;
      return true;
    }
    const eField = e.target.dataset.ppEntry;
    if (eField && state.entryDraft) {
      state.entryDraft[eField] = eField === 'amount' ? clampNonNegInt(e.target.value, 0) : e.target.value;
      return true;
    }
    const rField = e.target.dataset.ppRule;
    if (rField && state.ruleDraft) {
      state.ruleDraft[rField] = ['amount', 'pay_day'].includes(rField) ? Number(e.target.value) : e.target.value;
      if (rField === 'cycle') getRender()();
      return true;
    }
    const sField = e.target.dataset.ppSettle;
    if (sField && state.settleModalDraft) {
      if (sField === 'includeRegular') {
        state.settleModalDraft.includeRegular = Boolean(e.target.checked);
        getRender()();
      }
      return true;
    }
    if (e.target.dataset.ppSelReg != null && state.settleModalDraft) {
      const id = Number(e.target.dataset.ppSelReg);
      const next = new Set(Array.isArray(state.settleModalDraft.selectedRegularIds) ? state.settleModalDraft.selectedRegularIds.map(Number) : []);
      if (e.target.checked) next.add(id);
      else next.delete(id);
      state.settleModalDraft.selectedRegularIds = Array.from(next);
      state.settleModalDraft.tossOpened = false;
      getRender()();
      return true;
    }
    if (e.target.dataset.ppSelMoney != null && state.settleModalDraft) {
      const id = Number(e.target.dataset.ppSelMoney);
      const next = new Set(Array.isArray(state.settleModalDraft.selectedMoneyCheckIds) ? state.settleModalDraft.selectedMoneyCheckIds.map(Number) : []);
      if (e.target.checked) next.add(id);
      else next.delete(id);
      state.settleModalDraft.selectedMoneyCheckIds = Array.from(next);
      state.settleModalDraft.tossOpened = false;
      getRender()();
      return true;
    }
    if (e.target.dataset.ppSelTime != null && state.settleModalDraft) {
      const id = Number(e.target.dataset.ppSelTime);
      const next = new Set(Array.isArray(state.settleModalDraft.selectedTimeCheckIds) ? state.settleModalDraft.selectedTimeCheckIds.map(Number) : []);
      if (e.target.checked) next.add(id);
      else next.delete(id);
      state.settleModalDraft.selectedTimeCheckIds = Array.from(next);
      getRender()();
      return true;
    }
    const accField = e.target.dataset.ppAcc;
    if (accField && state.accountDraft) {
      if (accField === 'bank_select') {
        state.accountDraft.bank_select = e.target.value;
        if (e.target.value && e.target.value !== '__custom__') {
          state.accountDraft.bank_name = e.target.value;
        } else if (e.target.value === '__custom__') {
          state.accountDraft.bank_name = '';
        }
        getRender()();
      } else if (accField === 'is_default') {
        state.accountDraft.is_default = Boolean(e.target.checked);
      } else {
        state.accountDraft[accField] = e.target.value;
      }
      return true;
    }
    const autoField = e.target.dataset.ppAutosettle;
    if (autoField && state.autoSettleDraft) {
      if (autoField === 'enabled') {
        state.autoSettleDraft.praise_auto_settle_enabled = Boolean(e.target.checked);
        getRender()();
      } else if (autoField === 'holiday_early') {
        state.autoSettleDraft.praise_settle_holiday_early_open = Boolean(e.target.checked);
        getRender()();
      } else if (autoField === 'open_time') {
        state.autoSettleDraft.praise_settle_open_time_hhmm = e.target.value;
      } else if (autoField === 'time') {
        state.autoSettleDraft.praise_auto_settle_time_hhmm = e.target.value;
      }
      return true;
    }
    const hField = e.target.dataset.ppHist;
    if (hField) {
      if (hField === 'from') state.historyFrom = e.target.value;
      else if (hField === 'to') state.historyTo = e.target.value;
      else if (hField === 'child') {
        state.historyChildFilter = e.target.value;
        if (state.historyViewMode === 'calendar') loadTabData('history');
      } else if (hField === 'settlement') state.historySettlementFilter = e.target.value;
      else if (hField === 'q') state.historyQuery = e.target.value;
      return true;
    }
    if (e.target.dataset.ppAllow === 'month') {
      state.allowanceMonth = e.target.value;
      loadTabData('allowance');
      return true;
    }
    const aField = e.target.dataset.ppAudit;
    if (aField) {
      if (aField === 'source') state.auditSourceFilter = e.target.value;
      if (aField === 'q') state.auditQuery = e.target.value;
      return true;
    }
    return false;
  }

  let persistentXlsxInput = null;

  async function handleXlsxFile(file) {
    if (!file) return;
    showToast(`엑셀 파일(${file.name})을 확인하는 중...`);
    try {
      const ab = await file.arrayBuffer();
      const res = await fetch('/api/parent/praise/items/import/preview', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
        body: ab,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `엑셀 미리보기 실패 (HTTP ${res.status})`);
      state.excelPreview = json;
      state.modal = { type: 'excel_preview' };
      getRender()();
    } catch (err) {
      showToast(err.message || '엑셀 파일을 읽지 못했습니다.', true);
    }
  }

  async function handleChange(e) {
    if (e.target.id === 'pp-xlsx-input') {
      const file = e.target.files?.[0];
      e.target.value = '';
      await handleXlsxFile(file);
      return true;
    }
    if (e.target.dataset.ppXlsxArchAll === '1' && state.excelPreview?.rows) {
      const checked = Boolean(e.target.checked);
      for (const r of state.excelPreview.rows) {
        if (r.mode === 'archive') r.selected = checked;
      }
      getRender()();
      return true;
    }
    if (e.target.dataset.ppXlsxArchIdx != null && state.excelPreview?.rows) {
      const idx = Number(e.target.dataset.ppXlsxArchIdx);
      const row = state.excelPreview.rows[idx];
      if (row && row.mode === 'archive') {
        row.selected = Boolean(e.target.checked);
        getRender()();
      }
      return true;
    }
    if (e.target.dataset.ppDirect === 'date') {
      const v = String(e.target.value || '').trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
        state.directCheckDate = v;
        await loadTabData('inbox');
      }
      return true;
    }
    return handleInput(e);
  }

  async function handleClick(btn, e) {
    if (await calCtrl.handleClick(btn, mountedRootEl)) return true;
    const act = btn.dataset.action || '';
    if (!act.startsWith('pp-')) return false;
    if (act === 'pp-close-modal-bg' && e.target !== btn) return true;

    if (act === 'pp-close-modal' || act === 'pp-close-modal-bg') {
      state.modal = null;
      getRender()();
      return true;
    }
    if (act === 'pp-subtab') {
      const valid = ['inbox', 'items', 'history', 'allowance'];
      state.subTab = valid.includes(btn.dataset.val) ? btn.dataset.val : 'inbox';
      saveNavPref('ktm_parent_praise_subtab', state.subTab);
      state.focusCardId = null;
      await loadTabData(state.subTab);
      return true;
    }
    if (act === 'pp-inbox-mode') {
      state.inboxMode = btn.dataset.val === 'check' ? 'check' : 'requests';
      saveNavPref('ktm_parent_praise_inbox_mode', state.inboxMode);
      state.focusCardId = null;
      getRender()();
      return true;
    }
    if (act === 'pp-direct-child') {
      state.directCheckChildId = Number(btn.dataset.val);
      getRender()();
      return true;
    }
    if (act === 'pp-direct-today') {
      state.directCheckDate = getTodayKstDateStr();
      await loadTabData('inbox');
      return true;
    }
    if (act === 'pp-inbox-filter') {
      state.inboxFilter = btn.dataset.val || 'all';
      state.focusCardId = null;
      getRender()();
      return true;
    }
    if (act === 'pp-item-filter') {
      state.itemChildFilter = btn.dataset.val;
      getRender()();
      return true;
    }
    if (act === 'pp-toggle-inactive') {
      state.showInactiveItems = !state.showInactiveItems;
      getRender()();
      return true;
    }
    if (act === 'pp-open-add-item') {
      state.itemDraft = defaultItemDraft();
      state.modal = { type: 'item' };
      getRender()();
      return true;
    }
    if (act === 'pp-edit-item') {
      const exist = state.items.find((x) => x.id === Number(btn.dataset.id));
      if (!exist) return true;
      state.itemDraft = defaultItemDraft(exist);
      state.modal = { type: 'item' };
      getRender()();
      return true;
    }
    if (act === 'pp-step-item') {
      const f = btn.dataset.field;
      state.itemDraft[f] = Math.max(0, Number(state.itemDraft[f] || 0) + Number(btn.dataset.delta));
      getRender()();
      return true;
    }
    if (act === 'pp-toggle-item-remind') {
      if (!state.itemDraft) return true;
      state.itemDraft.remind_enabled = !state.itemDraft.remind_enabled;
      if (state.itemDraft.remind_enabled && !state.itemDraft.remind_time_hhmm) {
        state.itemDraft.remind_time_hhmm = '19:00';
      }
      if (!Array.isArray(state.itemDraft.remind_days) || state.itemDraft.remind_days.length === 0) {
        state.itemDraft.remind_days = [0, 1, 2, 3, 4, 5, 6];
      }
      getRender()();
      return true;
    }
    if (act === 'pp-remind-target') {
      if (!state.itemDraft) return true;
      const val = btn.dataset.val;
      if (['child', 'parent', 'both'].includes(val)) {
        state.itemDraft.remind_target = val;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-remind-preset') {
      if (!state.itemDraft) return true;
      const p = btn.dataset.preset;
      state.itemDraft.remind_days =
        p === 'weekday' ? [1, 2, 3, 4, 5] : p === 'weekend' ? [0, 6] : [0, 1, 2, 3, 4, 5, 6];
      getRender()();
      return true;
    }
    if (act === 'pp-remind-day') {
      if (!state.itemDraft) return true;
      const day = Number(btn.dataset.day);
      const curDays = Array.isArray(state.itemDraft.remind_days)
        ? [...state.itemDraft.remind_days]
        : parseRemindDaysCsv(state.itemDraft.remind_days);
      if (curDays.includes(day)) {
        if (curDays.length <= 1) {
          showToast('최소 1개 이상의 알림 요일을 선택해 주세요.', true);
          return true;
        }
        state.itemDraft.remind_days = curDays.filter((x) => x !== day);
      } else {
        state.itemDraft.remind_days = [...curDays, day].sort((a, b) => a - b);
      }
      getRender()();
      return true;
    }
    if (act === 'pp-save-item') {
      if (state.busy || !state.itemDraft) return true;
      const d = state.itemDraft;
      if (!d.title.trim()) { showToast('항목명을 입력해 주세요.', true); return true; }
      if (d.remind_enabled && !String(d.remind_time_hhmm || '').trim()) {
        showToast('알림 시각을 입력해 주세요.', true);
        return true;
      }
      state.busy = true;
      try {
        const payload = {
          child_id: d.child_id === 'all' ? null : Number(d.child_id),
          category: d.category || '생활',
          title: d.title.trim(),
          description: d.description,
          bonus_amount: clampNonNegInt(d.bonus_amount, 0),
          bonus_minutes: clampNonNegInt(d.bonus_minutes, 0),
          penalty_amount: clampNonNegInt(d.penalty_amount, 0),
          penalty_minutes: clampNonNegInt(d.penalty_minutes, 0),
          cycle: d.cycle,
          target_count: d.cycle === 'weekly' || d.cycle === 'monthly' ? Math.max(1, Number(d.target_count || 1)) : 1,
          start_date: d.start_date,
          end_date: d.end_date || null,
          requires_parent_confirm: Boolean(d.requires_parent_confirm),
          remind_enabled: Boolean(d.remind_enabled),
          remind_time_hhmm: d.remind_enabled ? String(d.remind_time_hhmm || '').trim() : String(d.remind_time_hhmm || '').trim(),
          remind_days: Array.isArray(d.remind_days) ? d.remind_days.join(',') : String(d.remind_days || '0,1,2,3,4,5,6'),
          remind_target: d.remind_target || 'child',
        };
        if (state.modal?.type === 'approve_item_req' && d.requestId) {
          await apiFetch(`/api/parent/praise/item-requests/${d.requestId}/review`, {
            method: 'POST',
            body: { decision: 'approve', overrides: payload },
          });
          showToast('조건 수정 후 승인·등록했습니다.');
        } else if (d.id) {
          await apiFetch(`/api/parent/praise/items/${d.id}`, { method: 'PUT', body: payload });
          showToast('항목을 수정했습니다 (변경 이력 저장됨).');
        } else {
          await apiFetch('/api/parent/praise/items', { method: 'POST', body: payload });
          showToast('새 칭찬·벌금 항목을 등록했습니다.');
        }
        state.modal = null;
        await onReloadOverview?.();
        await loadTabData(state.subTab);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-archive-item') {
      try {
        await apiFetch(`/api/parent/praise/items/${btn.dataset.id}`, { method: 'DELETE' });
        showToast('항목을 보관(비활성화)했습니다.');
        await loadTabData('items');
      } catch (err) {
        showToast(err.message, true);
      }
      return true;
    }
    if (act === 'pp-restore-item') {
      try {
        await apiFetch(`/api/parent/praise/items/${btn.dataset.id}/restore`, { method: 'POST', body: {} });
        showToast('항목을 복원했습니다.');
        await loadTabData('items');
      } catch (err) {
        showToast(err.message, true);
      }
      return true;
    }
    if (act === 'pp-export-xlsx') {
      try {
        const res = await fetch('/api/parent/praise/items/export.xlsx', { credentials: 'same-origin' });
        if (!res.ok) throw new Error('엑셀 다운로드 실패');
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `praise-items-${getTodayKstDateStr()}.xlsx`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        showToast('현재 항목 엑셀(.xlsx)을 다운로드했습니다.');
      } catch (err) {
        showToast(err.message, true);
      }
      return true;
    }
    if (act === 'pp-trigger-import') {
      const inp = persistentXlsxInput || document.getElementById('pp-xlsx-input');
      if (inp) {
        inp.value = '';
        inp.click();
      }
      return true;
    }
    if (act === 'pp-commit-xlsx') {
      if (state.busy || !state.excelPreview?.rows) return true;
      state.busy = true;
      try {
        const res = await apiFetch('/api/parent/praise/items/import/commit', {
          method: 'POST',
          body: { rows: state.excelPreview.rows },
        });
        state.modal = null;
        state.excelPreview = null;
        const parts = [`신규 ${res.created || 0}건`, `수정 ${res.updated || 0}건`];
        if (res.archived > 0) parts.push(`보관 ${res.archived}건`);
        if (res.skipped > 0) parts.push(`유지 ${res.skipped}건`);
        showToast(`엑셀 반영 완료: ${parts.join(' · ')}`);
        await loadTabData('items');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-approve-item-req') {
      try {
        await apiFetch(`/api/parent/praise/item-requests/${btn.dataset.id}/review`, {
          method: 'POST',
          body: { decision: 'approve' },
        });
        showToast('항목 요청을 승인했습니다.');
        await onReloadOverview?.();
        await loadTabData('inbox');
      } catch (err) {
        showToast(err.message, true);
      }
      return true;
    }
    if (act === 'pp-edit-approve-req') {
      const req = (state.inbox?.item_requests || []).find((r) => r.id === Number(btn.dataset.id));
      if (!req) return true;
      state.itemDraft = defaultItemDraft(null, req);
      state.modal = { type: 'approve_item_req' };
      getRender()();
      return true;
    }
    if (act === 'pp-toggle-recent') {
      e.preventDefault();
      state.recentSettledOpen = !state.recentSettledOpen;
      getRender()();
      return true;
    }
    if (act === 'pp-open-settle-modal') {
      const mode = btn.dataset.mode || 'manual';
      const inbox = state.inbox || {};
      let draft = null;

      if (mode === 'manual') {
        const childId = Number(btn.dataset.childId);
        const c = (inbox.manual_settle_candidates || []).find((row) => Number(row.child_id) === childId);
        if (!c) return true;
        const regularItems = Array.isArray(c.regular_items) ? c.regular_items : [];
        const moneyItems = Array.isArray(c.money_check_items) ? c.money_check_items : [];
        const timeItems = Array.isArray(c.time_check_items) ? c.time_check_items : [];
        const praiseNet =
          Number(c.unsettled_net_amount || 0) +
          Number(c.requested_settlement_net || 0) +
          Number(c.pending_check_money_net || 0);
        const timeBonus =
          Number(c.unapplied_bonus_minutes || 0) +
          Number(c.requested_time_bonus_minutes || 0) +
          Number(c.pending_check_bonus_minutes || 0);
        const timePenalty =
          Number(c.unapplied_penalty_minutes || 0) +
          Number(c.requested_time_penalty_minutes || 0) +
          Number(c.pending_check_penalty_minutes || 0);
        const timeNet = timeBonus - timePenalty;
        const hasTime =
          timeItems.length > 0 ||
          Number(c.unapplied_time_count || 0) > 0 ||
          Number(c.requested_time_count || 0) > 0 ||
          Number(c.pending_check_time_count || 0) > 0;
        const childAccs = getAccountsForChild(childId);
        draft = {
          mode: 'manual',
          childId,
          childName: c.child_name,
          settlementId: null,
          entryId: null,
          entryTitle: '',
          pendingCheckCount: Number(c.pending_check_count || 0),
          praiseNetAmount: praiseNet,
          pendingRegularAmount: Number(c.pending_regular_amount || 0),
          isRegularOnly:
            Number(c.pending_regular_amount || 0) > 0 &&
            Number(c.unsettled_check_count || 0) === 0 &&
            Number(c.pending_check_count || 0) === 0 &&
            Number(c.requested_settlement_net || 0) === 0,
          includeRegular: Number(c.pending_regular_amount || 0) > 0,
          regularItems,
          moneyItems,
          timeItems,
          selectedRegularIds: regularItems.map((r) => Number(r.id)),
          selectedMoneyCheckIds: moneyItems.map((it) => Number(it.id)),
          selectedTimeCheckIds: timeItems.map((t) => Number(t.id)),
          timeNetMinutes: timeNet,
          timeBonusMinutes: timeBonus,
          timePenaltyMinutes: timePenalty,
          hasTime,
          timeApplyMode: hasTime ? 'current' : 'skip',
          selectedAccountId: childAccs[0]?.id ?? null,
          showQr: !isMobileDevice(),
          tossOpened: false,
        };
      } else if (mode === 'settlement') {
        const sid = Number(btn.dataset.id);
        const s = (inbox.money_settlements || []).find((row) => Number(row.id) === sid);
        if (!s) return true;
        const regularItems = Array.isArray(s.regular_items) ? s.regular_items : [];
        const moneyItems = Array.isArray(s.money_check_items) ? s.money_check_items : [];
        const timeItems = Array.isArray(s.time_check_items) ? s.time_check_items : [];
        const preSelectedMoneyIds = moneyItems
          .filter((it) => Number(it.money_settlement_id) === sid)
          .map((it) => Number(it.id));
        const pendingReg = Number(s.pending_regular_amount || 0);
        const isRegularOnly = Number(s.item_count || 0) === 0 && pendingReg > 0;
        const timeBonus =
          Number(s.unapplied_bonus_minutes || 0) + Number(s.requested_time_bonus_minutes || 0);
        const timePenalty =
          Number(s.unapplied_penalty_minutes || 0) + Number(s.requested_time_penalty_minutes || 0);
        const timeNet = timeBonus - timePenalty;
        const hasTime =
          timeItems.length > 0 ||
          Number(s.unapplied_time_count || 0) > 0 ||
          Number(s.requested_time_count || 0) > 0;
        const childAccs = getAccountsForChild(s.child_id);
        draft = {
          mode: 'settlement',
          childId: s.child_id,
          childName: s.child_name,
          settlementId: s.id,
          entryId: null,
          entryTitle: '',
          pendingCheckCount: 0,
          praiseNetAmount: Number(s.net_amount || 0),
          pendingRegularAmount: pendingReg,
          isRegularOnly,
          includeRegular: pendingReg > 0,
          regularItems,
          moneyItems,
          timeItems,
          selectedRegularIds: regularItems.map((r) => Number(r.id)),
          selectedMoneyCheckIds: preSelectedMoneyIds.length > 0 ? preSelectedMoneyIds : moneyItems.map((it) => Number(it.id)),
          selectedTimeCheckIds: timeItems.map((t) => Number(t.id)),
          timeNetMinutes: timeNet,
          timeBonusMinutes: timeBonus,
          timePenaltyMinutes: timePenalty,
          hasTime,
          timeApplyMode: hasTime ? 'current' : 'skip',
          selectedAccountId: childAccs[0]?.id ?? null,
          showQr: !isMobileDevice(),
          tossOpened: false,
        };
      } else if (mode === 'regular_entry') {
        const eid = Number(btn.dataset.id);
        const entry =
          (inbox.pending_regular_entries || []).find((row) => Number(row.id) === eid) ||
          (state.allowance?.entries || []).find((row) => Number(row.id) === eid);
        if (!entry) return true;
        const childAccs = getAccountsForChild(entry.child_id);
        draft = {
          mode: 'regular_entry',
          childId: entry.child_id,
          childName: entry.child_name,
          settlementId: null,
          entryId: entry.id,
          entryTitle: entry.title || '정기 용돈',
          pendingCheckCount: 0,
          praiseNetAmount: 0,
          pendingRegularAmount: Number(entry.amount || 0),
          isRegularOnly: true,
          includeRegular: true,
          regularItems: [],
          moneyItems: [],
          timeItems: [],
          selectedRegularIds: [],
          selectedMoneyCheckIds: [],
          selectedTimeCheckIds: [],
          timeNetMinutes: 0,
          timeBonusMinutes: 0,
          timePenaltyMinutes: 0,
          hasTime: false,
          timeApplyMode: 'skip',
          selectedAccountId: childAccs[0]?.id ?? null,
          showQr: !isMobileDevice(),
          tossOpened: false,
        };
      }

      if (draft) {
        state.settleModalDraft = draft;
        state.modal = { type: 'settle_modal' };
        getRender()();
      }
      return true;
    }
    if (act === 'pp-settle-toggle-all-money' && state.settleModalDraft) {
      const d = state.settleModalDraft;
      const allIds = (d.moneyItems || []).map((it) => Number(it.id));
      const curCount = (d.selectedMoneyCheckIds || []).length;
      d.selectedMoneyCheckIds = curCount === allIds.length ? [] : allIds;
      d.tossOpened = false;
      getRender()();
      return true;
    }
    if (act === 'pp-settle-toggle-all-time' && state.settleModalDraft) {
      const d = state.settleModalDraft;
      const allIds = (d.timeItems || []).map((t) => Number(t.id));
      const curCount = (d.selectedTimeCheckIds || []).length;
      d.selectedTimeCheckIds = curCount === allIds.length ? [] : allIds;
      getRender()();
      return true;
    }
    if (act === 'pp-settle-time-mode' && state.settleModalDraft) {
      state.settleModalDraft.timeApplyMode = btn.dataset.val || 'current';
      getRender()();
      return true;
    }
    if (act === 'pp-settle-pick-account' && state.settleModalDraft) {
      state.settleModalDraft.selectedAccountId = Number(btn.dataset.id);
      state.settleModalDraft.tossOpened = false;
      getRender()();
      return true;
    }
    if (act === 'pp-toggle-qr' && state.settleModalDraft) {
      state.settleModalDraft.showQr = !state.settleModalDraft.showQr;
      getRender()();
      return true;
    }
    if (act === 'pp-launch-toss' && state.settleModalDraft) {
      // Allow native <a href="supertoss://send?..."> navigation to proceed cleanly before re-rendering
      state.settleModalDraft.tossOpened = true;
      setTimeout(() => {
        if (state.modal?.type === 'settle_modal') getRender()();
      }, 250);
      return true;
    }
    if (act === 'pp-copy-account' || act === 'pp-copy-amount') {
      const val = String(btn.dataset.val || '');
      if (val) {
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(val);
          } else {
            const ta = document.createElement('textarea');
            ta.value = val;
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
          }
          showToast(act === 'pp-copy-account' ? `계좌를 복사했습니다 (${val}).` : `송금 금액(${Number(val).toLocaleString('ko-KR')}원)을 복사했습니다.`);
        } catch {
          showToast('클립보드 복사에 실패했습니다.', true);
        }
      }
      return true;
    }
    if (act === 'pp-confirm-settle-modal' && state.settleModalDraft) {
      if (state.busy) return true;
      const d = state.settleModalDraft;
      const hasSelectable =
        Array.isArray(d.regularItems) && (d.regularItems.length > 0 || (d.moneyItems || []).length > 0 || (d.timeItems || []).length > 0);
      const applyTime = Boolean(
        d.hasTime &&
          d.timeApplyMode !== 'skip' &&
          (!Array.isArray(d.timeItems) || d.timeItems.length === 0 || (d.selectedTimeCheckIds || []).length > 0)
      );
      const timeTargetWeek = applyTime ? d.timeApplyMode : null;
      state.busy = true;
      try {
        const parts = [];
        if (d.mode === 'manual' || (d.mode === 'settlement' && hasSelectable)) {
          const payload = {
            child_id: d.childId,
            settle_now: true,
            settle_regular: d.regularItems?.length > 0 ? d.selectedRegularIds.length > 0 : d.includeRegular,
            include_time: applyTime,
            time_target_week: timeTargetWeek,
          };
          if (hasSelectable) {
            payload.selected_money_check_ids = d.selectedMoneyCheckIds || [];
            payload.selected_regular_ids = d.selectedRegularIds || [];
            payload.selected_time_check_ids = applyTime ? d.selectedTimeCheckIds || [] : [];
          }
          const res = await apiFetch('/api/parent/praise/settlements/execute', {
            method: 'POST',
            body: payload,
          });
          if (res.partial) parts.push('일부 정산');
          if (res.approved_count > 0) parts.push(`자동 승인 ${res.approved_count}건`);
          if (res.settled_settlements?.length > 0) parts.push(`칭찬 정산 ${res.settled_settlements.length}건`);
          if (res.settled_regular_count > 0) parts.push(`정기 용돈 ${res.settled_regular_count}건`);
          if (res.settled_time_requests?.length > 0) {
            parts.push(`시간 ${formatMinSigned(res.applied_time_minutes)}`);
          }
        } else if (d.mode === 'settlement') {
          const res = await apiFetch(`/api/parent/praise/settlements/${d.settlementId}/review`, {
            method: 'POST',
            body: {
              decision: 'approve',
              settle_pending_regular: d.includeRegular,
              apply_time: applyTime,
              time_target_week: timeTargetWeek,
            },
          });
          parts.push(d.includeRegular && d.pendingRegularAmount > 0 ? '정기용돈 포함 정산' : '용돈 정산');
          if (res.settled_time_requests?.length > 0) {
            parts.push(`시간 ${formatMinSigned(res.applied_time_minutes)}`);
          }
        } else if (d.mode === 'regular_entry') {
          await apiFetch(`/api/parent/allowance/entries/${d.entryId}/settle`, { method: 'POST', body: {} });
          parts.push('정기 용돈 지급');
        }
        state.modal = null;
        state.settleModalDraft = null;
        state.recentSettledOpen = true;
        showToast(`정산 완료 (${parts.join(' · ') || '처리됨'}).`);
        await onReloadOverview?.();
        await loadTabData(state.subTab);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-open-account') {
      const editId = btn.dataset.id ? Number(btn.dataset.id) : null;
      const fromSettle = btn.dataset.fromSettle === '1';
      const existing = editId ? (state.bankAccounts || []).find((a) => Number(a.id) === editId) : null;
      const firstChild = getChildren()[0];
      const targetChildId = existing
        ? existing.child_id
        : btn.dataset.childId
          ? Number(btn.dataset.childId)
          : firstChild?.id || '';
      const bankName = existing ? existing.bank_name : '';
      const isKnownBank = !bankName || BANK_OPTIONS.includes(bankName);
      state.accountDraft = {
        id: existing ? existing.id : null,
        child_id: String(targetChildId),
        lockChild: Boolean(fromSettle),
        returnToSettleModal: Boolean(fromSettle),
        account_type: existing ? existing.account_type : 'youth_card',
        label: existing ? existing.label : '유스카드',
        bank_select: existing ? (isKnownBank ? bankName : '__custom__') : '',
        bank_name: bankName,
        account_number: existing ? existing.account_number : '',
        is_default: existing ? Boolean(existing.is_default) : getAccountsForChild(targetChildId).length === 0,
      };
      state.modal = { type: 'account_form' };
      getRender()();
      return true;
    }
    if (act === 'pp-close-account-modal') {
      const backToSettle = Boolean(state.accountDraft?.returnToSettleModal && state.settleModalDraft);
      state.accountDraft = null;
      state.modal = backToSettle ? { type: 'settle_modal' } : null;
      getRender()();
      return true;
    }
    if (act === 'pp-acc-type' && state.accountDraft) {
      const nextType = btn.dataset.val || 'youth_card';
      const prevDefaults = ['유스카드', '아이통장', '일반계좌', ''];
      state.accountDraft.account_type = nextType;
      const meta = ACCOUNT_TYPE_OPTIONS.find((o) => o.value === nextType);
      if (meta && prevDefaults.includes(String(state.accountDraft.label || '').trim())) {
        state.accountDraft.label = meta.shortLabel;
      }
      if (nextType === 'kids_account') {
        state.accountDraft.bank_select = '토스뱅크';
        state.accountDraft.bank_name = '토스뱅크';
      }
      getRender()();
      return true;
    }
    if (act === 'pp-save-account' && state.accountDraft) {
      if (state.busy) return true;
      const d = state.accountDraft;
      const resolvedBank = d.bank_select && d.bank_select !== '__custom__' ? d.bank_select : d.bank_name;
      if (!String(resolvedBank || '').trim()) {
        showToast('은행을 선택하거나 입력해 주세요.', true);
        return true;
      }
      if (cleanAccountDigits(d.account_number).length < 6) {
        showToast('계좌번호를 숫자 6자리 이상 입력해 주세요.', true);
        return true;
      }
      state.busy = true;
      try {
        const payload = {
          child_id: Number(d.child_id),
          account_type: d.account_type,
          label: String(d.label || '').trim(),
          bank_name: String(resolvedBank).trim(),
          account_number: String(d.account_number || '').trim(),
          is_default: Boolean(d.is_default),
        };
        const res = d.id
          ? await apiFetch(`/api/parent/praise/bank-accounts/${d.id}`, { method: 'PUT', body: payload })
          : await apiFetch('/api/parent/praise/bank-accounts', { method: 'POST', body: payload });
        if (Array.isArray(res.accounts)) state.bankAccounts = res.accounts;
        const returnToSettle = Boolean(d.returnToSettleModal && state.settleModalDraft);
        if (returnToSettle && res.account?.id) {
          state.settleModalDraft.selectedAccountId = res.account.id;
        }
        state.accountDraft = null;
        state.modal = returnToSettle ? { type: 'settle_modal' } : null;
        showToast(d.id ? '송금 계좌를 수정했습니다.' : '송금 계좌를 등록했습니다.');
        await loadTabData(state.subTab, false);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-default-account') {
      if (state.busy) return true;
      state.busy = true;
      try {
        const res = await apiFetch(`/api/parent/praise/bank-accounts/${btn.dataset.id}`, {
          method: 'PUT',
          body: { is_default: true },
        });
        if (Array.isArray(res.accounts)) state.bankAccounts = res.accounts;
        showToast('기본 송금 계좌를 변경했습니다.');
        await loadTabData(state.subTab, false);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-del-account') {
      if (state.busy) return true;
      if (!confirm('이 송금 계좌를 삭제할까요?')) return true;
      state.busy = true;
      try {
        const res = await apiFetch(`/api/parent/praise/bank-accounts/${btn.dataset.id}`, { method: 'DELETE' });
        if (Array.isArray(res.accounts)) state.bankAccounts = res.accounts;
        showToast('송금 계좌를 삭제했습니다.');
        await loadTabData(state.subTab, false);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-open-auto-settle') {
      const cur = getConfiguredCycleSettings();
      state.autoSettleDraft = {
        praise_cycle_end_day: cur.praise_cycle_end_day,
        praise_settle_open_day: cur.praise_settle_open_day,
        praise_settle_open_time_hhmm: cur.praise_settle_open_time_hhmm || '17:00',
        praise_settle_holiday_early_open: cur.praise_settle_holiday_early_open !== false,
        praise_auto_settle_enabled: cur.praise_auto_settle_enabled !== false,
        praise_auto_settle_day: cur.praise_cycle_end_day,
        praise_auto_settle_time_hhmm: cur.praise_auto_settle_time_hhmm || '17:00',
      };
      state.modal = { type: 'auto_settle_modal' };
      getRender()();
      return true;
    }
    if ((act === 'pp-autosettle-end-day' || act === 'pp-autosettle-day') && state.autoSettleDraft) {
      const prevEnd = Number.isInteger(Number(state.autoSettleDraft.praise_cycle_end_day))
        ? ((Number(state.autoSettleDraft.praise_cycle_end_day) % 7) + 7) % 7
        : 0;
      const nextEnd = ((Number(btn.dataset.val) % 7) + 7) % 7;
      const prevOpen = Number.isInteger(Number(state.autoSettleDraft.praise_settle_open_day))
        ? ((Number(state.autoSettleDraft.praise_settle_open_day) % 7) + 7) % 7
        : (prevEnd + 5) % 7;
      const delta = (nextEnd - prevEnd + 7) % 7;
      state.autoSettleDraft.praise_cycle_end_day = nextEnd;
      state.autoSettleDraft.praise_auto_settle_day = nextEnd;
      state.autoSettleDraft.praise_settle_open_day = (prevOpen + delta) % 7;
      getRender()();
      return true;
    }
    if (act === 'pp-autosettle-open-day' && state.autoSettleDraft) {
      state.autoSettleDraft.praise_settle_open_day = ((Number(btn.dataset.val) % 7) + 7) % 7;
      getRender()();
      return true;
    }
    if (act === 'pp-autosettle-open-time' && state.autoSettleDraft) {
      state.autoSettleDraft.praise_settle_open_time_hhmm = btn.dataset.val || '17:00';
      getRender()();
      return true;
    }
    if (act === 'pp-autosettle-time' && state.autoSettleDraft) {
      state.autoSettleDraft.praise_auto_settle_time_hhmm = btn.dataset.val || '17:00';
      getRender()();
      return true;
    }
    if (act === 'pp-save-auto-settle' && state.autoSettleDraft) {
      if (state.busy) return true;
      state.busy = true;
      try {
        const res = await apiFetch('/api/parent/praise/auto-settle-settings', {
          method: 'PUT',
          body: state.autoSettleDraft,
        });
        if (res.auto_settle_settings) state.autoSettleSettings = res.auto_settle_settings;
        const saved = res.auto_settle_settings || state.autoSettleDraft;
        const endIdx = Number.isInteger(Number(saved.praise_cycle_end_day))
          ? Number(saved.praise_cycle_end_day)
          : Number(saved.praise_auto_settle_day || 0);
        const startKo = WEEKDAY_KO[(endIdx + 1) % 7] || '월';
        const endKo = WEEKDAY_KO[endIdx] || '일';
        const openKo = WEEKDAY_KO[Number(saved.praise_settle_open_day ?? 5)] || '금';
        state.modal = null;
        state.autoSettleDraft = null;
        showToast(
          `${startKo}~${endKo} 주기 저장 완료 · 오픈 ${openKo} ${saved.praise_settle_open_time_hhmm || '17:00'}${
            saved.praise_auto_settle_enabled
              ? ` · 자동요청 ${endKo} ${saved.praise_auto_settle_time_hhmm || '17:00'}`
              : ' · 자동요청 꺼짐'
          }`
        );
        await onReloadOverview?.();
        if (state.initialized) {
          await loadTabData(state.subTab, false);
        }
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-batch-approve-checks') {
      if (state.busy) return true;
      state.busy = true;
      try {
        const rawChild = btn.dataset.childId || 'all';
        const res = await apiFetch('/api/parent/praise/checks/batch-review', {
          method: 'POST',
          body: { child_id: rawChild === 'all' ? 'all' : Number(rawChild) },
        });
        const skipNote =
          Number(res.skipped_quota_count || 0) > 0 ? ` (목표 횟수 초과 ${res.skipped_quota_count}건 제외)` : '';
        showToast(
          Number(res.approved_count || 0) > 0
            ? `달성/벌금 기록 ${res.approved_count}건을 한 번에 승인했습니다${skipNote}.`
            : `승인할 대기 항목이 없습니다${skipNote}.`
        );
        await onReloadOverview?.();
        await loadTabData(state.subTab);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-review-settle') {
      const settleRegular = btn.dataset.settleRegular === '1';
      try {
        await apiFetch(`/api/parent/praise/settlements/${btn.dataset.id}/review`, {
          method: 'POST',
          body: {
            decision: btn.dataset.decision,
            settle_pending_regular: settleRegular,
          },
        });
        if (btn.dataset.decision === 'approve') state.recentSettledOpen = true;
        showToast(
          settleRegular
            ? '정기 용돈과 칭찬 정산을 함께 완료 처리했습니다.'
            : '주간 정산을 승인하고 용돈 원장에 반영했습니다.'
        );
        await onReloadOverview?.();
        await loadTabData('inbox');
      } catch (err) {
        showToast(err.message, true);
      }
      return true;
    }
    if (act === 'pp-undo-settle') {
      if (state.busy) return true;
      state.busy = true;
      try {
        const res = await apiFetch(`/api/parent/praise/settlements/${btn.dataset.id}/undo`, {
          method: 'POST',
          body: { reason: '부모 정산 완료 취소(되돌리기)' },
        });
        const parts = [];
        if (res.reverted_check_count > 0) parts.push(`칭찬 체크 ${res.reverted_check_count}건 미정산 복원`);
        if (res.reverted_regular_count > 0) parts.push(`정기 용돈 ${res.reverted_regular_count}건 미지급 복원`);
        if (res.reverted_time_count > 0) parts.push(`시간 ${formatMinSigned(res.reverted_time_minutes)} 원복`);
        showToast(`정산을 취소했습니다${parts.length ? ` (${parts.join(' · ')})` : ''}.`);
        await onReloadOverview?.();
        await loadTabData(state.subTab);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-undo-time') {
      if (state.busy) return true;
      state.busy = true;
      try {
        const res = await apiFetch(`/api/parent/praise/time-requests/${btn.dataset.id}/undo`, {
          method: 'POST',
          body: { reason: '부모 시간 반영 취소(되돌리기)' },
        });
        showToast(`시간 반영을 취소했습니다${res.reverted_check_count > 0 ? ` (${res.reverted_check_count}건 미반영 복원)` : ''}.`);
        await onReloadOverview?.();
        await loadTabData(state.subTab);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-exec-settle') {
      if (state.busy) return true;
      const settleNow = btn.dataset.settleNow === '1';
      state.busy = true;
      try {
        const res = await apiFetch('/api/parent/praise/settlements/execute', {
          method: 'POST',
          body: {
            child_id: Number(btn.dataset.childId),
            settle_now: settleNow,
          },
        });
        const parts = [];
        if (res.approved_count > 0) parts.push(`자동 승인 ${res.approved_count}건`);
        if (settleNow) {
          state.recentSettledOpen = true;
          if (res.settled_settlements?.length > 0) parts.push(`칭찬 정산 ${res.settled_settlements.length}건`);
          if (res.settled_regular_count > 0) parts.push(`정기 용돈 ${res.settled_regular_count}건`);
          if (res.settled_time_requests?.length > 0) parts.push(`시간 ${formatMinSigned(res.applied_time_minutes)}`);
          showToast(`정산 완료 (${parts.join(' · ') || '처리됨'}).`);
        } else {
          if (res.settlement) parts.push('정산 요청 생성');
          showToast(`자동 처리 완료 (${parts.join(' · ') || '대기 반영'}). 송금 후 정산 완료를 눌러 주세요.`);
        }
        await onReloadOverview?.();
        await loadTabData(state.subTab);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-review-time') {
      try {
        await apiFetch(`/api/parent/praise/time-requests/${btn.dataset.id}/review`, {
          method: 'POST',
          body: { decision: btn.dataset.decision },
        });
        showToast('시간 적용을 승인해 미디어 잔여 시간에 반영했습니다.');
        await onReloadOverview?.();
        await loadTabData('inbox');
      } catch (err) {
        showToast(err.message, true);
      }
      return true;
    }
    if (act === 'pp-review-check') {
      if (state.busy) return true;
      state.busy = true;
      try {
        await apiFetch(`/api/parent/praise/checks/${btn.dataset.id}/review`, {
          method: 'POST',
          body: { decision: btn.dataset.decision },
        });
        showToast('달성/벌금 기록을 승인했습니다.');
        await onReloadOverview?.();
        await loadTabData(state.subTab);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-parent-check') {
      if (state.busy) return true;
      const childId = Number(btn.dataset.childId);
      const itemId = Number(btn.dataset.itemId);
      const checkId = btn.dataset.checkId ? Number(btn.dataset.checkId) : null;
      const checkDate = btn.dataset.date || calCtrl.getSelectedDate();
      const desired = btn.dataset.result;
      const curConfirm = btn.dataset.confirm || '';
      const isAlreadySameActive =
        checkId &&
        btn.classList.contains('is-done') &&
        curConfirm !== 'rejected' &&
        curConfirm !== 'pending';

      state.busy = true;
      try {
        if (isAlreadySameActive) {
          await apiFetch(`/api/parent/praise/checks/${checkId}`, { method: 'DELETE' });
          showToast('체크를 취소했습니다.');
        } else {
          await apiFetch('/api/parent/praise/checks', {
            method: 'POST',
            body: { child_id: childId, item_id: itemId, check_date: checkDate, result: desired },
          });
          showToast(desired === 'achieved' ? '달성(칭찬)으로 처리했습니다.' : '미달성으로 처리했습니다.');
        }
        await onReloadOverview?.();
        await loadTabData(state.subTab);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-del-check') {
      if (state.busy) return true;
      state.busy = true;
      try {
        await apiFetch(`/api/parent/praise/checks/${btn.dataset.id}`, { method: 'DELETE' });
        showToast('체크 기록을 취소했습니다.');
        await onReloadOverview?.();
        await loadTabData(state.subTab);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-open-reject') {
      state.rejectDraft = { kind: btn.dataset.kind, id: Number(btn.dataset.id), reason: '' };
      state.modal = { type: 'reject' };
      getRender()();
      return true;
    }
    if (act === 'pp-confirm-reject') {
      const reason = (document.getElementById('pp-reject-reason')?.value || state.rejectDraft.reason || '').trim();
      if (!reason) { showToast('반려 사유를 반드시 입력해 주세요.', true); return true; }
      const { kind, id } = state.rejectDraft;
      const endpoint =
        kind === 'item_request'
          ? `/api/parent/praise/item-requests/${id}/review`
          : kind === 'settlement'
            ? `/api/parent/praise/settlements/${id}/review`
            : kind === 'time_request'
              ? `/api/parent/praise/time-requests/${id}/review`
              : `/api/parent/praise/checks/${id}/review`;
      try {
        await apiFetch(endpoint, { method: 'POST', body: { decision: 'reject', rejection_reason: reason } });
        state.modal = null;
        showToast('반려 사유와 함께 자녀에게 알렸습니다.');
        await onReloadOverview?.();
        await loadTabData(state.subTab);
      } catch (err) {
        showToast(err.message, true);
      }
      return true;
    }
    if (act === 'pp-search-history') {
      await loadTabData('history');
      return true;
    }
    if (act === 'pp-hist-mode') {
      const valid = ['calendar', 'table', 'audit'];
      state.historyViewMode = valid.includes(btn.dataset.val) ? btn.dataset.val : 'calendar';
      saveNavPref('ktm_parent_praise_history_mode', state.historyViewMode);
      await loadTabData('history');
      return true;
    }
    if (act === 'pp-sum-child') {
      state.summaryChildTabId = Number(btn.dataset.val);
      getRender()();
      return true;
    }
    if (act === 'pp-search-audit') {
      await loadTabData('history');
      return true;
    }
    if (act === 'pp-open-entry') {
      const firstChild = getChildren()[0];
      state.entryDraft = {
        child_id: firstChild ? String(firstChild.id) : '',
        entry_type: btn.dataset.type || 'gift',
        entry_date: getTodayKstDateStr(),
        amount: 5000,
        title: '',
        source_person: '',
      };
      state.modal = { type: 'allowance_entry' };
      getRender()();
      return true;
    }
    if (act === 'pp-save-entry') {
      if (state.busy || !state.entryDraft) return true;
      if (!state.entryDraft.title.trim()) { showToast('내용을 입력해 주세요.', true); return true; }
      state.busy = true;
      try {
        await apiFetch('/api/parent/allowance/entries', {
          method: 'POST',
          body: { ...state.entryDraft, child_id: Number(state.entryDraft.child_id) },
        });
        state.modal = null;
        showToast('용돈/지출 내역을 저장했습니다.');
        await loadTabData('allowance');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-settle-entry') {
      try {
        await apiFetch(`/api/parent/allowance/entries/${btn.dataset.id}/settle`, { method: 'POST', body: {} });
        state.recentSettledOpen = true;
        showToast('정기 용돈을 지급·정산 완료 처리했습니다.');
        await onReloadOverview?.();
        await loadTabData(state.subTab);
      } catch (err) {
        showToast(err.message, true);
      }
      return true;
    }
    if (act === 'pp-unsettle-entry') {
      if (state.busy) return true;
      state.busy = true;
      try {
        await apiFetch(`/api/parent/allowance/entries/${btn.dataset.id}/unsettle`, { method: 'POST', body: {} });
        showToast('정기 용돈 지급 완료를 취소해 미지급 상태로 되돌렸습니다.');
        await onReloadOverview?.();
        await loadTabData(state.subTab);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-open-rule') {
      const firstChild = getChildren()[0];
      state.ruleDraft = {
        child_id: firstChild ? String(firstChild.id) : '',
        title: '주간 정기 용돈',
        amount: 5000,
        cycle: 'weekly',
        pay_day: 0,
        pay_time_hhmm: '09:00',
      };
      state.modal = { type: 'allowance_rule' };
      getRender()();
      return true;
    }
    if (act === 'pp-save-rule') {
      if (state.busy || !state.ruleDraft) return true;
      state.busy = true;
      try {
        await apiFetch('/api/parent/allowance/rules', {
          method: 'POST',
          body: { ...state.ruleDraft, child_id: Number(state.ruleDraft.child_id) },
        });
        state.modal = null;
        showToast('정기 용돈 자동 규칙을 추가했습니다.');
        await loadTabData('allowance');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'pp-toggle-rule') {
      try {
        await apiFetch(`/api/parent/allowance/rules/${btn.dataset.id}`, {
          method: 'PUT',
          body: { is_active: btn.dataset.active === '1' },
        });
        await loadTabData('allowance');
      } catch (err) {
        showToast(err.message, true);
      }
      return true;
    }
    if (act === 'pp-del-rule') {
      try {
        await apiFetch(`/api/parent/allowance/rules/${btn.dataset.id}`, { method: 'DELETE' });
        showToast('규칙을 삭제했습니다.');
        await loadTabData('allowance');
      } catch (err) {
        showToast(err.message, true);
      }
      return true;
    }
    return false;
  }

  function bindRoot(rootEl) {
    mountedRootEl = rootEl;
    const unbindDrag = calCtrl.bindDragEvents(rootEl);

    if (typeof document !== 'undefined' && !persistentXlsxInput) {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.id = 'pp-xlsx-input';
      inp.accept = '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      inp.style.display = 'none';
      const onInputChange = async () => {
        const file = inp.files?.[0];
        inp.value = '';
        await handleXlsxFile(file);
      };
      inp.addEventListener('change', onInputChange);
      document.body.appendChild(inp);
      persistentXlsxInput = inp;

      return () => {
        unbindDrag?.();
        inp.removeEventListener('change', onInputChange);
        inp.remove();
        if (persistentXlsxInput === inp) persistentXlsxInput = null;
      };
    }

    return unbindDrag;
  }

  async function setSubTab(tab) {
    const valid = ['inbox', 'items', 'history', 'allowance'];
    state.subTab = valid.includes(tab) ? tab : 'inbox';
    saveNavPref('ktm_parent_praise_subtab', state.subTab);
    state.focusCardId = null;
    getRender()();
    await loadTabData(state.subTab);
  }

  async function navigateTo({ tab = 'inbox', filter = null, focus = null, date = null, historyMode = null } = {}) {
    if (tab === 'audit') {
      state.subTab = 'history';
      state.historyViewMode = 'audit';
      saveNavPref('ktm_parent_praise_history_mode', state.historyViewMode);
    } else {
      const valid = ['inbox', 'items', 'history', 'allowance'];
      state.subTab = valid.includes(tab) ? tab : 'inbox';
      if (historyMode && ['calendar', 'table', 'audit'].includes(historyMode)) {
        state.historyViewMode = historyMode;
        saveNavPref('ktm_parent_praise_history_mode', state.historyViewMode);
      }
    }
    saveNavPref('ktm_parent_praise_subtab', state.subTab);
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      calCtrl.setSelectedDate(date);
      state.directCheckDate = date;
    }
    if (state.subTab === 'inbox') {
      if (filter || focus) state.inboxMode = 'requests';
      else if (date) state.inboxMode = 'check';
      saveNavPref('ktm_parent_praise_inbox_mode', state.inboxMode);
    }
    state.inboxFilter =
      filter && ['all', 'item_request', 'money_settlement', 'time_request', 'check_confirm'].includes(filter)
        ? filter
        : 'all';
    state.focusCardId = focus || null;
    await loadTabData(state.subTab);
    if (state.focusCardId && mountedRootEl) {
      requestAnimationFrame(() => {
        const el = mountedRootEl?.querySelector(`[data-focus-id="${state.focusCardId}"]`);
        if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    }
  }

  return {
    state,
    bindRoot,
    setSubTab,
    navigateTo,
    loadTabData,
    refreshIfVisible,
    renderPanel,
    renderModal,
    handleInput,
    handleChange,
    handleClick,
  };
}
