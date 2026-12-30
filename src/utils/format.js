export function formatClock(totalSeconds) {
  const neg = totalSeconds < 0;
  const abs = Math.abs(Math.floor(totalSeconds));
  const h = Math.floor(abs / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const s = abs % 60;
  const p = (n) => String(n).padStart(2, '0');
  const core = h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
  return neg ? `-${core}` : core;
}

export function formatMinutesLabel(minutes) {
  const neg = minutes < 0;
  const abs = Math.abs(Math.round(minutes));
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  const prefix = neg ? '-' : '';
  if (h > 0 && m > 0) return `${prefix}${h}시간 ${m}분`;
  if (h > 0) return `${prefix}${h}시간`;
  return `${prefix}${m}분`;
}

export function formatSecondsSummary(totalSeconds) {
  const neg = totalSeconds < 0;
  const abs = Math.abs(Math.round(totalSeconds));
  const h = Math.floor(abs / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const s = abs % 60;
  const prefix = neg ? '-' : '';
  if (h > 0) return `${prefix}${h}시간 ${m}분`;
  if (m > 0) return `${prefix}${m}분${abs < 300 && s > 0 ? ` ${s}초` : ''}`;
  return `${prefix}${s}초`;
}

export function formatKstTime(epochMs) {
  const kst = new Date(epochMs + 9 * 3600 * 1000);
  const h = String(kst.getUTCHours()).padStart(2, '0');
  const m = String(kst.getUTCMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

export function formatKstDateTime(epochMs) {
  const kst = new Date(epochMs + 9 * 3600 * 1000);
  const mo = kst.getUTCMonth() + 1;
  const d = kst.getUTCDate();
  const h = String(kst.getUTCHours()).padStart(2, '0');
  const m = String(kst.getUTCMinutes()).padStart(2, '0');
  return `${mo}/${d} ${h}:${m}`;
}

export function formatKstDateKey(epochMs) {
  const kst = new Date(epochMs + 9 * 3600 * 1000);
  const y = kst.getUTCFullYear();
  const mo = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(kst.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

export function formatKstDayLabel(epochMs) {
  const kst = new Date(epochMs + 9 * 3600 * 1000);
  const mo = kst.getUTCMonth() + 1;
  const d = kst.getUTCDate();
  const weekdays = ['일', '월', '화', '수', '목', '금', '토'];
  return `${mo}/${d}(${weekdays[kst.getUTCDay()]})`;
}

export function formatYmdDayLabel(ymd) {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(ymd || '');
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  const weekdays = ['일', '월', '화', '수', '목', '금', '토'];
  return `${dt.getUTCMonth() + 1}/${dt.getUTCDate()}(${weekdays[dt.getUTCDay()]})`;
}

export function parseYmdKstMidnightMs(ymd) {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return 0;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0) - 9 * 3600 * 1000;
}

export function getTodayKstDateStr() {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  const y = kst.getUTCFullYear();
  const m = String(kst.getUTCMonth() + 1).padStart(2, '0');
  const d = String(kst.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const OVERTIME_GRACE_SECONDS = 60;

export function computeOvertimeSeconds(totalSeconds, plannedMinutes) {
  const plannedSeconds = Math.max(0, Number(plannedMinutes || 0)) * 60;
  const rawOver = Math.max(0, Number(totalSeconds || 0) - plannedSeconds);
  return rawOver > OVERTIME_GRACE_SECONDS ? rawOver : 0;
}

