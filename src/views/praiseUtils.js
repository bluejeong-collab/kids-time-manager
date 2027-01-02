import { escapeHtml, formatKstDateTime } from '../utils/format.js';
import { STATUS_ICONS } from '../utils/icons.js';

export const CYCLE_LABELS = {
  daily: '일간',
  weekly: '주간(1회)',
  monthly: '월간(1회)',
  once: '수시',
};

export function formatCycleLabel(cycle, targetCount = 1) {
  const t = Math.max(1, Number(targetCount || 1));
  if (cycle === 'weekly') return t > 1 ? `주 ${t}회` : '주간(1회)';
  if (cycle === 'monthly') return t > 1 ? `월 ${t}회` : '월간(1회)';
  return CYCLE_LABELS[cycle] || String(cycle || '');
}

export const ENTRY_TYPE_LABELS = {
  regular: '정기',
  praise_bonus: '칭찬정산',
  gift: '비정기',
  other: '기타',
  penalty: '벌금차감',
  expense: '지출',
};

export const SOURCE_LABELS = {
  web_ui: '부모 웹',
  child_ui: '자녀폰',
  tablet_ui: '태블릿',
  excel_import: 'PC 엑셀',
  scheduler: '스케줄러',
};

export const ACTION_LABELS = {
  create: '등록',
  update: '수정',
  archive: '보관',
  restore: '복원',
  delete: '삭제',
  check: '달성체크',
  uncheck: '체크취소',
  request: '요청',
  approve: '승인',
  reject: '반려',
  settle: '정산',
  cancel: '정산취소',
  apply_time: '시간적용',
  bulk_import: '엑셀일괄',
};

export const ENTITY_LABELS = {
  praise_item: '칭찬항목',
  praise_item_reminder: '항목알림',
  praise_item_request: '항목요청',
  praise_check: '달성기록',
  money_settlement: '금액정산',
  time_request: '시간요청',
  allowance_rule: '정기규칙',
  allowance_entry: '용돈원장',
};

export const WEEKDAY_KO = ['일', '월', '화', '수', '목', '금', '토'];

export function formatWonSigned(amount) {
  const n = Number(amount || 0);
  const sign = n > 0 ? '+' : n < 0 ? '−' : '';
  return `${sign}${Math.abs(n).toLocaleString('ko-KR')}원`;
}

export function formatWonPlain(amount) {
  const n = Number(amount || 0);
  return `${n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('ko-KR')}원`;
}

// Ledger date format intentionally omits day-of-week per user feedback ("일자에 요일은 제외")
export function formatShortDateNoWeekday(dateStr) {
  const raw = String(dateStr || '').trim();
  const m = raw.match(/^\d{4}-(\d{2})-(\d{2})$/);
  if (!m) return raw;
  return `${Number(m[1])}/${Number(m[2])}`;
}

export function formatDateWithWeekday(dateStr) {
  const raw = String(dateStr || '').trim();
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return raw;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return `${Number(m[2])}/${Number(m[3])}(${WEEKDAY_KO[d.getUTCDay()]})`;
}

export function shiftDateStr(dateStr, deltaDays) {
  const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateStr;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + deltaDays * 86400 * 1000;
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

export function clampNonNegInt(raw, fallback = 0) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.floor(n));
}

export const STATUS_META = {
  achieved: ['달성', STATUS_ICONS.achieved],
  missed: ['미달성', STATUS_ICONS.missed],
  approved: ['승인', STATUS_ICONS.approved],
  auto_approved: ['자동확인', STATUS_ICONS.auto_approved],
  pending: ['대기', STATUS_ICONS.pending],
  unsettled: ['미정산', STATUS_ICONS.pending],
  unapplied: ['미적용', STATUS_ICONS.pending],
  rejected: ['반려', STATUS_ICONS.rejected],
  requested: ['요청됨', STATUS_ICONS.requested],
  settled: ['정산완료', STATUS_ICONS.settled],
  applied: ['적용완료', STATUS_ICONS.settled],
  cancelled: ['취소', STATUS_ICONS.cancelled],
  none: ['해당없음', ''],
};

export function renderStatusIcon(status, { size = 'md', title = '' } = {}) {
  const [label, svg] = STATUS_META[status] || [String(status || ''), ''];
  if (!svg) return `<span class="muted">${escapeHtml(label || '-')}</span>`;
  const tip = title || label;
  return `<span class="status-ico-only is-${size}" role="img" aria-label="${escapeHtml(tip)}" title="${escapeHtml(tip)}">${svg}</span>`;
}

export function renderPraiseLegend(groups = []) {
  const parts = [];
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    if (gi > 0) parts.push(`<span class="praise-legend-sep" aria-hidden="true">·</span>`);
    if (g.title) parts.push(`<span class="praise-legend-group-lbl">${escapeHtml(g.title)}</span>`);
    for (const item of g.items || []) {
      const key = typeof item === 'string' ? item : item.key;
      const customLabel = typeof item === 'string' ? '' : item.label;
      const [defaultLabel, svg] = STATUS_META[key] || [key, ''];
      if (!svg) continue;
      parts.push(
        `<span class="praise-legend-item"><span class="status-ico-only is-xs" aria-hidden="true">${svg}</span><span>${escapeHtml(customLabel || defaultLabel)}</span></span>`
      );
    }
  }
  return `<div class="praise-icon-legend">${parts.join('')}</div>`;
}

export function renderRewardPills(bonusAmt, bonusMin, penaltyAmt, penaltyMin) {
  const parts = [];
  if (bonusAmt > 0 || bonusMin > 0) {
    const segs = [];
    if (bonusAmt > 0) segs.push(`+${Number(bonusAmt).toLocaleString('ko-KR')}원`);
    if (bonusMin > 0) segs.push(`+${Number(bonusMin)}분`);
    const text = segs.join(' · ');
    parts.push(`<span class="praise-pill is-ok" title="달성 ${escapeHtml(text)}" aria-label="달성 ${escapeHtml(text)}">${STATUS_ICONS.achieved}<span>${text}</span></span>`);
  }
  if (penaltyAmt > 0 || penaltyMin > 0) {
    const segs = [];
    if (penaltyAmt > 0) segs.push(`−${Number(penaltyAmt).toLocaleString('ko-KR')}원`);
    if (penaltyMin > 0) segs.push(`−${Number(penaltyMin)}분`);
    const text = segs.join(' · ');
    parts.push(`<span class="praise-pill is-danger" title="미달성 ${escapeHtml(text)}" aria-label="미달성 ${escapeHtml(text)}">${STATUS_ICONS.missed}<span>${text}</span></span>`);
  }
  return parts.join('');
}

export function renderStatusBadge(prefix, status) {
  const [label, svg] = STATUS_META[status] || [String(status || ''), ''];
  if (!svg) {
    return `<span class="praise-pill is-muted"><span>${escapeHtml(prefix ? `${prefix}: ${label}` : label)}</span></span>`;
  }
  if (prefix) {
    const tip = `${prefix}: ${label}`;
    return `<span class="praise-ico-tag" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}"><span>${escapeHtml(prefix)}</span><span class="status-ico-only is-xs" aria-hidden="true">${svg}</span></span>`;
  }
  return renderStatusIcon(status, { size: 'sm', title: label });
}

export function renderAmountStepperMarkup({ idPrefix, field, value, label, actionName }) {
  return `
    <div class="praise-field">
      <label class="praise-label" for="${idPrefix}-${field}">${escapeHtml(label)}</label>
      <div class="praise-stepper">
        <button type="button" class="btn btn-sm praise-step-btn" data-action="${actionName}" data-field="${field}" data-delta="-500">−500</button>
        <input id="${idPrefix}-${field}" type="number" min="0" step="500" value="${Number(value || 0)}" data-praise-input="${field}" class="input tabular praise-step-input" />
        <button type="button" class="btn btn-sm praise-step-btn" data-action="${actionName}" data-field="${field}" data-delta="500">+500</button>
      </div>
    </div>
  `;
}

export const DIFF_FIELD_LABELS = {
  child_id: '대상자녀',
  title: '항목명',
  snapshot_title: '항목명',
  description: '설명',
  category: '분류',
  snapshot_category: '분류',
  bonus_amount: '보너스금액',
  penalty_amount: '벌금금액',
  bonus_minutes: '보너스시간',
  penalty_minutes: '차감시간',
  snapshot_bonus_amount: '보너스금액',
  snapshot_penalty_amount: '벌금금액',
  snapshot_bonus_minutes: '보너스시간',
  snapshot_penalty_minutes: '차감시간',
  proposed_bonus_amount: '제안 보너스금액',
  proposed_penalty_amount: '제안 벌금금액',
  proposed_bonus_minutes: '제안 보너스시간',
  proposed_penalty_minutes: '제안 차감시간',
  proposed_cycle: '제안 주기',
  proposed_target_count: '제안 목표횟수',
  proposed_start_date: '제안 시작일',
  proposed_end_date: '제안 종료일',
  cycle: '주기',
  target_count: '목표횟수',
  period_type: '주기',
  check_date: '날짜',
  start_date: '적용시작일',
  end_date: '적용종료일',
  requires_parent_confirm: '부모개별확인',
  is_active: '사용여부',
  status: '상태',
  result: '결과',
  confirm_status: '확인상태',
  confirmed_by: '확인자',
  confirmed_at: '확인일시',
  confirm_note: '확인메모',
  money_status: '용돈정산',
  time_status: '시간적용',
  amount: '금액',
  net_amount: '순금액',
  total_bonus_amount: '총보너스금액',
  total_penalty_amount: '총벌금금액',
  deducted_from_regular: '정기용돈차감',
  net_minutes: '순시간',
  total_bonus_minutes: '총보너스시간',
  total_penalty_minutes: '총차감시간',
  item_count: '항목건수',
  entry_type: '유형',
  entry_date: '일자',
  settlement_status: '정산상태',
  settled_by: '정산처리자',
  period_week_start: '정산주차',
  pay_day: '지급일',
  pay_time_hhmm: '지급시각',
  rejection_reason: '반려사유',
  target_week_start: '적용주차',
  requested_by: '요청자',
  reviewed_by: '처리자',
  child_note: '자녀메모',
  source_person: '출처',
  source_device: '출처',
  created_by_role: '작성구분',
  created_by_name: '작성자',
  note: '메모',
  memo: '메모',
};

const HIDDEN_DIFF_FIELDS = new Set([
  'id',
  'item_id',
  'entity_id',
  'approved_item_id',
  'money_settlement_id',
  'time_request_id',
  'linked_allowance_entry_id',
  'linked_adjustment_id',
  'linked_rule_id',
  'linked_key',
  'linked_settlement_id',
  'period_key',
  'week_start',
  'sort_order',
  'created_at',
  'updated_at',
  'updated_by',
  'created_by',
  'archived_at',
  'confirmed_at',
  'reviewed_at',
  'requested_at',
  'settled_at',
  'last_generated_key',
]);

const DIFF_FIELD_PRIORITY = [
  'snapshot_title',
  'title',
  'child_id',
  'result',
  'confirm_status',
  'money_status',
  'time_status',
  'status',
  'settlement_status',
  'check_date',
  'entry_date',
  'period_type',
  'cycle',
  'target_count',
  'proposed_cycle',
  'proposed_target_count',
  'amount',
  'net_amount',
  'bonus_amount',
  'penalty_amount',
  'snapshot_bonus_amount',
  'snapshot_penalty_amount',
  'net_minutes',
  'bonus_minutes',
  'penalty_minutes',
  'snapshot_bonus_minutes',
  'snapshot_penalty_minutes',
];

const ROLE_LABELS = {
  parent: '부모',
  child: '자녀',
  system: '시스템',
};

function formatDiffValue(field, raw, children = []) {
  if (raw == null || raw === '') return '없음';
  if (field === 'child_id') {
    const found = (children || []).find((c) => Number(c.id) === Number(raw));
    return found ? found.name : `#${raw}`;
  }
  const str = String(raw);
  if (field === 'cycle' || field === 'period_type' || field === 'proposed_cycle') {
    return CYCLE_LABELS[str] || str;
  }
  if (
    field === 'result' ||
    field === 'confirm_status' ||
    field === 'money_status' ||
    field === 'time_status' ||
    field === 'status' ||
    field === 'settlement_status'
  ) {
    return STATUS_META[str]?.[0] || str;
  }
  if (field === 'entry_type') return ENTRY_TYPE_LABELS[str] || str;
  if (field === 'source' || field === 'source_device') return SOURCE_LABELS[str] || str;
  if (field === 'created_by_role' || field === 'requested_by_role' || field === 'actor_role') {
    return ROLE_LABELS[str] || str;
  }
  if (field === 'requires_parent_confirm') {
    return Number(raw) === 1 || raw === true ? '개별 승인' : '정산 시 묶음';
  }
  if (field === 'is_active') {
    return Number(raw) === 1 || raw === true ? '사용' : '보관';
  }
  if (field === 'deducted_from_regular') {
    return Number(raw) === 1 || raw === true ? '차감' : '미차감';
  }
  if (field === 'amount' || field.endsWith('_amount')) {
    const n = Number(raw);
    return Number.isFinite(n) ? `${n.toLocaleString('ko-KR')}원` : str;
  }
  if (field.endsWith('_minutes')) {
    const n = Number(raw);
    return Number.isFinite(n) ? `${n.toLocaleString('ko-KR')}분` : str;
  }
  if (field === 'target_count' || field === 'proposed_target_count') {
    const n = Number(raw);
    return Number.isFinite(n) ? `${n}회` : str;
  }
  if (field === 'item_count') {
    const n = Number(raw);
    return Number.isFinite(n) ? `${n}건` : str;
  }
  if (field.endsWith('_at') && /^\d{12,13}$/.test(str)) {
    return formatKstDateTime(Number(str));
  }
  return str;
}

const CHECK_UPDATE_NOISE_FIELDS = new Set([
  'money_status',
  'time_status',
  'confirmed_by',
  'confirm_status',
  'child_id',
]);

function safeParseObj(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function getKstYmd(epochMs) {
  const n = Number(epochMs);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n + 9 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function isNoopNonePair(bRaw, aRaw) {
  const empty = (v) => v == null || v === '' || v === 'none';
  return empty(bRaw) && empty(aRaw);
}

export function renderDiffSummary(diffJson, { children = [], excludeFields = null } = {}) {
  try {
    const arr = typeof diffJson === 'string' ? JSON.parse(diffJson) : diffJson;
    if (!Array.isArray(arr) || arr.length === 0) return '<span class="muted">변경 항목 없음</span>';
    const filtered = arr.filter(
      (d) =>
        !HIDDEN_DIFF_FIELDS.has(d.field) &&
        !(excludeFields && excludeFields.has(d.field)) &&
        !isNoopNonePair(d.before, d.after)
    );
    if (filtered.length === 0) return '<span class="muted">내부 상태 갱신</span>';
    const sorted = [...filtered].sort((a, b) => {
      const ia = DIFF_FIELD_PRIORITY.indexOf(a.field);
      const ib = DIFF_FIELD_PRIORITY.indexOf(b.field);
      return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    });
    const maxChips = 6;
    const chips = sorted.slice(0, maxChips).map((d) => {
      const label = DIFF_FIELD_LABELS[d.field] || d.label || d.field;
      const b = formatDiffValue(d.field, d.before, children);
      const a = formatDiffValue(d.field, d.after, children);
      return `<span class="praise-diff-chip">${escapeHtml(label)}: ${escapeHtml(b)} → ${escapeHtml(a)}</span>`;
    });
    if (sorted.length > maxChips) {
      chips.push(`<span class="praise-diff-chip">외 ${sorted.length - maxChips}건</span>`);
    }
    return chips.join('');
  } catch {
    return '';
  }
}

export function renderAuditSummary(log, { children = [] } = {}) {
  if (!log) return '';
  const before = safeParseObj(log.before_json);
  const after = safeParseObj(log.after_json);
  const obj = after || before || {};
  const diffRaw = safeParseObj(log.diff_json);
  const diffArr = Array.isArray(diffRaw) ? diffRaw : [];
  const childId = log.child_id ?? obj.child_id;
  const childName =
    log.child_name ||
    (childId != null ? children.find((c) => Number(c.id) === Number(childId))?.name : '') ||
    '';
  const isChildInActorCols =
    Boolean(childName) && (childName === log.actor_name || childName === log.requested_by_name);
  const chip = (text) => `<span class="praise-diff-chip">${escapeHtml(text)}</span>`;
  const whoPrefix = childName && !isChildInActorCols ? [childName] : [];

  const entity = log.entity_type;
  const action = log.action;

  if (entity === 'praise_check') {
    const title = obj.snapshot_title || obj.title || diffArr.find((d) => d.field === 'snapshot_title')?.after || diffArr.find((d) => d.field === 'snapshot_title')?.before || '';
    const resVal = obj.result || '';
    const resLabel = resVal === 'achieved' ? '달성' : resVal === 'missed' ? '미달성' : '';
    const logYmd = getKstYmd(log.created_at);
    const dateNote = obj.check_date && logYmd && obj.check_date !== logYmd ? formatShortDateNoWeekday(obj.check_date) : '';

    if (action === 'check' || action === 'create') {
      const text = [...whoPrefix, title, resLabel, dateNote].filter(Boolean).join(' · ');
      return text ? chip(text) : renderDiffSummary(diffArr, { children });
    }
    if (action === 'uncheck' || action === 'delete') {
      const cancelLabel = resLabel ? `${resLabel} 취소` : '체크 취소';
      const text = [...whoPrefix, title, cancelLabel, dateNote].filter(Boolean).join(' · ');
      return text ? chip(text) : renderDiffSummary(diffArr, { children });
    }
    if (action === 'approve' || action === 'reject') {
      const text = [...whoPrefix, title, resLabel, dateNote].filter(Boolean).join(' · ');
      return text ? chip(text) : renderDiffSummary(diffArr, { children });
    }
    if (action === 'update') {
      const meaningful = diffArr.filter(
        (d) => !HIDDEN_DIFF_FIELDS.has(d.field) && !CHECK_UPDATE_NOISE_FIELDS.has(d.field) && !isNoopNonePair(d.before, d.after)
      );
      const excludeFields = meaningful.length > 0 ? CHECK_UPDATE_NOISE_FIELDS : null;
      const head = [...whoPrefix, title, dateNote].filter(Boolean).join(' · ');
      return `${head ? chip(head) : ''}${renderDiffSummary(diffArr, { children, excludeFields })}`;
    }
  }

  if (entity === 'praise_item') {
    const title = obj.title || '';
    if (action === 'create' || action === 'archive' || action === 'restore' || action === 'delete') {
      const target = childName && obj.child_id != null ? childName : '공통';
      const text = [target, title].filter(Boolean).join(' · ');
      return text ? chip(text) : renderDiffSummary(diffArr, { children });
    }
    if (action === 'update' || action === 'bulk_import') {
      const hasTitleChange = diffArr.some((d) => d.field === 'title');
      const head = !hasTitleChange && title ? chip(title) : '';
      return `${head}${renderDiffSummary(diffArr, { children })}`;
    }
  }

  if (entity === 'praise_item_request') {
    const title = obj.title || '';
    const text = [...whoPrefix, title].filter(Boolean).join(' · ');
    if (text && action !== 'update') return chip(text);
  }

  if (entity === 'money_settlement') {
    const net = obj.net_amount != null ? formatWonSigned(obj.net_amount) : '';
    const wk = obj.period_week_start ? `${formatShortDateNoWeekday(obj.period_week_start)}주` : '';
    const text = [...whoPrefix, net, wk].filter(Boolean).join(' · ');
    if (text && action !== 'update') return chip(text);
  }

  if (entity === 'time_request') {
    const mins = Number(obj.net_minutes || 0);
    const minText = mins !== 0 ? `${mins > 0 ? '+' : '−'}${Math.abs(mins).toLocaleString('ko-KR')}분` : '';
    const wk = obj.target_week_start ? `${formatShortDateNoWeekday(obj.target_week_start)}주` : '';
    const text = [...whoPrefix, minText, wk].filter(Boolean).join(' · ');
    if (text && action !== 'update') return chip(text);
  }

  if (entity === 'allowance_rule' || entity === 'allowance_entry') {
    const title = obj.title || '';
    const amt = obj.amount != null ? formatWonSigned(obj.amount) : '';
    if (action !== 'update') {
      const text = [...whoPrefix, title, amt].filter(Boolean).join(' · ');
      if (text) return chip(text);
    } else if (title && !diffArr.some((d) => d.field === 'title')) {
      return `${chip(title)}${renderDiffSummary(diffArr, { children })}`;
    }
  }

  return renderDiffSummary(log.diff_json, { children });
}

export function formatRemindIntervalLabel(minutes) {
  const m = Number(minutes || 120);
  if (m >= 60 && m % 60 === 0) return `${m / 60}시간마다`;
  return `${m}분마다`;
}

export const REMIND_TARGET_LABELS = {
  child: '자녀만',
  parent: '부모만',
  both: '둘 다',
};

export function parseRemindDaysCsv(csv = '0,1,2,3,4,5,6') {
  const arr = String(csv || '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  return arr.length ? Array.from(new Set(arr)).sort((a, b) => a - b) : [0, 1, 2, 3, 4, 5, 6];
}

export function formatRemindDaysShort(daysOrCsv) {
  const arr = Array.isArray(daysOrCsv)
    ? Array.from(new Set(daysOrCsv.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))).sort((a, b) => a - b)
    : parseRemindDaysCsv(daysOrCsv);
  const key = arr.join(',');
  if (key === '0,1,2,3,4,5,6') return '매일';
  if (key === '1,2,3,4,5') return '평일';
  if (key === '0,6') return '주말';
  return arr.map((d) => WEEKDAY_KO[d] || '').filter(Boolean).join('·');
}

