export const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function getKstParts(utcMs = Date.now()) {
  const d = new Date(utcMs + KST_OFFSET_MS);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const dayOfWeek = d.getUTCDay(); // 0=Sun..6=Sat
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  const second = d.getUTCSeconds();
  const dateStr = `${year}-${pad2(month)}-${pad2(day)}`;
  return {
    year,
    month,
    day,
    dayOfWeek,
    hour,
    minute,
    second,
    dateStr,
    hhmm: `${pad2(hour)}:${pad2(minute)}`,
  };
}

export function parseDateStrUtcMidnightKst(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Date.UTC(y, m - 1, d, 0, 0, 0, 0) - KST_OFFSET_MS;
}

export function addDaysToDateStr(dateStr, days) {
  const ms = parseDateStrUtcMidnightKst(dateStr) + days * DAY_MS;
  return getKstParts(ms).dateStr;
}

export const WEEKDAY_SHORT_KO = ['일', '월', '화', '수', '목', '금', '토'];

export function getWeekStartForDay(input = Date.now(), weekStartDay = 1) {
  let parts;
  if (typeof input === 'string') {
    parts = getKstParts(parseDateStrUtcMidnightKst(input));
  } else {
    parts = getKstParts(input);
  }
  const startDow = ((Number(weekStartDay) % 7) + 7) % 7;
  const diff = -((parts.dayOfWeek - startDow + 7) % 7);
  return addDaysToDateStr(parts.dateStr, diff);
}

export function getWeekStart(input = Date.now()) {
  return getWeekStartForDay(input, 1);
}

export function getPrevWeekStart(weekStartStr) {
  return addDaysToDateStr(weekStartStr, -7);
}

export function getNextWeekStart(weekStartStr) {
  return addDaysToDateStr(weekStartStr, 7);
}

export function getWeekEndDateStr(weekStartStr) {
  return addDaysToDateStr(weekStartStr, 6);
}

export function getWeekUtcRange(weekStartStr) {
  const startMs = parseDateStrUtcMidnightKst(weekStartStr);
  const endMs = startMs + 7 * DAY_MS;
  return { startMs, endMs };
}

export function formatShortDate(dateStr) {
  const [, m, d] = dateStr.split('-').map(Number);
  return `${m}/${d}`;
}

export function formatWeekRangeForDayKo(weekStartStr, weekStartDay = null) {
  const endStr = getWeekEndDateStr(weekStartStr);
  const startDow =
    weekStartDay != null
      ? ((Number(weekStartDay) % 7) + 7) % 7
      : getKstParts(parseDateStrUtcMidnightKst(weekStartStr)).dayOfWeek;
  const endDow = (startDow + 6) % 7;
  return `${formatShortDate(weekStartStr)}(${WEEKDAY_SHORT_KO[startDow]})~${formatShortDate(endStr)}(${WEEKDAY_SHORT_KO[endDow]})`;
}

export function formatWeekRangeKo(weekStartStr) {
  return formatWeekRangeForDayKo(weekStartStr, 1);
}

export function isWeekendKst(utcMs = Date.now()) {
  const { dayOfWeek } = getKstParts(utcMs);
  return dayOfWeek === 0 || dayOfWeek === 6;
}

export function isSundayAfter20Kst(utcMs = Date.now()) {
  const { dayOfWeek, hour } = getKstParts(utcMs);
  return dayOfWeek === 0 && hour >= 20;
}

export function formatDurationKo(totalSeconds) {
  const sign = totalSeconds < 0 ? '-' : '';
  const abs = Math.abs(Math.round(totalSeconds));
  const hours = Math.floor(abs / 3600);
  const mins = Math.floor((abs % 3600) / 60);
  const secs = abs % 60;
  if (hours > 0) {
    return `${sign}${hours}시간 ${mins}분`;
  }
  if (mins > 0) {
    return `${sign}${mins}분${secs > 0 && abs < 300 ? ` ${secs}초` : ''}`;
  }
  return `${sign}${secs}초`;
}

export function formatMinutesKo(minutes) {
  const sign = minutes < 0 ? '-' : '';
  const abs = Math.abs(Math.round(minutes));
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  if (h > 0 && m > 0) return `${sign}${h}시간 ${m}분`;
  if (h > 0) return `${sign}${h}시간`;
  return `${sign}${m}분`;
}

export const OVERTIME_GRACE_SECONDS = 60;

export function computeOvertimeSeconds(totalSeconds, plannedMinutes) {
  const plannedSeconds = Math.max(0, Number(plannedMinutes || 0)) * 60;
  const rawOver = Math.max(0, Number(totalSeconds || 0) - plannedSeconds);
  return rawOver > OVERTIME_GRACE_SECONDS ? rawOver : 0;
}

