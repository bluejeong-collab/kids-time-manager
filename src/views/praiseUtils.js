import { escapeHtml } from '../utils/format.js';
import { STATUS_ICONS } from '../utils/icons.js';

export const CYCLE_LABELS = {
  daily: '일간',
  weekly: '주간(일별)',
  monthly: '월간(일별)',
  once: '수시',
};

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
  apply_time: '시간적용',
  bulk_import: '엑셀일괄',
};

export const ENTITY_LABELS = {
  praise_item: '칭찬항목',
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

export function renderDiffSummary(diffJson) {
  try {
    const arr = typeof diffJson === 'string' ? JSON.parse(diffJson) : diffJson;
    if (!Array.isArray(arr) || arr.length === 0) return '<span class="muted">변경 필드 없음</span>';
    return arr
      .slice(0, 5)
      .map((d) => {
        const b = d.before == null || d.before === '' ? '없음' : String(d.before);
        const a = d.after == null || d.after === '' ? '없음' : String(d.after);
        return `<span class="praise-diff-chip">${escapeHtml(d.label || d.field)}: ${escapeHtml(b)} → ${escapeHtml(a)}</span>`;
      })
      .join('');
  } catch {
    return '';
  }
}

export function formatRemindIntervalLabel(minutes) {
  const m = Number(minutes || 120);
  if (m >= 60 && m % 60 === 0) return `${m / 60}시간마다`;
  return `${m}분마다`;
}
