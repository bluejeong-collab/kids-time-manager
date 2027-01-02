import { apiFetch } from '../utils/api.js';
import { escapeHtml, getTodayKstDateStr } from '../utils/format.js';
import { showToast } from '../components/toast.js';
import { ICONS, STATUS_ICONS } from '../utils/icons.js';
import { createWeeklyCalendarController } from './weeklyCalendar.js';
import {
  CYCLE_LABELS,
  formatCycleLabel,
  ENTRY_TYPE_LABELS,
  formatWonSigned,
  formatWonPlain,
  formatShortDateNoWeekday,
  shiftDateStr,
  clampNonNegInt,
  renderRewardPills,
  renderStatusBadge,
  renderStatusIcon,
  renderPraiseLegend,
  renderAmountStepperMarkup,
  formatRemindDaysShort,
} from './praiseUtils.js';

export function createChildPraiseController({ getApiBase, getChildInfo, getRender, isTablet = false, sectionStorageKey = '' }) {
  const today = getTodayKstDateStr();
  const validSections = ['checklist', 'requests', 'allowance', 'history'];
  const readSavedSection = () => {
    if (!sectionStorageKey) return 'checklist';
    try {
      const saved = localStorage.getItem(sectionStorageKey);
      return validSections.includes(saved) ? saved : 'checklist';
    } catch {
      return 'checklist';
    }
  };
  const saveSection = (val) => {
    if (!sectionStorageKey) return;
    try {
      localStorage.setItem(sectionStorageKey, val);
    } catch {
      // ignore storage errors
    }
  };
  const state = {
    loadedForKey: '',
    loading: false,
    data: null,
    allowance: null,
    historyRows: [],
    section: readSavedSection(), // 'checklist' | 'requests' | 'allowance' | 'history'
    focusCardId: null,
    cycleFilter: 'all', // 'all' | 'daily' | 'weekly' | 'monthly' | 'once'
    selectedDate: today,
    historyFrom: shiftDateStr(today, -6),
    historyTo: today,
    modal: null, // null | 'time_req' | 'item_req' | 'expense' | 'item_remind'
    remindDraft: null,
    timeTargetWeek: 'current', // 'current' | 'next'
    itemReqDraft: {
      title: '',
      category: '생활',
      bonus_amount: 500,
      bonus_minutes: 0,
      penalty_amount: 0,
      penalty_minutes: 0,
      cycle: 'daily',
      child_note: '',
    },
    expenseDraft: {
      entry_date: today,
      amount: 1000,
      category: '간식',
      title: '',
    },
    busy: false,
  };

  let mountedRootEl = null;

  function buildUrl(path, params = {}) {
    const base = getApiBase();
    const childInfo = getChildInfo();
    const qs = new URLSearchParams();
    if (isTablet && childInfo?.id) qs.set('child_id', String(childInfo.id));
    for (const [k, v] of Object.entries(params)) {
      if (v != null && v !== '') qs.set(k, String(v));
    }
    const qStr = qs.toString();
    return `${base}${path}${qStr ? `?${qStr}` : ''}`;
  }

  function buildChecklistItemsHtml(d) {
    const allItems = d.items || [];
    const filteredItems = allItems.filter((it) => state.cycleFilter === 'all' || it.cycle === state.cycleFilter);
    const achievedToday = allItems.filter((it) => it.today_check?.result === 'achieved').length;
    const isFutureDate = Boolean(d.today_date && state.selectedDate > d.today_date);

    return `
      <div class="praise-filter-row">
        <div class="praise-chip-scroll">
          ${[['all', '전체'], ['daily', '일간'], ['weekly', '주간'], ['monthly', '월간'], ['once', '수시']]
            .map(
              ([val, lbl]) => `
                <button type="button" class="chip ${state.cycleFilter === val ? 'active' : ''}" data-action="cp-cycle" data-val="${val}">${lbl}</button>
              `
            )
            .join('')}
        </div>
        <span class="helper-text tabular" style="white-space:nowrap; font-size:11.5px;">달성 ${achievedToday}/${allItems.length}</span>
      </div>

      ${
        isFutureDate
          ? `<div class="praise-warn-box">미래 날짜(${escapeHtml(state.selectedDate)})는 항목 미리보기만 가능하며, 달성 체크는 오늘 이전 날짜에 할 수 있어요.</div>`
          : ''
      }

      ${
        filteredItems.length === 0
          ? `<div class="card" style="text-align:center; padding:18px;"><p class="helper-text">이 날짜·주기에 등록된 칭찬 항목이 없어요.</p></div>`
          : `<div class="praise-card-grid ${isTablet ? 'is-tablet' : ''}">
              ${filteredItems
                .map((it) => {
                  const ck = it.today_check;
                  const isAch = ck?.result === 'achieved';
                  const isMiss = ck?.result === 'missed';
                  const hasBonus = it.bonus_amount > 0 || it.bonus_minutes > 0;
                  const hasPenalty = it.penalty_amount > 0 || it.penalty_minutes > 0;
                  const locked =
                    isFutureDate ||
                    (ck &&
                      (['requested', 'settled'].includes(ck.money_status) ||
                        ['requested', 'applied'].includes(ck.time_status)));
                  const periodDone = it.period_completed_check || null;
                  const targetCount = Math.max(1, Number(it.target_count || 1));
                  const achievedCount =
                    it.cycle === 'weekly'
                      ? Number(it.week_achieved_count || 0)
                      : it.cycle === 'monthly'
                        ? Number(it.month_achieved_count || 0)
                        : 0;
                  const periodLbl = it.cycle === 'weekly' ? '이번 주' : '이번 달';
                  const periodDoneLabel = periodDone
                    ? targetCount === 1
                      ? `${periodLbl} 완료 (${Number(periodDone.check_date.slice(5, 7))}/${Number(periodDone.check_date.slice(8, 10))})`
                      : `${periodLbl} 완료 (${achievedCount}/${targetCount})`
                    : '';
                  const extraCnt =
                    it.cycle === 'weekly' || it.cycle === 'monthly'
                      ? periodDoneLabel || (targetCount > 1 ? `${periodLbl} ${achievedCount}/${targetCount}회` : '')
                      : '';
                  const achieveLocked = locked || Boolean(periodDone);
                  const cardStateClass = isAch || periodDone ? 'is-achieved' : isMiss ? 'is-missed' : '';
                  const descText = String(it.description || '').trim();
                  const showDesc = Boolean(descText && descText !== String(it.title || '').trim());

                  const isSettledDone = ck?.money_status === 'settled' || ck?.time_status === 'applied';
                  const isReqWaiting = ck?.money_status === 'requested' || ck?.time_status === 'requested';
                  const isConfirmPending = ck?.confirm_status === 'pending';
                  const isRejected = ck?.confirm_status === 'rejected';

                  const achBtnLabel = periodDone
                    ? `${periodLbl} 완료`
                    : !isAch
                      ? '달성 체크'
                      : isSettledDone
                        ? '정산 완료'
                        : isReqWaiting
                          ? '정산 대기'
                          : isConfirmPending
                            ? '확인 대기 중'
                            : '승인 완료!';
                  const missBtnLabel = !isMiss
                    ? '미달성'
                    : isSettledDone
                      ? '정산 완료'
                      : isReqWaiting
                        ? '정산 대기'
                        : isConfirmPending
                          ? '확인 대기 중'
                          : '미달성 확인됨';

                  const guideText = isConfirmPending
                    ? '확인 대기 중 · 다시 누르면 취소'
                    : isRejected
                      ? `반려됨${ck.confirm_note ? ` · ${ck.confirm_note}` : ''}`
                      : ck?.confirm_status === 'approved' || ck?.confirm_status === 'auto_approved'
                        ? locked
                          ? '부모 확인 완료'
                          : '다시 누르면 취소'
                        : '체크 후 부모님 승인 시 반영';
                  const guideToneCls = isRejected ? 'is-rejected' : isConfirmPending ? 'is-pending' : '';
                  const statusPillsHtml = [
                    ck?.confirm_status && ck.confirm_status !== 'auto_approved'
                      ? renderStatusBadge('확인', ck.confirm_status)
                      : '',
                    ck?.money_status && ck.money_status !== 'none' ? renderStatusBadge('금액', ck.money_status) : '',
                    ck?.time_status && ck.time_status !== 'none' ? renderStatusBadge('시간', ck.time_status) : '',
                  ]
                    .filter(Boolean)
                    .join('');

                  const fid = `c-item-${it.id}`;
                  const isParentOnlyRemind = it.remind_target === 'parent';
                  let remindBtnHtml = '';
                  if (isParentOnlyRemind) {
                    remindBtnHtml = `<span class="praise-child-remind-readonly" title="부모님께만 가는 알림이에요">${ICONS.lock}<span>부모 알림</span></span>`;
                  } else if (it.remind_enabled && it.remind_time_hhmm) {
                    remindBtnHtml = `<button type="button" class="praise-child-remind-btn ${it.has_remind_override ? 'is-override' : 'is-on'}" data-action="cp-open-remind" data-item-id="${it.id}" title="눌러서 내 알림 시각 변경·끄기">${ICONS.bell}<span class="tabular">${escapeHtml(it.remind_time_hhmm)}</span>${ICONS.chevronDown}</button>`;
                  } else {
                    remindBtnHtml = `<button type="button" class="praise-child-remind-btn is-off" data-action="cp-open-remind" data-item-id="${it.id}" title="눌러서 내 알림 켜기">${ICONS.bellOff}<span>알림 켜기</span></button>`;
                  }

                  return `
                    <article class="card praise-item-card is-slim-card ${cardStateClass} ${state.focusCardId === fid ? 'focus-ring' : ''}" data-focus-id="${fid}">
                      <div class="praise-item-meta-line">
                        <div class="praise-item-meta-left">
                          <span class="praise-pill is-muted is-xs">${escapeHtml(formatCycleLabel(it.cycle, targetCount))}</span>
                          ${extraCnt ? `<span class="praise-item-quota tabular ${periodDone ? 'praise-pos' : ''}">${escapeHtml(extraCnt)}</span>` : ''}
                        </div>
                        <div class="praise-item-meta-right">
                          ${remindBtnHtml}
                        </div>
                      </div>

                      <div class="praise-item-title-line">
                        <div class="praise-item-title">${escapeHtml(it.title)}</div>
                        <div class="praise-item-rewards">
                          ${renderRewardPills(it.bonus_amount, it.bonus_minutes, it.penalty_amount, it.penalty_minutes)}
                        </div>
                      </div>

                      ${showDesc ? `<p class="praise-item-desc">${escapeHtml(descText)}</p>` : ''}

                      <div class="praise-item-status-line">
                        <span class="praise-item-guide ${guideToneCls}">${escapeHtml(guideText)}</span>
                        ${statusPillsHtml}
                      </div>

                      <div class="praise-check-row is-slim">
                        ${
                          hasBonus
                            ? `<button type="button" class="btn praise-achieve-btn is-slim ${isAch || periodDone ? 'is-done' : 'btn-primary'} ${isAch && isConfirmPending ? 'is-pending-confirm' : ''}" data-action="cp-check" data-item-id="${it.id}" data-check-id="${ck?.id || ''}" data-result="achieved" ${achieveLocked ? 'disabled' : ''}>
                                 ${isAch && isConfirmPending ? STATUS_ICONS.pending : STATUS_ICONS.achieved}<span>${escapeHtml(achBtnLabel)}</span>
                               </button>`
                            : ''
                        }
                        ${
                          hasPenalty
                            ? `<button type="button" class="btn praise-miss-btn is-slim ${hasBonus ? 'is-secondary' : 'is-solo'} ${isMiss ? 'is-done' : ''} ${isMiss && isConfirmPending ? 'is-pending-confirm' : ''}" data-action="cp-check" data-item-id="${it.id}" data-check-id="${ck?.id || ''}" data-result="missed" ${locked ? 'disabled' : ''}>
                                 ${isMiss && isConfirmPending ? STATUS_ICONS.pending : STATUS_ICONS.missed}<span>${escapeHtml(missBtnLabel)}</span>
                               </button>`
                            : ''
                        }
                      </div>
                    </article>
                  `;
                })
                .join('')}
            </div>
            ${renderPraiseLegend([
              { title: '결과', items: ['achieved', 'missed'] },
              { title: '상태', items: [{ key: 'pending', label: '대기/미정산' }, 'requested', { key: 'settled', label: '완료' }] },
            ])}`
      }
    `;
  }

  const calCtrl = createWeeklyCalendarController({
    idPrefix: 'cp-wcal',
    initialDate: today,
    compact: !isTablet,
    getTodayStr: () => state.data?.today_date || getTodayKstDateStr(),
    getWeekStartDay: () => state.data?.praise_week_start_day ?? state.data?.settlement_window?.week_start_day ?? 1,
    onSelectDate: async (nextDate, { patchedInPlace }) => {
      state.selectedDate = nextDate;
      const childInfo = getChildInfo();
      if (!childInfo?.id) return;
      if (patchedInPlace && mountedRootEl) {
        const checklistContainer = mountedRootEl.querySelector('#cp-checklist-body');
        if (checklistContainer) {
          try {
            const pData = await apiFetch(buildUrl('/praise/state', { date: nextDate }));
            state.data = pData;
            state.loadedForKey = `${childInfo.id}:${nextDate}`;
            calCtrl.setCalendarDays(pData.calendar_days || []);
            const allItems = pData.items || [];
            const achievedCnt = allItems.filter((it) => it.today_check?.result === 'achieved').length;
            calCtrl.patchDom(mountedRootEl, { summaryText: `달성 ${achievedCnt} / ${allItems.length}건` });
            checklistContainer.innerHTML = buildChecklistItemsHtml(pData);
            checklistContainer.classList.remove('rb-panel-enter');
            void checklistContainer.offsetWidth;
            checklistContainer.classList.add('rb-panel-enter');
            return;
          } catch (err) {
            showToast(err.message, true);
          }
        }
      }
      await loadAll(true);
    },
  });

  async function loadAll(force = false) {
    const childInfo = getChildInfo();
    if (!childInfo?.id) return;
    const key = `${childInfo.id}:${state.selectedDate}`;
    if (state.loading && !force) return;
    state.loading = true;
    try {
      const [pData, aData] = await Promise.all([
        apiFetch(buildUrl('/praise/state', { date: state.selectedDate })),
        apiFetch(buildUrl('/allowance')),
      ]);
      state.data = pData;
      state.allowance = aData;
      state.loadedForKey = key;
      calCtrl.setSelectedDate(pData?.selected_date || state.selectedDate);
      calCtrl.setCalendarDays(pData?.calendar_days || []);
      if (state.section === 'history') {
        await loadHistory(false);
      }
    } catch (err) {
      showToast(err.message, true);
    } finally {
      state.loading = false;
      getRender()();
    }
  }

  async function loadHistory(doRender = true) {
    try {
      const res = await apiFetch(
        buildUrl('/praise/history', { from: state.historyFrom, to: state.historyTo })
      );
      state.historyRows = res.rows || [];
      if (doRender) getRender()();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function ensureLoaded() {
    const childInfo = getChildInfo();
    if (!childInfo?.id) return;
    const key = `${childInfo.id}:${state.selectedDate}`;
    if (state.loadedForKey !== key && !state.loading) {
      loadAll();
    }
  }

  function resetForChildChange() {
    state.loadedForKey = '';
    state.data = null;
    state.allowance = null;
    state.historyRows = [];
    state.modal = null;
    state.focusCardId = null;
    calCtrl.setCalendarDays([]);
  }

  function renderPanel() {
    ensureLoaded();
    const childInfo = getChildInfo();
    const d = state.data;
    if (!d) {
      return `<div class="card" style="text-align:center; padding:24px;"><p class="helper-text">칭찬 · 용돈 정보를 불러오는 중...</p></div>`;
    }

    const sum = d.summary || {};
    const win = d.settlement_window || {};
    const pendingReqCount =
      (d.item_requests || []).filter((r) => r.status === 'pending' || r.status === 'rejected').length;

    const allItems = d.items || [];
    const achievedToday = allItems.filter((it) => it.today_check?.result === 'achieved').length;
    const netAmt = Number(sum.unsettled_net_amount || 0);
    const netMin = Number(sum.unapplied_net_minutes || 0);

    let sectionHtml = '';
    if (state.section === 'checklist') {
      sectionHtml = `
        ${calCtrl.render({ summaryText: `달성 ${achievedToday} / ${allItems.length}건` })}
        <div id="cp-checklist-body" class="praise-stack">
          ${buildChecklistItemsHtml(d)}
        </div>
      `;
    } else if (state.section === 'requests') {
      const reqs = d.item_requests || [];
      const settles = d.money_settlements || [];
      const times = d.time_requests || [];
      sectionHtml = `
        <div class="praise-stack">
          <div class="card">
            <h3 class="card-title" style="margin-bottom:10px;">새 칭찬 항목 요청 현황</h3>
            ${
              reqs.length === 0
                ? `<p class="helper-text">요청한 새 항목이 없어요. 위 [+ 새 항목 요청]으로 제안할 수 있어요.</p>`
                : reqs
                    .map(
                      (r) => {
                        const fid = `c-req-${r.id}`;
                        return `
                        <div class="praise-req-item ${r.status === 'rejected' ? 'is-rejected' : ''} ${state.focusCardId === fid ? 'focus-ring' : ''}" data-focus-id="${fid}">
                          <div class="praise-req-top">
                            <strong>${escapeHtml(r.title)}</strong>
                            ${renderStatusBadge('', r.status)}
                          </div>
                          <div class="helper-text">희망 +${Number(r.proposed_bonus_amount || 0).toLocaleString('ko-KR')}원 · +${r.proposed_bonus_minutes || 0}분 · ${escapeHtml(formatCycleLabel(r.proposed_cycle, r.proposed_target_count))}</div>
                          ${
                            r.status === 'rejected' && r.rejection_reason
                              ? `<div class="praise-reject-box"><strong>반려 사유 (${escapeHtml(r.reviewed_by || '부모')}):</strong> ${escapeHtml(r.rejection_reason)}</div>`
                              : ''
                          }
                        </div>
                      `;
                      }
                    )
                    .join('')
            }
          </div>
          <div class="card">
            <h3 class="card-title" style="margin-bottom:10px;">정산 · 시간 적용 요청 내역</h3>
            ${
              settles.length === 0 && times.length === 0
                ? `<p class="helper-text">아직 보낸 정산/시간 요청이 없어요.</p>`
                : [
                    ...settles.map(
                      (s) => {
                        const fid = `c-settle-${s.id}`;
                        return `
                        <div class="praise-req-item ${s.status === 'rejected' ? 'is-rejected' : ''} ${state.focusCardId === fid ? 'focus-ring' : ''}" data-focus-id="${fid}">
                          <div class="praise-req-top">
                            <strong>금액 정산 (${escapeHtml(formatWonSigned(s.net_amount))})</strong>
                            ${renderStatusBadge('', s.status)}
                          </div>
                          <div class="helper-text">${escapeHtml(s.period_week_start)} 주차 · ${s.item_count}건</div>
                          ${s.status === 'rejected' && s.rejection_reason ? `<div class="praise-reject-box"><strong>반려 사유:</strong> ${escapeHtml(s.rejection_reason)}</div>` : ''}
                        </div>
                      `;
                      }
                    ),
                    ...times.map(
                      (t) => {
                        const fid = `c-time-${t.id}`;
                        return `
                        <div class="praise-req-item ${t.status === 'rejected' ? 'is-rejected' : ''} ${state.focusCardId === fid ? 'focus-ring' : ''}" data-focus-id="${fid}">
                          <div class="praise-req-top">
                            <strong>시간 적용 (${t.net_minutes >= 0 ? '+' : ''}${t.net_minutes}분)</strong>
                            ${renderStatusBadge('', t.status)}
                          </div>
                          <div class="helper-text">대상 주차: ${escapeHtml(t.target_week_start)} · ${t.item_count}건</div>
                          ${t.status === 'rejected' && t.rejection_reason ? `<div class="praise-reject-box"><strong>반려 사유:</strong> ${escapeHtml(t.rejection_reason)}</div>` : ''}
                        </div>
                      `;
                      }
                    ),
                  ].join('')
            }
          </div>
          <div class="card" style="padding:0; overflow:hidden;">
            ${renderPraiseLegend([
              { title: '상태', items: ['pending', 'approved', 'rejected', { key: 'settled', label: '완료' }] },
            ])}
          </div>
        </div>
      `;
    } else if (state.section === 'allowance') {
      const entries = state.allowance?.entries || [];
      sectionHtml = `
        <div class="card">
          <div class="praise-allowance-head">
            <div>
              <div class="helper-text">${escapeHtml(childInfo?.name || '')} 용돈 잔액</div>
              <div class="praise-balance-num tabular">${escapeHtml(formatWonPlain(sum.allowance_balance || 0))}</div>
            </div>
            <button type="button" class="btn btn-sm praise-danger-btn" data-action="cp-open-expense">${ICONS.minus}<span>지출 기록하기</span></button>
          </div>
          ${
            entries.length === 0
              ? `<p class="helper-text" style="margin-top:12px;">이번 달 용돈·지출 내역이 없어요.</p>`
              : `<div class="praise-list-rows" style="margin-top:10px;">
                  ${entries
                    .map(
                      (e) => `
                        <div class="praise-ledger-row">
                          <div class="min-w-0">
                            <div class="praise-row-title">${escapeHtml(e.title)} <span class="helper-text">(${ENTRY_TYPE_LABELS[e.entry_type] || e.entry_type})</span></div>
                            <div class="helper-text">${escapeHtml(formatShortDateNoWeekday(e.entry_date))} · ${escapeHtml(e.source_person || '')}</div>
                          </div>
                          <div style="text-align:right; white-space:nowrap;">
                            <div class="tabular ${e.amount < 0 ? 'praise-neg' : 'praise-pos'}" style="font-weight:800;">${escapeHtml(formatWonSigned(e.amount))}</div>
                            <div class="helper-text">${e.settlement_status === 'settled' ? '완료' : '지급대기'}</div>
                          </div>
                        </div>
                      `
                    )
                    .join('')}
                </div>`
          }
        </div>
      `;
    } else {
      sectionHtml = `
        <div class="card">
          <div class="praise-date-range">
            <input type="date" class="input" data-cp-filter="from" value="${escapeHtml(state.historyFrom)}" />
            <span class="helper-text">~</span>
            <input type="date" class="input" data-cp-filter="to" value="${escapeHtml(state.historyTo)}" />
            <button type="button" class="btn btn-sm btn-primary" data-action="cp-search-history">조회</button>
          </div>
          ${
            state.historyRows.length === 0
              ? `<p class="helper-text" style="margin-top:12px;">해당 기간에 체크한 기록이 없어요.</p>`
              : `<div class="praise-list-rows" style="margin-top:10px;">
                  ${state.historyRows
                    .map(
                      (r) => `
                        <div class="praise-hist-row">
                          <div class="praise-req-top">
                            <strong>${escapeHtml(formatShortDateNoWeekday(r.check_date))} · ${escapeHtml(r.snapshot_title)}</strong>
                            ${renderStatusIcon(r.result === 'achieved' ? 'achieved' : 'missed', { size: 'sm' })}
                          </div>
                          ${r.item_description ? `<div class="helper-text" style="margin-top:2px;">${escapeHtml(r.item_description)}</div>` : ''}
                          <div class="praise-pill-row">
                            ${r.money_status !== 'none' ? renderStatusBadge('금액', r.money_status) : ''}
                            ${r.time_status !== 'none' ? renderStatusBadge('시간', r.time_status) : ''}
                          </div>
                        </div>
                      `
                    )
                    .join('')}
                </div>`
          }
          ${renderPraiseLegend([
            { title: '결과', items: ['achieved', 'missed'] },
            { title: '상태', items: [{ key: 'pending', label: '대기/미정산' }, 'requested', { key: 'settled', label: '완료' }] },
          ])}
        </div>
      `;
    }

    const hasEligibleToRequest = (sum.unsettled_money_count || 0) > 0 || (sum.unapplied_time_count || 0) > 0;
    const canRequestNow = Boolean(win.can_request && hasEligibleToRequest);
    const requestBtnLabel = win.already_requested_this_week
      ? '정산 요청 대기 중'
      : win.has_open_request && hasEligibleToRequest
        ? '추가 항목 정산 요청'
        : '정산 요청하기';

    return `
      <div class="praise-wrap is-child-compact">
        <div class="card praise-summary-card is-compact">
          <div class="praise-kpi-3">
            <div class="praise-kpi-mini">
              <div class="praise-kpi-lbl">미정산 금액</div>
              <div class="praise-kpi-val tabular ${netAmt < 0 ? 'praise-neg' : 'praise-pos'}">${escapeHtml(formatWonSigned(netAmt))}</div>
            </div>
            <div class="praise-kpi-mini">
              <div class="praise-kpi-lbl">미적용 시간</div>
              <div class="praise-kpi-val tabular ${netMin < 0 ? 'praise-neg' : 'praise-accent'}">${netMin >= 0 ? `+${netMin}` : netMin}분</div>
            </div>
            <div class="praise-kpi-mini">
              <div class="praise-kpi-lbl">용돈 잔액</div>
              <div class="praise-kpi-val tabular">${escapeHtml(formatWonPlain(sum.allowance_balance || 0))}</div>
            </div>
          </div>

          <div class="praise-quick-actions is-two-btn">
            <button type="button" class="btn btn-sm praise-settle-req-btn ${canRequestNow ? 'btn-primary' : ''}" data-action="cp-open-settle-req" ${canRequestNow ? '' : 'disabled'}>
              ${ICONS.wallet}<span>${escapeHtml(requestBtnLabel)}</span>
            </button>
            <button type="button" class="btn btn-sm praise-propose-btn" data-action="cp-open-item-req">
              ${ICONS.plus}<span>항목 제안</span>
            </button>
          </div>
          <div class="praise-summary-notes">
            <span class="helper-text praise-window-note ${win.allowed ? 'is-ok' : 'is-warn'}">
              ${escapeHtml(win.block_reason || win.label || '')}
            </span>
            ${
              win.already_requested_this_week && win.window_range_label
                ? `<span class="helper-text praise-window-note is-muted-pill tabular">정산 가능: ${escapeHtml(win.window_range_label)}${win.auto_settle_enabled ? ' (자동 정산 전)' : ''}</span>`
                : ''
            }
            ${
              (sum.pending_confirm_count || 0) > 0
                ? `<span class="helper-text praise-window-note is-pending-pill">확인 대기 <strong>${sum.pending_confirm_count}건</strong> (승인 후 반영)</span>`
                : ''
            }
          </div>
        </div>

        <div class="praise-chip-scroll praise-child-tabs">
          ${[
            ['checklist', '일별 체크'],
            ['requests', `요청·반려${pendingReqCount ? ` (${pendingReqCount})` : ''}`],
            ['allowance', '용돈·지출'],
            ['history', '날짜 검색'],
          ]
            .map(
              ([id, lbl]) => `
                <button type="button" class="chip ${state.section === id ? 'active' : ''}" data-action="cp-section" data-val="${id}">${lbl}</button>
              `
            )
            .join('')}
        </div>

        ${sectionHtml}
      </div>
    `;
  }

  function renderModal() {
    if (!state.modal) return '';
    const childInfo = getChildInfo();
    const d = state.data;

    if ((state.modal === 'settle_req' || state.modal === 'time_req') && d) {
      const sum = d.summary || {};
      const hasMoney = (sum.unsettled_money_count || 0) > 0;
      const hasTime = (sum.unapplied_time_count || 0) > 0;
      const netAmt = sum.unsettled_net_amount || 0;
      const netMin = sum.unapplied_net_minutes || 0;
      return `
        <div class="modal-backdrop" data-action="cp-close-modal-bg">
          <div class="modal">
            <div class="modal-head">
              <h3 class="modal-title">주간 정산 요청하기</h3>
              <button type="button" class="btn btn-sm" data-action="cp-close-modal">닫기</button>
            </div>
            <div class="modal-body praise-stack">
              <div class="praise-summary-box">
                ${
                  hasMoney
                    ? `<div>칭찬·벌금 금액 (${sum.unsettled_money_count || 0}건): <strong class="tabular ${netAmt < 0 ? 'praise-neg' : 'praise-pos'}">${escapeHtml(formatWonSigned(netAmt))}</strong></div>`
                    : ''
                }
                ${
                  hasTime
                    ? `<div>미디어·게임 시간 (${sum.unapplied_time_count || 0}건): <strong class="tabular ${netMin < 0 ? 'praise-neg' : 'praise-accent'}">${netMin >= 0 ? `+${netMin}` : netMin}분</strong> (+${sum.unapplied_bonus_minutes || 0}분 / −${sum.unapplied_penalty_minutes || 0}분)</div>`
                    : ''
                }
              </div>
              ${
                hasTime
                  ? `<div class="praise-field">
                      <label class="praise-label">시간을 반영할 주차 선택</label>
                      <div class="praise-week-toggle">
                        <button type="button" class="btn btn-sm ${state.timeTargetWeek === 'current' ? 'btn-primary' : ''}" data-action="cp-time-week" data-val="current">
                          이번 주 (${escapeHtml(d.current_week_label || '')})
                        </button>
                        <button type="button" class="btn btn-sm ${state.timeTargetWeek === 'next' ? 'btn-primary' : ''}" data-action="cp-time-week" data-val="next">
                          다음 주 (${escapeHtml(d.next_week_label || '')})
                        </button>
                      </div>
                    </div>`
                  : ''
              }
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="cp-close-modal">취소</button>
              <button type="button" class="btn btn-primary" data-action="${state.modal === 'time_req' ? 'cp-submit-time-req' : 'cp-submit-settle-req'}" ${state.busy ? 'disabled' : ''}>정산 요청 보내기</button>
            </div>
          </div>
        </div>
      `;
    }

    if (state.modal === 'item_req') {
      const r = state.itemReqDraft;
      return `
        <div class="modal-backdrop" data-action="cp-close-modal-bg">
          <div class="modal">
            <div class="modal-head">
              <h3 class="modal-title">새 칭찬 항목 추가 요청</h3>
              <button type="button" class="btn btn-sm" data-action="cp-close-modal">닫기</button>
            </div>
            <div class="modal-body praise-stack">
              <p class="helper-text">기존 항목 수정/삭제는 부모님께 요청해 주세요. 여기서는 <strong>새 항목 추가 요청</strong>만 보낼 수 있어요.</p>
              <div class="praise-field">
                <label class="praise-label" for="cp-req-title">항목명</label>
                <input id="cp-req-title" class="input" placeholder="예: 저녁 설거지 도와주기" value="${escapeHtml(r.title)}" data-cp-req-input="title" />
              </div>
              <div class="praise-field">
                <label class="praise-label" for="cp-req-cycle">주기</label>
                <select id="cp-req-cycle" class="input" data-cp-req-input="cycle">
                  <option value="daily" ${r.cycle === 'daily' ? 'selected' : ''}>일간 (매일)</option>
                  <option value="weekly" ${r.cycle === 'weekly' ? 'selected' : ''}>주간 (주 N회)</option>
                  <option value="monthly" ${r.cycle === 'monthly' ? 'selected' : ''}>월간 (월 N회)</option>
                  <option value="once" ${r.cycle === 'once' ? 'selected' : ''}>수시 (자유 체크)</option>
                </select>
              </div>
              ${
                r.cycle === 'weekly' || r.cycle === 'monthly'
                  ? `<div class="praise-field">
                       <label class="praise-label" for="cp-req-target">${r.cycle === 'weekly' ? '주간 목표 횟수' : '월간 목표 횟수'}</label>
                       <select id="cp-req-target" class="input" data-cp-req-input="target_count">
                         ${Array.from({ length: r.cycle === 'weekly' ? 7 : 31 }, (_, i) => i + 1)
                           .map((n) => `<option value="${n}" ${Number(r.target_count || 1) === n ? 'selected' : ''}>${r.cycle === 'weekly' ? '주' : '월'} ${n}회</option>`)
                           .join('')}
                       </select>
                     </div>`
                  : ''
              }
              <div class="praise-dual-box">
                <div class="praise-sub-card is-ok">
                  <div class="praise-sub-title">달성 시 칭찬 (기본 500원 / 0분)</div>
                  ${renderAmountStepperMarkup({ idPrefix: 'cp-req', field: 'bonus_amount', value: r.bonus_amount, label: '희망 보너스 금액 (원)', actionName: 'cp-step-req' })}
                  <div class="praise-field">
                    <label class="praise-label" for="cp-req-bonus_minutes">희망 보너스 시간 (분 · 0 이상)</label>
                    <input id="cp-req-bonus_minutes" type="number" min="0" value="${r.bonus_minutes}" data-cp-req-input="bonus_minutes" class="input tabular" />
                  </div>
                </div>
                <div class="praise-sub-card is-danger">
                  <div class="praise-sub-title">미달성 시 벌금 (기본 0원 / 0분)</div>
                  ${renderAmountStepperMarkup({ idPrefix: 'cp-req', field: 'penalty_amount', value: r.penalty_amount, label: '희망 벌금 금액 (원)', actionName: 'cp-step-req' })}
                  <div class="praise-field">
                    <label class="praise-label" for="cp-req-penalty_minutes">희망 차감 시간 (분 · 0 이상)</label>
                    <input id="cp-req-penalty_minutes" type="number" min="0" value="${r.penalty_minutes}" data-cp-req-input="penalty_minutes" class="input tabular" />
                  </div>
                </div>
              </div>
              <div class="praise-field">
                <label class="praise-label" for="cp-req-note">요청 이유 / 메모</label>
                <input id="cp-req-note" class="input" placeholder="부모님께 전달할 메모" value="${escapeHtml(r.child_note)}" data-cp-req-input="child_note" />
              </div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="cp-close-modal">취소</button>
              <button type="button" class="btn btn-primary" data-action="cp-submit-item-req" ${state.busy ? 'disabled' : ''}>요청 보내기</button>
            </div>
          </div>
        </div>
      `;
    }

    if (state.modal === 'item_remind' && state.remindDraft) {
      const rd = state.remindDraft;
      const targetItem = (state.data?.items || []).find((x) => x.id === rd.item_id);
      if (!targetItem) return '';
      const defaultTxt = targetItem.default_remind_enabled
        ? `켜짐 (${targetItem.default_remind_time_hhmm || ''})`
        : '꺼짐';
      return `
        <div class="modal-backdrop" data-action="cp-close-modal-bg">
          <div class="modal">
            <div class="modal-head">
              <div style="min-width:0;">
                <h3 class="modal-title">내 알림 설정</h3>
                <div class="helper-text praise-ellipsis">${escapeHtml(targetItem.title)}</div>
              </div>
              <button type="button" class="btn btn-sm" data-action="cp-close-modal">닫기</button>
            </div>
            <div class="modal-body praise-stack">
              <div class="praise-remind-meta-row">
                <span class="helper-text">반복 요일 (부모 설정)</span>
                <strong>${escapeHtml(formatRemindDaysShort(targetItem.remind_days))}</strong>
              </div>
              <div class="praise-remind-head">
                <div>
                  <div class="praise-remind-title">내 기기 알림 받기</div>
                  <div class="helper-text">부모 기본값: ${escapeHtml(defaultTxt)}</div>
                </div>
                <button type="button" role="switch" aria-checked="${rd.remind_enabled ? 'true' : 'false'}" aria-label="내 알림 사용" class="praise-switch ${rd.remind_enabled ? 'is-on' : ''}" data-action="cp-toggle-remind">
                  <span class="praise-switch-thumb"></span>
                </button>
              </div>
              ${
                rd.remind_enabled
                  ? `<div class="praise-field">
                       <label class="praise-label" for="cp-remind-time">내가 알림 받을 시각</label>
                       <input id="cp-remind-time" type="time" class="input tabular praise-remind-time-input" value="${escapeHtml(rd.remind_time_hhmm || '19:00')}" data-cp-remind-input="remind_time_hhmm" />
                     </div>`
                  : ''
              }
              ${
                targetItem.child_id == null
                  ? `<p class="helper-text praise-remind-shared-note">※ 공통 항목이에요. 여기서 바꾼 시간은 <strong>${escapeHtml(childInfo?.name || '나')}</strong> 알림에만 적용됩니다.</p>`
                  : ''
              }
            </div>
            <div class="modal-foot praise-remind-modal-foot">
              ${
                targetItem.has_remind_override
                  ? `<button type="button" class="btn btn-sm" data-action="cp-reset-remind" ${state.busy ? 'disabled' : ''}>기본값 복원</button>`
                  : `<span></span>`
              }
              <div style="display:flex; gap:8px;">
                <button type="button" class="btn" data-action="cp-close-modal">취소</button>
                <button type="button" class="btn btn-primary" data-action="cp-save-remind" ${state.busy ? 'disabled' : ''}>저장</button>
              </div>
            </div>
          </div>
        </div>
      `;
    }

    if (state.modal === 'expense') {
      const e = state.expenseDraft;
      return `
        <div class="modal-backdrop" data-action="cp-close-modal-bg">
          <div class="modal">
            <div class="modal-head">
              <h3 class="modal-title">지출 내역 기록 (${escapeHtml(childInfo?.name || '')})</h3>
              <button type="button" class="btn btn-sm" data-action="cp-close-modal">닫기</button>
            </div>
            <div class="modal-body praise-stack">
              <div class="praise-grid-2">
                <div class="praise-field">
                  <label class="praise-label">대상 자녀</label>
                  <div class="input praise-fixed-field">
                    <span>${escapeHtml(childInfo?.name || '')}</span>
                    <span class="praise-pill is-muted">고정</span>
                  </div>
                </div>
                <div class="praise-field">
                  <label class="praise-label" for="cp-exp-date">지출 날짜</label>
                  <input id="cp-exp-date" type="date" class="input" value="${escapeHtml(e.entry_date)}" data-cp-exp-input="entry_date" />
                </div>
                <div class="praise-field">
                  <label class="praise-label" for="cp-exp-amt">지출 금액 (원)</label>
                  <input id="cp-exp-amt" type="number" min="1" step="100" class="input tabular" value="${e.amount}" data-cp-exp-input="amount" />
                </div>
                <div class="praise-field">
                  <label class="praise-label" for="cp-exp-cat">분류</label>
                  <select id="cp-exp-cat" class="input" data-cp-exp-input="category">
                    ${['간식', '문구/학용품', '장난감/취미', '기타'].map((c) => `<option value="${c}" ${e.category === c ? 'selected' : ''}>${c}</option>`).join('')}
                  </select>
                </div>
              </div>
              <div class="praise-field">
                <label class="praise-label" for="cp-exp-title">사용 내용</label>
                <input id="cp-exp-title" class="input" placeholder="예: 편의점 아이스크림" value="${escapeHtml(e.title)}" data-cp-exp-input="title" />
              </div>
              <p class="helper-text">자녀 화면에서는 본인 이름으로 고정되어 다른 형제의 용돈과 섞이지 않아요.</p>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-action="cp-close-modal">취소</button>
              <button type="button" class="btn praise-danger-btn" data-action="cp-submit-expense" ${state.busy ? 'disabled' : ''}>지출 저장</button>
            </div>
          </div>
        </div>
      `;
    }
    return '';
  }

  function handleInput(e) {
    const reqKey = e.target.dataset.cpReqInput;
    if (reqKey) {
      if (['bonus_amount', 'penalty_amount', 'bonus_minutes', 'penalty_minutes'].includes(reqKey)) {
        const raw = Number(e.target.value);
        if (raw < 0) showToast('음수(-) 값은 입력할 수 없어 0으로 보정했습니다.', true);
        const clamped = clampNonNegInt(raw, 0);
        state.itemReqDraft[reqKey] = clamped;
        if (raw < 0) e.target.value = String(clamped);
      } else if (reqKey === 'cycle') {
        const nextCycle = e.target.value;
        state.itemReqDraft.cycle = nextCycle;
        if (nextCycle === 'weekly') {
          state.itemReqDraft.target_count = Math.min(7, Math.max(1, Number(state.itemReqDraft.target_count || 1)));
        } else if (nextCycle === 'monthly') {
          state.itemReqDraft.target_count = Math.min(31, Math.max(1, Number(state.itemReqDraft.target_count || 1)));
        } else {
          state.itemReqDraft.target_count = 1;
        }
        getRender()();
      } else if (reqKey === 'target_count') {
        const max = state.itemReqDraft.cycle === 'weekly' ? 7 : 31;
        state.itemReqDraft.target_count = Math.min(max, Math.max(1, Number(e.target.value) || 1));
      } else {
        state.itemReqDraft[reqKey] = e.target.value;
      }
      return true;
    }
    const expKey = e.target.dataset.cpExpInput;
    if (expKey) {
      state.expenseDraft[expKey] = expKey === 'amount' ? clampNonNegInt(e.target.value, 0) : e.target.value;
      return true;
    }
    const remKey = e.target.dataset.cpRemindInput;
    if (remKey && state.remindDraft) {
      state.remindDraft[remKey] = e.target.value;
      return true;
    }
    const flt = e.target.dataset.cpFilter;
    if (flt === 'from') { state.historyFrom = e.target.value; return true; }
    if (flt === 'to') { state.historyTo = e.target.value; return true; }
    return false;
  }

  async function handleClick(btn, e) {
    if (await calCtrl.handleClick(btn, mountedRootEl)) return true;
    const act = btn.dataset.action || '';
    if (!act.startsWith('cp-')) return false;
    if (act === 'cp-close-modal-bg' && e.target !== btn) return true;

    if (act === 'cp-close-modal' || act === 'cp-close-modal-bg') {
      state.modal = null;
      state.remindDraft = null;
      getRender()();
      return true;
    }
    if (act === 'cp-open-remind') {
      const itemId = Number(btn.dataset.itemId);
      const it = (state.data?.items || []).find((x) => x.id === itemId);
      if (!it || it.remind_target === 'parent') return true;
      state.remindDraft = {
        item_id: it.id,
        remind_enabled: Boolean(it.remind_enabled),
        remind_time_hhmm: it.remind_time_hhmm || it.default_remind_time_hhmm || '19:00',
      };
      state.modal = 'item_remind';
      getRender()();
      return true;
    }
    if (act === 'cp-toggle-remind') {
      if (!state.remindDraft) return true;
      state.remindDraft.remind_enabled = !state.remindDraft.remind_enabled;
      if (state.remindDraft.remind_enabled && !state.remindDraft.remind_time_hhmm) {
        state.remindDraft.remind_time_hhmm = '19:00';
      }
      getRender()();
      return true;
    }
    if (act === 'cp-save-remind') {
      if (state.busy || !state.remindDraft) return true;
      const rd = state.remindDraft;
      if (rd.remind_enabled && !String(rd.remind_time_hhmm || '').trim()) {
        showToast('알림 시각을 입력해 주세요.', true);
        return true;
      }
      state.busy = true;
      try {
        const res = await apiFetch(buildUrl(`/praise/items/${rd.item_id}/reminder`, { date: state.selectedDate }), {
          method: 'PUT',
          body: {
            remind_enabled: Boolean(rd.remind_enabled),
            remind_time_hhmm: String(rd.remind_time_hhmm || '').trim() || null,
          },
        });
        state.data = res.state;
        state.modal = null;
        state.remindDraft = null;
        showToast(rd.remind_enabled ? `내 알림을 ${rd.remind_time_hhmm}으로 저장했어요!` : '내 알림을 껐어요.');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'cp-reset-remind') {
      if (state.busy || !state.remindDraft) return true;
      const itemId = state.remindDraft.item_id;
      state.busy = true;
      try {
        const res = await apiFetch(buildUrl(`/praise/items/${itemId}/reminder`, { date: state.selectedDate }), {
          method: 'DELETE',
        });
        state.data = res.state;
        state.modal = null;
        state.remindDraft = null;
        showToast('부모 기본 알림값으로 되돌렸어요.');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'cp-section') {
      state.section = validSections.includes(btn.dataset.val) ? btn.dataset.val : 'checklist';
      saveSection(state.section);
      state.focusCardId = null;
      if (state.section === 'history') await loadHistory(false);
      getRender()();
      return true;
    }
    if (act === 'cp-cycle') {
      state.cycleFilter = btn.dataset.val;
      getRender()();
      return true;
    }
    if (act === 'cp-shift-date') {
      const next = shiftDateStr(state.selectedDate, Number(btn.dataset.delta));
      state.selectedDate = next;
      calCtrl.setSelectedDate(next);
      await loadAll(true);
      return true;
    }
    if (act === 'cp-search-history') {
      await loadHistory(true);
      return true;
    }
    if (act === 'cp-check') {
      if (state.busy) return true;
      const itemId = Number(btn.dataset.itemId);
      const checkId = btn.dataset.checkId ? Number(btn.dataset.checkId) : null;
      const desired = btn.dataset.result;
      const curItem = (state.data?.items || []).find((i) => i.id === itemId);
      const isToggleOff = curItem?.today_check?.result === desired && checkId;

      state.busy = true;
      try {
        if (isToggleOff) {
          const res = await apiFetch(buildUrl(`/praise/checks/${checkId}`, { date: state.selectedDate }), {
            method: 'DELETE',
          });
          state.data = res.state;
          calCtrl.setCalendarDays(res.state?.calendar_days || []);
          showToast('체크를 취소했습니다.');
        } else {
          const res = await apiFetch(buildUrl('/praise/checks'), {
            method: 'POST',
            body: { item_id: itemId, check_date: state.selectedDate, result: desired },
          });
          state.data = res.state;
          calCtrl.setCalendarDays(res.state?.calendar_days || []);
          showToast(
            desired === 'achieved'
              ? '달성 체크했어요! 부모님 확인 후 반영됩니다.'
              : '미달성으로 기록했어요. 부모님 확인 후 반영됩니다.'
          );
        }
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'cp-open-settle-req') {
      if (state.busy) return true;
      const sum = state.data?.summary || {};
      if ((sum.unapplied_time_count || 0) > 0) {
        state.timeTargetWeek = 'current';
        state.modal = 'settle_req';
        getRender()();
        return true;
      }
      state.busy = true;
      try {
        const res = await apiFetch(buildUrl('/praise/request-settlement'), {
          method: 'POST',
          body: { target_week: 'current' },
        });
        state.data = res.state;
        showToast('부모님께 주간 정산 요청을 보냈어요!');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'cp-submit-settle-req') {
      if (state.busy) return true;
      state.busy = true;
      try {
        const res = await apiFetch(buildUrl('/praise/request-settlement'), {
          method: 'POST',
          body: { target_week: state.timeTargetWeek || 'current' },
        });
        state.data = res.state;
        state.modal = null;
        showToast('부모님께 용돈 · 시간 정산 요청을 보냈어요!');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'cp-request-settlement') {
      if (state.busy) return true;
      state.busy = true;
      try {
        const res = await apiFetch(buildUrl('/praise/settlements'), { method: 'POST', body: {} });
        state.data = res.state;
        showToast('주간 보너스 금액 정산 요청을 부모님께 보냈어요!');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'cp-open-time-req') {
      state.timeTargetWeek = 'current';
      state.modal = 'time_req';
      getRender()();
      return true;
    }
    if (act === 'cp-time-week') {
      state.timeTargetWeek = btn.dataset.val;
      getRender()();
      return true;
    }
    if (act === 'cp-submit-time-req') {
      if (state.busy) return true;
      state.busy = true;
      try {
        const res = await apiFetch(buildUrl('/praise/time-requests'), {
          method: 'POST',
          body: { target_week: state.timeTargetWeek },
        });
        state.data = res.state;
        state.modal = null;
        showToast(`${state.timeTargetWeek === 'next' ? '다음 주' : '이번 주'} 시간 적용 요청을 보냈어요!`);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'cp-open-item-req') {
      state.itemReqDraft = {
        title: '',
        category: '생활',
        bonus_amount: 500,
        bonus_minutes: 0,
        penalty_amount: 0,
        penalty_minutes: 0,
        cycle: 'daily',
        target_count: 1,
        child_note: '',
      };
      state.modal = 'item_req';
      getRender()();
      return true;
    }
    if (act === 'cp-step-req') {
      const f = btn.dataset.field;
      state.itemReqDraft[f] = Math.max(0, Number(state.itemReqDraft[f] || 0) + Number(btn.dataset.delta));
      getRender()();
      return true;
    }
    if (act === 'cp-submit-item-req') {
      if (state.busy) return true;
      if (!state.itemReqDraft.title.trim()) {
        showToast('요청할 항목명을 입력해 주세요.', true);
        return true;
      }
      state.busy = true;
      try {
        const res = await apiFetch(buildUrl('/praise/item-requests'), {
          method: 'POST',
          body: state.itemReqDraft,
        });
        state.data = res.state;
        state.modal = null;
        showToast('새 항목 추가 요청을 부모님께 보냈어요!');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    if (act === 'cp-open-expense') {
      state.expenseDraft = {
        entry_date: state.data?.today_date || getTodayKstDateStr(),
        amount: 1000,
        category: '간식',
        title: '',
      };
      state.modal = 'expense';
      getRender()();
      return true;
    }
    if (act === 'cp-submit-expense') {
      if (state.busy) return true;
      if (!state.expenseDraft.title.trim()) {
        showToast('사용 내용을 입력해 주세요.', true);
        return true;
      }
      if (!state.expenseDraft.amount || state.expenseDraft.amount <= 0) {
        showToast('지출 금액을 1원 이상 입력해 주세요.', true);
        return true;
      }
      state.busy = true;
      try {
        const res = await apiFetch(buildUrl('/allowance/expenses'), {
          method: 'POST',
          body: state.expenseDraft,
        });
        state.allowance = res.allowance;
        state.modal = null;
        await loadAll(true);
        showToast('지출 내역을 기록했어요!');
      } catch (err) {
        showToast(err.message, true);
      } finally {
        state.busy = false;
        getRender()();
      }
      return true;
    }
    return false;
  }

  function bindRoot(rootEl) {
    mountedRootEl = rootEl;
    return calCtrl.bindDragEvents(rootEl);
  }

  async function navigateTo({ section = 'checklist', date = null, focus = null } = {}) {
    state.section = validSections.includes(section) ? section : 'checklist';
    saveSection(state.section);
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      state.selectedDate = date;
      calCtrl.setSelectedDate(date);
    }
    state.focusCardId = focus || null;
    await loadAll(true);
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
    navigateTo,
    loadAll,
    resetForChildChange,
    renderPanel,
    renderModal,
    handleInput,
    handleClick,
  };
}
