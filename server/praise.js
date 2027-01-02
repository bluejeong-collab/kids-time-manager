import { db, getSettings, ensureWeekLedger, getChildById, getAllChildren, getChildBankAccounts } from './db.js';
import {
  getKstParts,
  getWeekStart,
  getWeekStartForDay,
  getNextWeekStart,
  addDaysToDateStr,
  formatWeekRangeKo,
  formatWeekRangeForDayKo,
  formatMinutesKo,
} from './time.js';
import { dispatchEventAlerts } from './push.js';
import { getKrPublicHoliday } from './krHolidays.js';

export const WEEKDAY_KO = ['일', '월', '화', '수', '목', '금', '토'];
export const VALID_ACCOUNT_TYPES = ['youth_card', 'kids_account', 'other'];
export const ACCOUNT_TYPE_DEFAULT_LABELS = {
  youth_card: '유스카드',
  kids_account: '아이통장',
  other: '은행계좌',
};

export const VALID_CYCLES = ['daily', 'weekly', 'monthly', 'once'];
export const VALID_REMIND_TARGETS = ['child', 'parent', 'both'];
export const DEFAULT_REMIND_DAYS = '0,1,2,3,4,5,6';
export const CYCLE_LABELS = {
  daily: '일간',
  weekly: '주간',
  monthly: '월간',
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

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidDateStr(val) {
  return DATE_RE.test(String(val || '').trim());
}

export function isValidMonthStr(val) {
  return MONTH_RE.test(String(val || '').trim());
}

export function isValidHhmm(val) {
  return HHMM_RE.test(String(val || '').trim());
}

export function hhmmToMinutes(hhmm) {
  const m = String(hhmm || '').trim().match(HHMM_RE);
  if (!m) return -1;
  return Number(m[1]) * 60 + Number(m[2]);
}

function formatShortDateWithDowKo(dateStr) {
  if (!isValidDateStr(dateStr)) return String(dateStr || '');
  const [y, mo, d] = dateStr.split('-').map(Number);
  const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  return `${mo}/${d}(${WEEKDAY_KO[dow] || ''})`;
}

export function normalizeRemindDays(raw, fallback = DEFAULT_REMIND_DAYS) {
  if (raw === undefined || raw === null) return fallback || DEFAULT_REMIND_DAYS;
  const list = Array.isArray(raw)
    ? raw
    : String(raw)
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x !== '');
  if (list.length === 0) {
    throw createPraiseError(400, '최소 1개 이상의 알림 요일을 선택해 주세요.');
  }
  const set = new Set();
  for (const el of list) {
    const n = Number(el);
    if (!Number.isInteger(n) || n < 0 || n > 6) {
      throw createPraiseError(400, '알림 요일은 0(일)~6(토) 사이의 숫자여야 합니다.');
    }
    set.add(n);
  }
  return Array.from(set).sort((a, b) => a - b).join(',');
}

export function normalizeRemindTarget(raw, fallback = 'child') {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback || 'child';
  const val = String(raw).trim();
  if (!VALID_REMIND_TARGETS.includes(val)) {
    throw createPraiseError(400, '알림 대상은 자녀만(child), 부모만(parent), 둘 다(both) 중 하나여야 합니다.');
  }
  return val;
}

export function resolveEffectiveItemReminder(item, override = null) {
  const defaultEnabled = Boolean(item?.remind_enabled);
  const defaultTime = isValidHhmm(item?.remind_time_hhmm) ? String(item.remind_time_hhmm).trim() : '';
  const hasEnabledOverride = override != null && override.remind_enabled !== null && override.remind_enabled !== undefined;
  const hasTimeOverride = override != null && override.remind_time_hhmm !== null && override.remind_time_hhmm !== undefined && String(override.remind_time_hhmm).trim() !== '';
  const effectiveEnabled = hasEnabledOverride ? Boolean(Number(override.remind_enabled)) : defaultEnabled;
  const effectiveTime = hasTimeOverride && isValidHhmm(override.remind_time_hhmm)
    ? String(override.remind_time_hhmm).trim()
    : defaultTime;
  return {
    default_remind_enabled: defaultEnabled,
    default_remind_time_hhmm: defaultTime,
    remind_enabled: effectiveEnabled,
    remind_time_hhmm: effectiveTime,
    remind_days: String(item?.remind_days || DEFAULT_REMIND_DAYS),
    remind_target: VALID_REMIND_TARGETS.includes(item?.remind_target) ? item.remind_target : 'child',
    has_remind_override: Boolean(hasEnabledOverride || hasTimeOverride),
  };
}

export function createPraiseError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseNonNegInt(raw, label, defaultVal = 0, max = 10_000_000) {
  if (raw === undefined || raw === null || raw === '') return defaultVal;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw createPraiseError(400, `${label}은(는) 정수여야 합니다.`);
  }
  if (n < 0) {
    throw createPraiseError(400, `${label}은(는) 음수(-)를 입력할 수 없습니다.`);
  }
  if (n > max) {
    throw createPraiseError(400, `${label}이(가) 허용 범위(${max.toLocaleString()})를 초과했습니다.`);
  }
  return n;
}

function normalizeCycle(raw, defaultCycle = 'daily') {
  const val = String(raw || defaultCycle).trim();
  if (!VALID_CYCLES.includes(val)) {
    throw createPraiseError(400, '주기는 일간(daily), 주간(weekly), 월간(monthly), 수시(once) 중 하나여야 합니다.');
  }
  return val;
}

export function normalizeTargetCount(cycle, raw, fallback = 1) {
  if (cycle !== 'weekly' && cycle !== 'monthly') return 1;
  const max = cycle === 'weekly' ? 7 : 31;
  const source = raw == null || String(raw).trim() === '' ? fallback : raw;
  const n = Number(source);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw createPraiseError(
      400,
      `${cycle === 'weekly' ? '주간' : '월간'} 목표 횟수는 1~${max}회 사이의 정수여야 합니다.`
    );
  }
  return n;
}

function formatCycleKo(cycle, targetCount = 1) {
  const t = Math.max(1, Number(targetCount || 1));
  if (cycle === 'weekly') return `주 ${t}회`;
  if (cycle === 'monthly') return `월 ${t}회`;
  return CYCLE_LABELS[cycle] || cycle;
}

export function getPraiseCycleEndDay() {
  const s = getSettings() || {};
  const raw = Number.isInteger(Number(s.praise_cycle_end_day))
    ? Number(s.praise_cycle_end_day)
    : Number.isInteger(Number(s.praise_auto_settle_day))
      ? Number(s.praise_auto_settle_day)
      : 0;
  return ((raw % 7) + 7) % 7;
}

export function getPraiseWeekStartDay() {
  return (getPraiseCycleEndDay() + 1) % 7;
}

export function getPraiseWeekStart(input = Date.now()) {
  return getWeekStartForDay(input, getPraiseWeekStartDay());
}

export function formatPraiseWeekRangeKo(weekStartStr) {
  return formatWeekRangeForDayKo(weekStartStr, getPraiseWeekStartDay());
}

function computePeriodKey(cycle, checkDate) {
  if (cycle === 'weekly') return getPraiseWeekStart(checkDate);
  if (cycle === 'monthly') return checkDate.slice(0, 7);
  if (cycle === 'once') return 'once';
  return checkDate;
}

const AUDIT_FIELD_LABELS = {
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
  remind_enabled: '알림사용',
  remind_time_hhmm: '알림시각',
  remind_days: '알림요일',
  remind_target: '알림대상',
  is_active: '사용여부',
  status: '상태',
  result: '결과',
  confirm_status: '확인상태',
  confirmed_by: '확인자',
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
  note: '메모',
  memo: '메모',
};

const AUDIT_HIDDEN_FIELDS = new Set([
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

export function computeDiff(beforeObj, afterObj, keys = null) {
  const b = beforeObj || {};
  const a = afterObj || {};
  const allKeys = keys || Array.from(new Set([...Object.keys(b), ...Object.keys(a)]));
  const diffs = [];
  for (const k of allKeys) {
    if (AUDIT_HIDDEN_FIELDS.has(k)) continue;
    const bv = b[k] ?? null;
    const av = a[k] ?? null;
    if (JSON.stringify(bv) !== JSON.stringify(av)) {
      diffs.push({
        field: k,
        label: AUDIT_FIELD_LABELS[k] || k,
        before: bv,
        after: av,
      });
    }
  }
  return diffs;
}

export function writePraiseAuditLog({
  entityType,
  entityId = null,
  childId = null,
  action,
  requestedByRole = '',
  requestedByName = '',
  actorRole,
  actorName,
  source = 'web_ui',
  beforeObj = null,
  afterObj = null,
  diff = null,
  reason = '',
  nowMs = Date.now(),
}) {
  const resolvedDiff = diff ?? (beforeObj || afterObj ? computeDiff(beforeObj, afterObj) : []);
  db.prepare(
    `INSERT INTO praise_audit_logs
     (entity_type, entity_id, child_id, action, requested_by_role, requested_by_name,
      actor_role, actor_name, source, before_json, after_json, diff_json, reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    entityType,
    entityId ?? null,
    childId ?? null,
    action,
    requestedByRole || '',
    requestedByName || '',
    actorRole || 'parent',
    actorName || '',
    source || 'web_ui',
    beforeObj ? JSON.stringify(beforeObj) : null,
    afterObj ? JSON.stringify(afterObj) : null,
    JSON.stringify(resolvedDiff),
    String(reason || '').trim(),
    nowMs
  );
}

export function validatePraiseItemPayload(body, existing = null) {
  const title = body.title != null ? String(body.title).trim() : existing?.title || '';
  if (!title) throw createPraiseError(400, '항목명을 입력해 주세요.');
  if (title.length > 100) throw createPraiseError(400, '항목명은 100자 이하로 입력해 주세요.');

  const description = body.description != null ? String(body.description).trim() : existing?.description || '';
  const category = body.category != null ? String(body.category).trim() || '생활' : existing?.category || '생활';

  let childId = existing ? existing.child_id : null;
  if (body.child_id !== undefined) {
    if (body.child_id === null || body.child_id === '' || body.child_id === 'all' || body.child_id === '공통') {
      childId = null;
    } else {
      const parsedCid = Number(body.child_id);
      if (!Number.isInteger(parsedCid) || !getChildById(parsedCid)) {
        throw createPraiseError(400, '유효한 대상 자녀를 선택해 주세요.');
      }
      childId = parsedCid;
    }
  }

  // Defaults: bonus 500 won / 0 min, penalty 0 won / 0 min
  const bonusAmount = parseNonNegInt(
    body.bonus_amount,
    '보너스 금액',
    existing ? existing.bonus_amount : 500,
    1_000_000
  );
  const penaltyAmount = parseNonNegInt(
    body.penalty_amount,
    '벌금 금액',
    existing ? existing.penalty_amount : 0,
    1_000_000
  );
  const bonusMinutes = parseNonNegInt(
    body.bonus_minutes,
    '보너스 시간',
    existing ? existing.bonus_minutes : 0,
    1440
  );
  const penaltyMinutes = parseNonNegInt(
    body.penalty_minutes,
    '차감 시간',
    existing ? existing.penalty_minutes : 0,
    1440
  );

  if (bonusAmount === 0 && penaltyAmount === 0 && bonusMinutes === 0 && penaltyMinutes === 0) {
    throw createPraiseError(400, '칭찬 또는 벌금 중 최소 하나의 금액·시간을 0보다 크게 입력해 주세요.');
  }

  const cycle = normalizeCycle(body.cycle ?? existing?.cycle ?? 'daily');
  const fallbackTarget = existing && existing.cycle === cycle ? existing.target_count ?? 1 : 1;
  const targetCount = normalizeTargetCount(cycle, body.target_count, fallbackTarget);
  const todayKst = getKstParts().dateStr;
  const startDate =
    body.start_date != null && String(body.start_date).trim() !== ''
      ? String(body.start_date).trim()
      : existing?.start_date || todayKst;
  if (!isValidDateStr(startDate)) {
    throw createPraiseError(400, '적용 시작일 형식(YYYY-MM-DD)이 올바르지 않습니다.');
  }

  let endDate = existing ? existing.end_date : null;
  if (body.end_date !== undefined) {
    const rawEnd = String(body.end_date || '').trim();
    if (!rawEnd) {
      endDate = null;
    } else {
      if (!isValidDateStr(rawEnd)) {
        throw createPraiseError(400, '적용 종료일 형식(YYYY-MM-DD)이 올바르지 않습니다.');
      }
      endDate = rawEnd;
    }
  }
  if (endDate && endDate < startDate) {
    throw createPraiseError(400, '적용 종료일은 시작일보다 빠를 수 없습니다.');
  }

  const requiresParentConfirm =
    body.requires_parent_confirm != null
      ? body.requires_parent_confirm
        ? 1
        : 0
      : existing
        ? existing.requires_parent_confirm
        : 1;
  const remindEnabled =
    body.remind_enabled !== undefined
      ? body.remind_enabled
        ? 1
        : 0
      : existing
        ? existing.remind_enabled
          ? 1
          : 0
        : 0;
  let remindTimeHhmm = existing?.remind_time_hhmm ? String(existing.remind_time_hhmm).trim() : '';
  if (body.remind_time_hhmm !== undefined) {
    remindTimeHhmm = String(body.remind_time_hhmm || '').trim();
  }
  if (remindTimeHhmm && !isValidHhmm(remindTimeHhmm)) {
    throw createPraiseError(400, '알림 시각 형식(HH:MM)이 올바르지 않습니다.');
  }
  if (remindEnabled && !remindTimeHhmm) {
    throw createPraiseError(400, '알림을 켤 때는 알림 시각(HH:MM)을 입력해 주세요.');
  }
  const remindDays =
    body.remind_days !== undefined
      ? normalizeRemindDays(body.remind_days)
      : normalizeRemindDays(existing?.remind_days || DEFAULT_REMIND_DAYS);
  const remindTarget =
    body.remind_target !== undefined
      ? normalizeRemindTarget(body.remind_target)
      : normalizeRemindTarget(existing?.remind_target || 'child');
  const isActive =
    body.is_active != null ? (body.is_active ? 1 : 0) : existing ? existing.is_active : 1;
  const sortOrder =
    body.sort_order != null && Number.isInteger(Number(body.sort_order))
      ? Number(body.sort_order)
      : existing?.sort_order ?? 0;

  return {
    child_id: childId,
    title,
    description,
    category,
    bonus_amount: bonusAmount,
    penalty_amount: penaltyAmount,
    bonus_minutes: bonusMinutes,
    penalty_minutes: penaltyMinutes,
    cycle,
    target_count: targetCount,
    start_date: startDate,
    end_date: endDate,
    requires_parent_confirm: requiresParentConfirm,
    remind_enabled: remindEnabled,
    remind_time_hhmm: remindTimeHhmm,
    remind_days: remindDays,
    remind_target: remindTarget,
    is_active: isActive,
    sort_order: sortOrder,
  };
}

export function getAllPraiseItems({ includeInactive = true, childId = null } = {}) {
  const clauses = [];
  const params = [];
  if (!includeInactive) clauses.push('pi.is_active = 1');
  if (childId != null) {
    clauses.push('(pi.child_id IS NULL OR pi.child_id = ?)');
    params.push(childId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(
      `SELECT pi.*, c.name AS child_name
       FROM praise_items pi
       LEFT JOIN children c ON c.id = pi.child_id
       ${where}
       ORDER BY pi.is_active DESC, pi.sort_order ASC, pi.id ASC`
    )
    .all(...params);
}

export function getPraiseItemById(id) {
  return db
    .prepare(
      `SELECT pi.*, c.name AS child_name
       FROM praise_items pi
       LEFT JOIN children c ON c.id = pi.child_id
       WHERE pi.id = ?`
    )
    .get(id);
}

export function createPraiseItem(body, actorName, source = 'web_ui', nowMs = Date.now(), meta = {}) {
  const valid = validatePraiseItemPayload(body, null);
  const maxSort = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM praise_items').get().m || 0;
  const sortOrder = body.sort_order != null ? valid.sort_order : maxSort + 1;

  const info = db
    .prepare(
      `INSERT INTO praise_items
       (child_id, title, description, category, bonus_amount, penalty_amount, bonus_minutes, penalty_minutes,
        cycle, target_count, start_date, end_date, requires_parent_confirm,
        remind_enabled, remind_time_hhmm, remind_days, remind_target,
        is_active, sort_order, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      valid.child_id,
      valid.title,
      valid.description,
      valid.category,
      valid.bonus_amount,
      valid.penalty_amount,
      valid.bonus_minutes,
      valid.penalty_minutes,
      valid.cycle,
      valid.target_count,
      valid.start_date,
      valid.end_date,
      valid.requires_parent_confirm,
      valid.remind_enabled,
      valid.remind_time_hhmm,
      valid.remind_days,
      valid.remind_target,
      valid.is_active,
      sortOrder,
      actorName,
      actorName,
      nowMs,
      nowMs
    );

  const created = getPraiseItemById(Number(info.lastInsertRowid));
  writePraiseAuditLog({
    entityType: 'praise_item',
    entityId: created.id,
    childId: created.child_id,
    action: meta.action || 'create',
    requestedByRole: meta.requestedByRole || 'parent',
    requestedByName: meta.requestedByName || actorName,
    actorRole: 'parent',
    actorName,
    source,
    beforeObj: null,
    afterObj: created,
    reason: meta.reason || '',
    nowMs,
  });
  return created;
}

export function updatePraiseItem(id, body, actorName, source = 'web_ui', nowMs = Date.now(), meta = {}) {
  const existing = getPraiseItemById(id);
  if (!existing) throw createPraiseError(404, '칭찬 항목을 찾을 수 없습니다.');
  const valid = validatePraiseItemPayload(body, existing);
  const archivedAt = valid.is_active ? null : existing.archived_at || nowMs;

  db.prepare(
    `UPDATE praise_items
     SET child_id = ?, title = ?, description = ?, category = ?,
         bonus_amount = ?, penalty_amount = ?, bonus_minutes = ?, penalty_minutes = ?,
         cycle = ?, target_count = ?, start_date = ?, end_date = ?, requires_parent_confirm = ?,
         remind_enabled = ?, remind_time_hhmm = ?, remind_days = ?, remind_target = ?,
         is_active = ?, sort_order = ?, updated_by = ?, updated_at = ?, archived_at = ?
     WHERE id = ?`
  ).run(
    valid.child_id,
    valid.title,
    valid.description,
    valid.category,
    valid.bonus_amount,
    valid.penalty_amount,
    valid.bonus_minutes,
    valid.penalty_minutes,
    valid.cycle,
    valid.target_count,
    valid.start_date,
    valid.end_date,
    valid.requires_parent_confirm,
    valid.remind_enabled,
    valid.remind_time_hhmm,
    valid.remind_days,
    valid.remind_target,
    valid.is_active,
    valid.sort_order,
    actorName,
    nowMs,
    archivedAt,
    id
  );

  const updated = getPraiseItemById(id);
  writePraiseAuditLog({
    entityType: 'praise_item',
    entityId: id,
    childId: updated.child_id,
    action: meta.action || 'update',
    requestedByRole: meta.requestedByRole || 'parent',
    requestedByName: meta.requestedByName || actorName,
    actorRole: 'parent',
    actorName,
    source,
    beforeObj: existing,
    afterObj: updated,
    reason: meta.reason || '',
    nowMs,
  });
  return updated;
}

export function archivePraiseItem(id, actorName, source = 'web_ui', nowMs = Date.now()) {
  const existing = getPraiseItemById(id);
  if (!existing) throw createPraiseError(404, '칭찬 항목을 찾을 수 없습니다.');
  db.prepare(
    'UPDATE praise_items SET is_active = 0, archived_at = ?, updated_by = ?, updated_at = ? WHERE id = ?'
  ).run(nowMs, actorName, nowMs, id);
  const updated = getPraiseItemById(id);
  writePraiseAuditLog({
    entityType: 'praise_item',
    entityId: id,
    childId: existing.child_id,
    action: 'archive',
    requestedByRole: 'parent',
    requestedByName: actorName,
    actorRole: 'parent',
    actorName,
    source,
    beforeObj: existing,
    afterObj: updated,
    reason: '항목 보관(비활성화)',
    nowMs,
  });
  return updated;
}

export function restorePraiseItem(id, actorName, source = 'web_ui', nowMs = Date.now()) {
  const existing = getPraiseItemById(id);
  if (!existing) throw createPraiseError(404, '칭찬 항목을 찾을 수 없습니다.');
  db.prepare(
    'UPDATE praise_items SET is_active = 1, archived_at = NULL, updated_by = ?, updated_at = ? WHERE id = ?'
  ).run(actorName, nowMs, id);
  const updated = getPraiseItemById(id);
  writePraiseAuditLog({
    entityType: 'praise_item',
    entityId: id,
    childId: existing.child_id,
    action: 'restore',
    requestedByRole: 'parent',
    requestedByName: actorName,
    actorRole: 'parent',
    actorName,
    source,
    beforeObj: existing,
    afterObj: updated,
    reason: '항목 복원(재활성화)',
    nowMs,
  });
  return updated;
}

// ---------- Settlement Window Policy ----------
// Configurable 7-day praise cycle: week runs (endDay+1)%7 .. endDay, opens at openDay openTime (or all day on holiday), auto-requests on endDay autoTime
export function getSettlementWindowStatus(childId, nowMs = Date.now()) {
  const cfg = getAutoSettleSettings();
  const endDay = cfg.praise_cycle_end_day;
  const weekStartDay = cfg.praise_week_start_day;
  const openDay = cfg.praise_settle_open_day;
  const openTime = cfg.praise_settle_open_time_hhmm;
  const holidayEarlyOpen = cfg.praise_settle_holiday_early_open;
  const autoEnabled = cfg.praise_auto_settle_enabled;
  const autoTime = cfg.praise_auto_settle_time_hhmm;

  const kst = getKstParts(nowMs);
  const weekStart = getWeekStartForDay(nowMs, weekStartDay);
  const weekEnd = addDaysToDateStr(weekStart, 6);
  const openOffset = (openDay - weekStartDay + 7) % 7;
  const openDateStr = addDaysToDateStr(weekStart, openOffset);

  const openDayKo = WEEKDAY_KO[openDay] || '금';
  const endDayKo = WEEKDAY_KO[endDay] || '일';

  // 부모님이 등록한 쉬는 날 우선, 없으면 법정 공휴일 자동 인식
  const publicHolidayTitle = getKrPublicHoliday(kst.dateStr);
  const holidayRow =
    db
      .prepare('SELECT id, title FROM holidays WHERE child_id = ? AND holiday_date = ? LIMIT 1')
      .get(childId, kst.dateStr) || (publicHolidayTitle ? { id: null, title: publicHolidayTitle } : null);
  const isHolidayToday = Boolean(holidayRow);

  const closeDateStr = weekEnd;
  const closeTime = autoEnabled ? autoTime : '23:59';
  const isAfterAutoSettle = Boolean(
    autoEnabled &&
      (kst.dateStr > closeDateStr || (kst.dateStr === closeDateStr && kst.hhmm >= autoTime))
  );

  let windowAllowed = false;
  let isHolidayEarlyOpen = false;
  let windowMode = 'weekday_locked';

  if (kst.dateStr > openDateStr) {
    windowAllowed = true;
    windowMode = openDay === 5 && endDay === 0 ? 'weekend' : 'open_period';
  } else if (kst.dateStr === openDateStr) {
    if (holidayEarlyOpen && isHolidayToday) {
      windowAllowed = true;
      isHolidayEarlyOpen = true;
      windowMode = openDay === 5 ? 'holiday_friday' : 'holiday_open';
    } else if (kst.hhmm >= openTime) {
      windowAllowed = true;
      windowMode = openDay === 5 ? 'friday_evening' : 'open_day';
    }
  } else if (holidayEarlyOpen && isHolidayToday) {
    windowAllowed = true;
    isHolidayEarlyOpen = true;
    windowMode = 'holiday_open';
  }

  const startDateForRange = isHolidayEarlyOpen ? kst.dateStr : openDateStr;
  const startTimeForRange = isHolidayEarlyOpen ? '00:00' : openTime;
  const windowRangeLabel =
    startDateForRange === closeDateStr
      ? `${formatShortDateWithDowKo(startDateForRange)} ${startTimeForRange} ~ ${closeTime}`
      : `${formatShortDateWithDowKo(startDateForRange)} ${startTimeForRange} ~ ${formatShortDateWithDowKo(closeDateStr)} ${closeTime}`;

  let windowLabel = '';
  if (isHolidayEarlyOpen) {
    windowLabel = `휴일(${holidayRow.title}) 조기 오픈 · ${windowRangeLabel}${autoEnabled ? ' (자동 정산 전)' : ''}`;
  } else if (isAfterAutoSettle) {
    windowLabel = `자동 정산(${formatShortDateWithDowKo(closeDateStr)} ${autoTime}) 이후 · 추가 요청 가능`;
  } else if (windowAllowed) {
    windowLabel = `정산 가능: ${windowRangeLabel}${autoEnabled ? ' (자동 정산 전)' : ''}`;
  } else {
    windowLabel = `정산 가능: ${windowRangeLabel}${autoEnabled ? ' (자동 정산 전)' : ''}`;
  }

  const openMoneyReq = db
    .prepare(
      `SELECT id, status, net_amount, item_count, requested_at
       FROM money_settlements
       WHERE child_id = ? AND status = 'requested'
       ORDER BY id DESC LIMIT 1`
    )
    .get(childId);
  const openTimeReq = db
    .prepare(
      `SELECT id, status, net_minutes, item_count, target_week_start, requested_at
       FROM time_requests
       WHERE child_id = ? AND status = 'requested'
       ORDER BY id DESC LIMIT 1`
    )
    .get(childId);

  const eligibleMoneyCount = getEligibleMoneyChecks(childId).length;
  const eligibleTimeCount = getEligibleTimeChecks(childId).length;
  const hasOpenRequest = Boolean(openMoneyReq || openTimeReq);
  const hasUnrequestedEligible = eligibleMoneyCount > 0 || eligibleTimeCount > 0;

  // Allow re-requesting after partial settlements or weekend new approvals; block only when an open request already covers all eligible items
  const waitingWithoutNewItems = hasOpenRequest && !hasUnrequestedEligible;
  const canRequest = windowAllowed && !waitingWithoutNewItems;

  let blockReason = null;
  if (waitingWithoutNewItems) {
    blockReason = '정산 요청이 부모님 검토 대기 중입니다';
  } else if (!windowAllowed) {
    blockReason = windowLabel;
  }

  return {
    allowed: windowAllowed,
    can_request: canRequest,
    already_requested_this_week: waitingWithoutNewItems,
    has_open_request: hasOpenRequest,
    existing_settlement: openMoneyReq || null,
    existing_time_request: openTimeReq || null,
    mode: windowMode,
    label: windowLabel,
    window_range_label: windowRangeLabel,
    open_date: startDateForRange,
    open_time_effective: startTimeForRange,
    close_date: closeDateStr,
    close_time_hhmm: closeTime,
    is_after_auto_settle: isAfterAutoSettle,
    block_reason: blockReason,
    week_start: weekStart,
    week_end: weekEnd,
    week_label: formatWeekRangeForDayKo(weekStart, weekStartDay),
    week_start_day: weekStartDay,
    cycle_end_day: endDay,
    open_day: openDay,
    open_time_hhmm: openTime,
    auto_settle_enabled: autoEnabled,
    auto_settle_time_hhmm: autoTime,
    is_holiday_today: isHolidayToday,
    is_holiday_early_open: isHolidayEarlyOpen,
  };
}

// ---------- Daily Check Logic ----------
function computeInitialMoneyTimeStatuses(item, result, actorRole = 'child') {
  // Parent direct checks are immediately approved; child checks always wait for parent confirmation.
  const confirmStatus = actorRole === 'parent' ? 'approved' : 'pending';

  let moneyAmount = 0;
  let timeMinutes = 0;
  if (result === 'achieved') {
    moneyAmount = item.bonus_amount;
    timeMinutes = item.bonus_minutes;
  } else {
    moneyAmount = item.penalty_amount;
    timeMinutes = item.penalty_minutes;
  }

  const moneyStatus = moneyAmount > 0 ? 'unsettled' : 'none';
  const timeStatus = timeMinutes > 0 ? 'unapplied' : 'none';
  return { confirmStatus, moneyStatus, timeStatus };
}

function getPeriodAchievedChecks({ itemId, cycle, childId, checkDate, excludeCheckId = null, approvedOnly = false }) {
  if (!itemId || (cycle !== 'weekly' && cycle !== 'monthly')) return [];
  let rows;
  if (cycle === 'weekly') {
    const pStart = getPraiseWeekStart(checkDate);
    const pEnd = addDaysToDateStr(pStart, 6);
    if (excludeCheckId != null) {
      rows = db
        .prepare(
          `SELECT id, check_date, result, confirm_status
           FROM praise_checks
           WHERE item_id = ? AND child_id = ? AND check_date >= ? AND check_date <= ?
             AND result = 'achieved' AND confirm_status != 'rejected'
             AND check_date != ? AND id != ?
           ORDER BY check_date ASC, id ASC`
        )
        .all(itemId, childId, pStart, pEnd, checkDate, Number(excludeCheckId));
    } else {
      rows = db
        .prepare(
          `SELECT id, check_date, result, confirm_status
           FROM praise_checks
           WHERE item_id = ? AND child_id = ? AND check_date >= ? AND check_date <= ?
             AND result = 'achieved' AND confirm_status != 'rejected'
             AND check_date != ?
           ORDER BY check_date ASC, id ASC`
        )
        .all(itemId, childId, pStart, pEnd, checkDate);
    }
  } else {
    const monthVal = checkDate.slice(0, 7);
    if (excludeCheckId != null) {
      rows = db
        .prepare(
          `SELECT id, check_date, result, confirm_status
           FROM praise_checks
           WHERE item_id = ? AND child_id = ? AND substr(check_date, 1, 7) = ?
             AND result = 'achieved' AND confirm_status != 'rejected'
             AND check_date != ? AND id != ?
           ORDER BY check_date ASC, id ASC`
        )
        .all(itemId, childId, monthVal, checkDate, Number(excludeCheckId));
    } else {
      rows = db
        .prepare(
          `SELECT id, check_date, result, confirm_status
           FROM praise_checks
           WHERE item_id = ? AND child_id = ? AND substr(check_date, 1, 7) = ?
             AND result = 'achieved' AND confirm_status != 'rejected'
             AND check_date != ?
           ORDER BY check_date ASC, id ASC`
        )
        .all(itemId, childId, monthVal, checkDate);
    }
  }
  return approvedOnly
    ? rows.filter((r) => r.confirm_status === 'approved' || r.confirm_status === 'auto_approved')
    : rows;
}

export function upsertPraiseCheck({
  childId,
  itemId,
  checkDate,
  result,
  note = '',
  actorRole = 'child',
  actorName = '',
  sourceDevice = 'child_ui',
  nowMs = Date.now(),
}) {
  if (!['achieved', 'missed'].includes(result)) {
    throw createPraiseError(400, '체크 결과는 달성(achieved) 또는 미달성(missed)이어야 합니다.');
  }
  const resolvedDate = isValidDateStr(checkDate) ? String(checkDate).trim() : getKstParts(nowMs).dateStr;
  const item = getPraiseItemById(Number(itemId));
  if (!item || !item.is_active) {
    throw createPraiseError(404, '활성화된 칭찬 항목을 찾을 수 없습니다.');
  }
  if (item.child_id != null && item.child_id !== childId) {
    throw createPraiseError(403, '해당 자녀에게 배정된 항목이 아닙니다.');
  }
  if (resolvedDate < item.start_date || (item.end_date && resolvedDate > item.end_date)) {
    throw createPraiseError(400, '이 항목의 적용 기간에 해당하지 않는 날짜입니다.');
  }
  if (actorRole !== 'parent') {
    if (result === 'achieved' && item.bonus_amount === 0 && item.bonus_minutes === 0) {
      throw createPraiseError(400, '달성 보상이 없는 벌금 전용 항목입니다.');
    }
    if (result === 'missed' && item.penalty_amount === 0 && item.penalty_minutes === 0) {
      throw createPraiseError(400, '미달성 벌금이 설정되지 않은 항목입니다.');
    }
  }

  const existing = db
    .prepare('SELECT * FROM praise_checks WHERE item_id = ? AND child_id = ? AND check_date = ?')
    .get(item.id, childId, resolvedDate);

  if (existing) {
    if (['requested', 'settled'].includes(existing.money_status) || ['requested', 'applied'].includes(existing.time_status)) {
      throw createPraiseError(409, '이미 정산/시간 요청되었거나 처리 완료된 날짜의 기록은 변경할 수 없습니다.');
    }
  }

  if (result === 'achieved' && (item.cycle === 'weekly' || item.cycle === 'monthly')) {
    const targetCount = Math.max(1, Number(item.target_count || 1));
    const others = getPeriodAchievedChecks({
      itemId: item.id,
      cycle: item.cycle,
      childId,
      checkDate: resolvedDate,
      excludeCheckId: existing?.id ?? null,
    });
    if (others.length >= targetCount) {
      const datesText = others
        .map((d) => `${Number(d.check_date.slice(5, 7))}/${Number(d.check_date.slice(8, 10))}`)
        .join(', ');
      const periodLbl = item.cycle === 'weekly' ? '이번 주' : '이번 달';
      const msg =
        targetCount === 1
          ? `${periodLbl}에 이미 달성한 항목입니다 (${datesText}). 중복 달성할 수 없으며, 수정·취소는 해당 날짜 기록에서 가능합니다.`
          : `${periodLbl} 목표 횟수(${targetCount}회)를 이미 달성했습니다 (${datesText}). 추가 달성할 수 없으며, 수정·취소는 기존 날짜 기록에서 가능합니다.`;
      throw createPraiseError(409, msg);
    }
  }

  const cleanNote = String(note || '').trim();
  const periodKey = computePeriodKey(item.cycle, resolvedDate);
  const weekStart = getPraiseWeekStart(resolvedDate);
  const { confirmStatus, moneyStatus, timeStatus } = computeInitialMoneyTimeStatuses(item, result, actorRole);
  const confirmedBy = actorRole === 'parent' ? actorName : '';
  const confirmedAt = actorRole === 'parent' ? nowMs : null;
  const confirmNote = actorRole === 'parent' ? cleanNote : '';

  if (existing) {
    db.prepare(
      `UPDATE praise_checks
       SET result = ?, snapshot_title = ?, snapshot_category = ?,
           snapshot_bonus_amount = ?, snapshot_penalty_amount = ?,
           snapshot_bonus_minutes = ?, snapshot_penalty_minutes = ?,
           confirm_status = ?, confirmed_by = ?, confirmed_at = ?, confirm_note = ?,
           money_status = ?, time_status = ?, note = ?, source_device = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      result,
      item.title,
      item.category,
      item.bonus_amount,
      item.penalty_amount,
      item.bonus_minutes,
      item.penalty_minutes,
      confirmStatus,
      confirmedBy,
      confirmedAt,
      confirmNote,
      moneyStatus,
      timeStatus,
      cleanNote,
      sourceDevice,
      nowMs,
      existing.id
    );
    const updated = db.prepare('SELECT * FROM praise_checks WHERE id = ?').get(existing.id);
    writePraiseAuditLog({
      entityType: 'praise_check',
      entityId: updated.id,
      childId,
      action: 'update',
      requestedByRole: actorRole,
      requestedByName: actorName,
      actorRole,
      actorName,
      source: sourceDevice,
      beforeObj: existing,
      afterObj: updated,
      nowMs,
    });
    return updated;
  }

  const info = db
    .prepare(
      `INSERT INTO praise_checks
       (item_id, child_id, check_date, period_type, period_key, week_start, result,
        snapshot_title, snapshot_category, snapshot_bonus_amount, snapshot_penalty_amount,
        snapshot_bonus_minutes, snapshot_penalty_minutes,
        confirm_status, confirmed_by, confirmed_at, confirm_note,
        money_status, time_status, note, created_by_role, created_by_name, source_device, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      item.id,
      childId,
      resolvedDate,
      item.cycle,
      periodKey,
      weekStart,
      result,
      item.title,
      item.category,
      item.bonus_amount,
      item.penalty_amount,
      item.bonus_minutes,
      item.penalty_minutes,
      confirmStatus,
      confirmedBy,
      confirmedAt,
      confirmNote,
      moneyStatus,
      timeStatus,
      cleanNote,
      actorRole,
      actorName,
      sourceDevice,
      nowMs,
      nowMs
    );

  const created = db.prepare('SELECT * FROM praise_checks WHERE id = ?').get(Number(info.lastInsertRowid));
  writePraiseAuditLog({
    entityType: 'praise_check',
    entityId: created.id,
    childId,
    action: 'check',
    requestedByRole: actorRole,
    requestedByName: actorName,
    actorRole,
    actorName,
    source: sourceDevice,
    beforeObj: null,
    afterObj: created,
    nowMs,
  });
  return created;
}

export function deletePraiseCheck({ checkId, childId = null, actorRole = 'child', actorName = '', sourceDevice = 'child_ui', nowMs = Date.now() }) {
  const row = db.prepare('SELECT * FROM praise_checks WHERE id = ?').get(Number(checkId));
  if (!row) throw createPraiseError(404, '체크 기록을 찾을 수 없습니다.');
  if (childId != null && row.child_id !== childId) {
    throw createPraiseError(403, '본인의 기록만 취소할 수 있습니다.');
  }
  if (['requested', 'settled'].includes(row.money_status) || ['requested', 'applied'].includes(row.time_status)) {
    throw createPraiseError(409, '이미 정산/시간 요청되었거나 처리 완료된 기록은 취소할 수 없습니다.');
  }
  db.prepare('DELETE FROM praise_checks WHERE id = ?').run(row.id);
  writePraiseAuditLog({
    entityType: 'praise_check',
    entityId: row.id,
    childId: row.child_id,
    action: 'uncheck',
    requestedByRole: actorRole,
    requestedByName: actorName,
    actorRole,
    actorName,
    source: sourceDevice,
    beforeObj: row,
    afterObj: null,
    nowMs,
  });
  return { ok: true, id: row.id, child_id: row.child_id, deleted: row };
}

export async function notifyParentDirectCheck({ check, action = 'check', actorName = '' }) {
  if (!check || check.child_id == null) return;
  const child = getChildById(check.child_id);
  if (!child) return;

  const actor = String(actorName || '').trim() || '부모';
  const itemTitle = check.snapshot_title || '칭찬 항목';
  const isCancel = action === 'uncheck';
  const isAchieved = check.result === 'achieved';

  let eventType;
  let title;
  let body;
  if (isCancel) {
    eventType = 'praise_parent_check_cancelled';
    title = `↩️ ${child.name} [${itemTitle}] 체크 취소 (${actor})`;
    body = `${check.check_date} · ${isAchieved ? '달성' : '미달성'} 기록이 취소되었어요.`;
  } else {
    const amount = isAchieved ? Number(check.snapshot_bonus_amount || 0) : Number(check.snapshot_penalty_amount || 0);
    const minutes = isAchieved ? Number(check.snapshot_bonus_minutes || 0) : Number(check.snapshot_penalty_minutes || 0);
    const effectParts = [];
    if (amount > 0) effectParts.push(`${isAchieved ? '+' : '-'}${amount.toLocaleString('ko-KR')}원`);
    if (minutes > 0) effectParts.push(`${isAchieved ? '+' : '-'}${minutes}분`);
    const effectStr = effectParts.length > 0 ? ` (${effectParts.join(' / ')})` : '';
    const noteStr = check.note ? ` · ${check.note}` : '';
    eventType = isAchieved ? 'praise_parent_check_achieved' : 'praise_parent_check_missed';
    title = isAchieved
      ? `🌟 ${child.name} [${itemTitle}] 달성 체크 (${actor})`
      : `⚠️ ${child.name} [${itemTitle}] 미달성 체크 (${actor})`;
    body = `${check.check_date} · ${isAchieved ? '달성(칭찬)' : '미달성(벌칙)'}${effectStr}${noteStr}`;
  }

  await dispatchEventAlerts({
    childId: child.id,
    childName: child.name,
    childToken: child.access_token,
    eventType,
    title,
    body,
    targetParents: true,
    excludeParentActor: actor,
    targetChild: true,
    tag: `praise-direct-check-${check.id}-${isCancel ? 'uncheck' : check.result}`,
    parentUrl: `/parent?mode=praise&tab=inbox&date=${check.check_date}`,
    childQuery: `mode=praise&section=checklist&date=${check.check_date}`,
    webhookPayload: {
      check_id: check.id,
      item_id: check.item_id,
      item_title: itemTitle,
      check_date: check.check_date,
      result: check.result,
      actor,
      action: isCancel ? 'uncheck' : 'check',
    },
  });
}

export async function notifyChildCheckSubmitted({ child, check }) {
  if (!child || !check || check.confirm_status !== 'pending') return;
  const isAchieved = check.result === 'achieved';
  const itemTitle = check.snapshot_title || '칭찬 항목';
  const amount = isAchieved ? Number(check.snapshot_bonus_amount || 0) : Number(check.snapshot_penalty_amount || 0);
  const minutes = isAchieved ? Number(check.snapshot_bonus_minutes || 0) : Number(check.snapshot_penalty_minutes || 0);
  const effectParts = [];
  if (amount > 0) effectParts.push(`${isAchieved ? '+' : '-'}${amount.toLocaleString('ko-KR')}원`);
  if (minutes > 0) effectParts.push(`${isAchieved ? '+' : '-'}${minutes}분`);
  const effectStr = effectParts.length > 0 ? ` (${effectParts.join(' / ')})` : '';

  await dispatchEventAlerts({
    childId: child.id,
    childName: child.name,
    childToken: child.access_token,
    eventType: 'praise_check_submitted',
    title: `✋ ${child.name} [${itemTitle}] ${isAchieved ? '달성' : '미달성'} 확인 요청`,
    body: `${check.check_date} · ${isAchieved ? '달성(칭찬)' : '미달성(벌칙)'}${effectStr} — 부모 확인이 필요합니다.`,
    targetParents: true,
    targetChild: false,
    tag: `praise-check-pending-${child.id}`,
    parentUrl: `/parent?mode=praise&tab=inbox&filter=check_confirm&focus=check-${check.id}`,
    webhookPayload: {
      check_id: check.id,
      item_id: check.item_id,
      item_title: itemTitle,
      check_date: check.check_date,
      result: check.result,
      confirm_status: check.confirm_status,
    },
  });
}

export async function reviewPraiseCheck({ checkId, decision, note = '', actorName, nowMs = Date.now() }) {
  if (!['approve', 'reject'].includes(decision)) {
    throw createPraiseError(400, '결정은 approve 또는 reject여야 합니다.');
  }
  const row = db.prepare('SELECT * FROM praise_checks WHERE id = ?').get(Number(checkId));
  if (!row) throw createPraiseError(404, '체크 기록을 찾을 수 없습니다.');
  if (row.confirm_status !== 'pending') {
    throw createPraiseError(409, '검토 대기 중인 체크 기록이 아닙니다.');
  }
  const cleanNote = String(note || '').trim();
  if (decision === 'reject' && !cleanNote) {
    throw createPraiseError(400, '반려 사유를 입력해 주세요.');
  }
  if (decision === 'approve' && row.result === 'achieved' && row.item_id != null && (row.period_type === 'weekly' || row.period_type === 'monthly')) {
    const linkedItem = getPraiseItemById(row.item_id);
    const targetCount = linkedItem ? Math.max(1, Number(linkedItem.target_count || 1)) : 1;
    const others = getPeriodAchievedChecks({
      itemId: row.item_id,
      cycle: row.period_type,
      childId: row.child_id,
      checkDate: row.check_date,
      excludeCheckId: row.id,
      approvedOnly: true,
    });
    if (others.length >= targetCount) {
      const datesText = others
        .map((d) => `${Number(d.check_date.slice(5, 7))}/${Number(d.check_date.slice(8, 10))}`)
        .join(', ');
      const periodLbl = row.period_type === 'weekly' ? '이번 주' : '이번 달';
      throw createPraiseError(
        409,
        targetCount === 1
          ? `${periodLbl}에 이미 승인/대기 중인 달성 기록(${datesText})이 있어 중복 승인할 수 없습니다. 기존 기록을 먼저 반려하거나 이 요청을 반려해 주세요.`
          : `${periodLbl} 목표 횟수(${targetCount}회)가 이미 승인/대기 중인 기록(${datesText})으로 채워져 추가 승인할 수 없습니다.`
      );
    }
  }

  const nextConfirm = decision === 'approve' ? 'approved' : 'rejected';
  const nextMoney = decision === 'reject' ? (row.money_status === 'none' ? 'none' : 'rejected') : row.money_status;
  const nextTime = decision === 'reject' ? (row.time_status === 'none' ? 'none' : 'rejected') : row.time_status;

  db.prepare(
    `UPDATE praise_checks
     SET confirm_status = ?, confirmed_by = ?, confirmed_at = ?, confirm_note = ?,
         money_status = ?, time_status = ?, updated_at = ?
     WHERE id = ?`
  ).run(nextConfirm, actorName, nowMs, cleanNote, nextMoney, nextTime, nowMs, row.id);

  const updated = db.prepare('SELECT * FROM praise_checks WHERE id = ?').get(row.id);
  writePraiseAuditLog({
    entityType: 'praise_check',
    entityId: row.id,
    childId: row.child_id,
    action: decision === 'approve' ? 'approve' : 'reject',
    requestedByRole: row.created_by_role,
    requestedByName: row.created_by_name,
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    beforeObj: row,
    afterObj: updated,
    reason: cleanNote,
    nowMs,
  });

  const child = getChildById(row.child_id);
  if (child) {
    await dispatchEventAlerts({
      childId: child.id,
      childName: child.name,
      childToken: child.access_token,
      eventType: decision === 'approve' ? 'praise_check_approved' : 'praise_check_rejected',
      title:
        decision === 'approve'
          ? `✅ ${child.name} [${row.snapshot_title}] 확인 완료`
          : `↩️ ${child.name} [${row.snapshot_title}] 확인 반려`,
      body: decision === 'approve' ? `${row.check_date} 기록이 승인되었습니다.` : `반려 사유: ${cleanNote}`,
      targetParents: false,
      targetChild: true,
      tag: `praise-check-${row.id}`,
      childQuery: `mode=praise&section=checklist&date=${row.check_date}`,
    });
  }
  return updated;
}

export async function batchReviewPraiseChecks({ childId = null, checkIds = null, actorName, nowMs = Date.now() }) {
  const idSet = Array.isArray(checkIds) && checkIds.length > 0 ? new Set(checkIds.map(Number).filter(Number.isInteger)) : null;
  let pendingRows;
  if (childId != null) {
    pendingRows = db
      .prepare("SELECT * FROM praise_checks WHERE confirm_status = 'pending' AND child_id = ? ORDER BY check_date ASC, id ASC")
      .all(Number(childId));
  } else {
    pendingRows = db
      .prepare("SELECT * FROM praise_checks WHERE confirm_status = 'pending' ORDER BY check_date ASC, id ASC")
      .all();
  }
  if (idSet) {
    pendingRows = pendingRows.filter((r) => idSet.has(Number(r.id)));
  }
  if (pendingRows.length === 0) {
    return { approved_count: 0, skipped_quota_count: 0, approved_ids: [], child_ids: [] };
  }

  const approvedByChild = new Map();
  const approvedIds = [];
  let skippedQuotaCount = 0;

  for (const row of pendingRows) {
    if (isQuotaExceededForPendingCheck(row)) {
      skippedQuotaCount += 1;
      continue;
    }
    db.prepare(
      `UPDATE praise_checks
       SET confirm_status = 'approved', confirmed_by = ?, confirmed_at = ?, confirm_note = '일괄 확인 승인', updated_at = ?
       WHERE id = ?`
    ).run(actorName, nowMs, nowMs, row.id);
    const updated = db.prepare('SELECT * FROM praise_checks WHERE id = ?').get(row.id);
    writePraiseAuditLog({
      entityType: 'praise_check',
      entityId: row.id,
      childId: row.child_id,
      action: 'approve',
      requestedByRole: row.created_by_role,
      requestedByName: row.created_by_name,
      actorRole: 'parent',
      actorName,
      source: 'web_ui',
      beforeObj: row,
      afterObj: updated,
      reason: '일괄 확인 승인',
      nowMs,
    });
    approvedIds.push(row.id);
    const list = approvedByChild.get(row.child_id) || [];
    list.push(updated);
    approvedByChild.set(row.child_id, list);
  }

  for (const [cid, list] of approvedByChild.entries()) {
    const child = getChildById(cid);
    if (!child) continue;
    const titles = list.slice(0, 2).map((r) => r.snapshot_title).join(', ');
    const moreStr = list.length > 2 ? ` 외 ${list.length - 2}건` : '';
    await dispatchEventAlerts({
      childId: child.id,
      childName: child.name,
      childToken: child.access_token,
      eventType: 'praise_check_approved',
      title: `✅ ${child.name} 칭찬·벌칙 ${list.length}건 확인 완료 (${actorName})`,
      body: `${titles}${moreStr} 기록이 승인되었습니다.`,
      targetParents: false,
      targetChild: true,
      tag: `praise-check-batch-${child.id}-${nowMs}`,
      childQuery: 'mode=praise&section=checklist',
    });
  }

  return {
    approved_count: approvedIds.length,
    skipped_quota_count: skippedQuotaCount,
    approved_ids: approvedIds,
    child_ids: Array.from(approvedByChild.keys()),
  };
}

// ---------- Child New Item Requests (add only) ----------
export async function createItemRequest({ child, body, sourceDevice = 'child_ui', nowMs = Date.now() }) {
  const title = String(body.title || '').trim();
  if (!title) throw createPraiseError(400, '요청할 항목명을 입력해 주세요.');
  if (title.length > 100) throw createPraiseError(400, '항목명은 100자 이하로 입력해 주세요.');

  const description = String(body.description || '').trim();
  const category = String(body.category || '생활').trim() || '생활';
  const bonusAmount = parseNonNegInt(body.bonus_amount ?? body.proposed_bonus_amount, '희망 보너스 금액', 500, 1_000_000);
  const penaltyAmount = parseNonNegInt(body.penalty_amount ?? body.proposed_penalty_amount, '희망 벌금 금액', 0, 1_000_000);
  const bonusMinutes = parseNonNegInt(body.bonus_minutes ?? body.proposed_bonus_minutes, '희망 보너스 시간', 0, 1440);
  const penaltyMinutes = parseNonNegInt(body.penalty_minutes ?? body.proposed_penalty_minutes, '희망 차감 시간', 0, 1440);

  if (bonusAmount === 0 && penaltyAmount === 0 && bonusMinutes === 0 && penaltyMinutes === 0) {
    throw createPraiseError(400, '희망 칭찬 또는 벌금 값 중 최소 하나를 0보다 크게 입력해 주세요.');
  }

  const cycle = normalizeCycle(body.cycle ?? body.proposed_cycle ?? 'daily');
  const targetCount = normalizeTargetCount(cycle, body.target_count ?? body.proposed_target_count, 1);
  const todayKst = getKstParts(nowMs).dateStr;
  const startDate = String(body.start_date ?? body.proposed_start_date ?? '').trim() || todayKst;
  const endDateRaw = String(body.end_date ?? body.proposed_end_date ?? '').trim();
  const endDate = endDateRaw || null;
  if (!isValidDateStr(startDate)) throw createPraiseError(400, '시작일 형식(YYYY-MM-DD)이 올바르지 않습니다.');
  if (endDate && (!isValidDateStr(endDate) || endDate < startDate)) {
    throw createPraiseError(400, '종료일이 올바르지 않습니다.');
  }

  const childNote = String(body.child_note || body.note || '').trim();

  const info = db
    .prepare(
      `INSERT INTO praise_item_requests
       (child_id, title, description, category, proposed_bonus_amount, proposed_penalty_amount,
        proposed_bonus_minutes, proposed_penalty_minutes, proposed_cycle, proposed_target_count,
        proposed_start_date, proposed_end_date, child_note, status, source_device, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
    )
    .run(
      child.id,
      title,
      description,
      category,
      bonusAmount,
      penaltyAmount,
      bonusMinutes,
      penaltyMinutes,
      cycle,
      targetCount,
      startDate,
      endDate,
      childNote,
      sourceDevice,
      nowMs,
      nowMs
    );

  const created = db.prepare('SELECT * FROM praise_item_requests WHERE id = ?').get(Number(info.lastInsertRowid));
  writePraiseAuditLog({
    entityType: 'praise_item_request',
    entityId: created.id,
    childId: child.id,
    action: 'request',
    requestedByRole: 'child',
    requestedByName: child.name,
    actorRole: 'child',
    actorName: child.name,
    source: sourceDevice,
    beforeObj: null,
    afterObj: created,
    reason: childNote,
    nowMs,
  });

  await dispatchEventAlerts({
    childId: child.id,
    childName: child.name,
    childToken: child.access_token,
    eventType: 'praise_item_requested',
    title: `📝 ${child.name} 새 칭찬 항목 요청`,
    body: `"${title}" (보너스 ${bonusAmount.toLocaleString()}원 / ${bonusMinutes}분 · ${formatCycleKo(cycle, targetCount)})`,
    targetParents: true,
    targetChild: false,
    tag: `praise-item-req-${created.id}`,
    parentUrl: `/parent?mode=praise&tab=inbox&filter=item_request&focus=req-${created.id}`,
    webhookPayload: { request_id: created.id, title },
  });

  return created;
}

export async function reviewItemRequest({ requestId, decision, overrides = {}, rejectionReason = '', actorName, nowMs = Date.now() }) {
  if (!['approve', 'reject'].includes(decision)) {
    throw createPraiseError(400, '결정은 approve 또는 reject여야 합니다.');
  }
  const reqRow = db.prepare('SELECT * FROM praise_item_requests WHERE id = ?').get(Number(requestId));
  if (!reqRow) throw createPraiseError(404, '요청을 찾을 수 없습니다.');
  if (reqRow.status !== 'pending') {
    throw createPraiseError(409, '이미 처리된 요청입니다.');
  }

  const child = getChildById(reqRow.child_id);
  const cleanReason = String(rejectionReason || '').trim();
  if (decision === 'reject' && !cleanReason) {
    throw createPraiseError(400, '반려 시 사유를 반드시 입력해 주세요.');
  }

  if (decision === 'reject') {
    db.prepare(
      `UPDATE praise_item_requests
       SET status = 'rejected', rejection_reason = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
       WHERE id = ?`
    ).run(cleanReason, actorName, nowMs, nowMs, reqRow.id);

    const updated = db.prepare('SELECT * FROM praise_item_requests WHERE id = ?').get(reqRow.id);
    writePraiseAuditLog({
      entityType: 'praise_item_request',
      entityId: reqRow.id,
      childId: reqRow.child_id,
      action: 'reject',
      requestedByRole: 'child',
      requestedByName: child?.name || '',
      actorRole: 'parent',
      actorName,
      source: 'web_ui',
      beforeObj: reqRow,
      afterObj: updated,
      reason: cleanReason,
      nowMs,
    });

    if (child) {
      await dispatchEventAlerts({
        childId: child.id,
        childName: child.name,
        childToken: child.access_token,
        eventType: 'praise_item_rejected',
        title: `↩️ ${child.name} 항목 요청 반려 (${actorName})`,
        body: `"${reqRow.title}" — 사유: ${cleanReason}`,
        targetParents: false,
        targetChild: true,
        tag: `praise-item-req-${reqRow.id}`,
        childQuery: `mode=praise&section=requests&focus=c-req-${reqRow.id}`,
      });
    }
    return { request: updated, item: null };
  }

  const itemPayload = {
    child_id: overrides.child_id !== undefined ? overrides.child_id : reqRow.child_id,
    title: overrides.title ?? reqRow.title,
    description: overrides.description ?? reqRow.description,
    category: overrides.category ?? reqRow.category,
    bonus_amount: overrides.bonus_amount ?? reqRow.proposed_bonus_amount,
    penalty_amount: overrides.penalty_amount ?? reqRow.proposed_penalty_amount,
    bonus_minutes: overrides.bonus_minutes ?? reqRow.proposed_bonus_minutes,
    penalty_minutes: overrides.penalty_minutes ?? reqRow.proposed_penalty_minutes,
    cycle: overrides.cycle ?? reqRow.proposed_cycle,
    target_count: overrides.target_count ?? reqRow.proposed_target_count ?? 1,
    start_date: overrides.start_date ?? reqRow.proposed_start_date,
    end_date: overrides.end_date !== undefined ? overrides.end_date : reqRow.proposed_end_date,
    requires_parent_confirm: overrides.requires_parent_confirm ?? 1,
  };

  const createdItem = createPraiseItem(itemPayload, actorName, 'web_ui', nowMs, {
    action: 'approve',
    requestedByRole: 'child',
    requestedByName: child?.name || '',
    reason: reqRow.child_note || '자녀 요청 승인',
  });

  db.prepare(
    `UPDATE praise_item_requests
     SET status = 'approved', approved_item_id = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ?
     WHERE id = ?`
  ).run(createdItem.id, actorName, nowMs, nowMs, reqRow.id);

  const updatedReq = db.prepare('SELECT * FROM praise_item_requests WHERE id = ?').get(reqRow.id);
  writePraiseAuditLog({
    entityType: 'praise_item_request',
    entityId: reqRow.id,
    childId: reqRow.child_id,
    action: 'approve',
    requestedByRole: 'child',
    requestedByName: child?.name || '',
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    beforeObj: reqRow,
    afterObj: updatedReq,
    reason: '칭찬 항목 정식 등록',
    nowMs,
  });

  if (child) {
    await dispatchEventAlerts({
      childId: child.id,
      childName: child.name,
      childToken: child.access_token,
      eventType: 'praise_item_approved',
      title: `🎉 ${child.name} 항목 요청 승인 (${actorName})`,
      body: `"${createdItem.title}" 항목이 추가되었어요!`,
      targetParents: false,
      targetChild: true,
      tag: `praise-item-req-${reqRow.id}`,
      childQuery: 'mode=praise&section=checklist',
    });
  }
  return { request: updatedReq, item: createdItem };
}

// ---------- Money Settlement Requests (Weekly, Fri 17:00~Sun or Holiday Fri All Day) ----------
function getEligibleMoneyChecks(childId) {
  return db
    .prepare(
      `SELECT * FROM praise_checks
       WHERE child_id = ? AND money_status = 'unsettled'
         AND confirm_status IN ('auto_approved', 'approved')
       ORDER BY check_date ASC, id ASC`
    )
    .all(childId);
}

function summarizeMoneyChecks(checks) {
  let bonusSum = 0;
  let penaltySum = 0;
  for (const c of checks) {
    if (c.result === 'achieved') bonusSum += Number(c.snapshot_bonus_amount || 0);
    else penaltySum += Number(c.snapshot_penalty_amount || 0);
  }
  return { bonusSum, penaltySum, netAmount: bonusSum - penaltySum };
}

function upsertOrMergeMoneySettlement({
  childId,
  eligible = [],
  weekStart,
  actorRole = 'child',
  actorName = '',
  sourceDevice = 'child_ui',
  note = '',
  createEmpty = false,
  nowMs = Date.now(),
}) {
  const openSettle = db
    .prepare("SELECT * FROM money_settlements WHERE child_id = ? AND status = 'requested' ORDER BY id DESC LIMIT 1")
    .get(childId);

  if (eligible.length === 0 && (!createEmpty || openSettle)) {
    return null;
  }

  let row;
  const isMerge = Boolean(openSettle);
  db.exec('BEGIN;');
  try {
    let sid;
    if (isMerge) {
      sid = openSettle.id;
      const prevChecks = db.prepare('SELECT * FROM praise_checks WHERE money_settlement_id = ?').all(sid);
      const allChecks = [...prevChecks, ...eligible];
      const { bonusSum, penaltySum, netAmount } = summarizeMoneyChecks(allChecks);
      db.prepare(
        `UPDATE money_settlements
         SET period_week_start = ?, total_bonus_amount = ?, total_penalty_amount = ?, net_amount = ?,
             item_count = ?, requested_by = ?, requested_at = ?, source_device = ?, note = ?
         WHERE id = ?`
      ).run(
        weekStart,
        bonusSum,
        penaltySum,
        netAmount,
        allChecks.length,
        actorName,
        nowMs,
        sourceDevice,
        String(note || openSettle.note || '').trim(),
        sid
      );
    } else {
      const { bonusSum, penaltySum, netAmount } = summarizeMoneyChecks(eligible);
      const info = db
        .prepare(
          `INSERT INTO money_settlements
           (child_id, period_week_start, total_bonus_amount, total_penalty_amount, net_amount, item_count,
            status, requested_by, requested_at, source_device, note)
           VALUES (?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?)`
        )
        .run(
          childId,
          weekStart,
          bonusSum,
          penaltySum,
          netAmount,
          eligible.length,
          actorName,
          nowMs,
          sourceDevice,
          String(note || '').trim()
        );
      sid = Number(info.lastInsertRowid);
    }

    if (eligible.length > 0) {
      const updCheck = db.prepare(
        "UPDATE praise_checks SET money_status = 'requested', money_settlement_id = ?, updated_at = ? WHERE id = ?"
      );
      for (const c of eligible) updCheck.run(sid, nowMs, c.id);
    }
    row = db.prepare('SELECT * FROM money_settlements WHERE id = ?').get(sid);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  writePraiseAuditLog({
    entityType: 'money_settlement',
    entityId: row.id,
    childId,
    action: isMerge ? 'update' : 'request',
    requestedByRole: actorRole,
    requestedByName: actorName,
    actorRole,
    actorName,
    source: sourceDevice,
    beforeObj: isMerge ? openSettle : null,
    afterObj: row,
    reason: note || (isMerge ? `${weekStart} 정산 요청 항목 추가 합산` : `${weekStart} 주간 금액 정산 요청`),
    nowMs,
  });

  return row;
}

export async function createMoneySettlementRequest({ child, note = '', sourceDevice = 'child_ui', nowMs = Date.now() }) {
  const win = getSettlementWindowStatus(child.id, nowMs);
  if (!win.allowed) {
    throw createPraiseError(403, win.block_reason || win.label || '현재는 정산 요청을 할 수 없습니다.');
  }

  const eligible = getEligibleMoneyChecks(child.id);
  if (eligible.length === 0) {
    if (win.already_requested_this_week) {
      throw createPraiseError(403, win.block_reason || '정산 요청이 부모님 검토 대기 중입니다.');
    }
    throw createPraiseError(400, '정산 요청할 미정산 금액 항목이 없습니다.');
  }

  const created = upsertOrMergeMoneySettlement({
    childId: child.id,
    eligible,
    weekStart: win.week_start,
    actorRole: 'child',
    actorName: child.name,
    sourceDevice,
    note,
    nowMs,
  });

  const signStr =
    created.net_amount >= 0
      ? `+${created.net_amount.toLocaleString()}원`
      : `${created.net_amount.toLocaleString()}원 (정기 용돈 차감)`;
  await dispatchEventAlerts({
    childId: child.id,
    childName: child.name,
    childToken: child.access_token,
    eventType: 'praise_settlement_requested',
    title: `💰 ${child.name} 주간 보너스 금액 정산 요청`,
    body: `${created.item_count}건 · 보너스 +${created.total_bonus_amount.toLocaleString()}원 / 벌금 -${created.total_penalty_amount.toLocaleString()}원 = ${signStr}`,
    targetParents: true,
    targetChild: false,
    tag: `praise-settle-${created.id}`,
    parentUrl: `/parent?mode=praise&tab=inbox&filter=money_settlement&focus=settle-${created.id}`,
    webhookPayload: { settlement_id: created.id, net_amount: created.net_amount },
  });

  return created;
}

export function clampToOpenTimerWeek(childId, targetWeekStart, nowMs = Date.now()) {
  const currentWeek = getWeekStart(nowMs);
  const candidate = targetWeekStart && isValidDateStr(targetWeekStart) ? getWeekStart(targetWeekStart) : currentWeek;
  if (candidate < currentWeek) {
    return currentWeek;
  }
  if (childId != null) {
    const closedLedger = db
      .prepare('SELECT closed_at FROM weekly_ledgers WHERE child_id = ? AND week_start = ? LIMIT 1')
      .get(childId, candidate);
    if (closedLedger && closedLedger.closed_at != null) {
      return currentWeek;
    }
  }
  return candidate;
}

function resolveTimeTargetWeek(targetWeek = 'current', targetWeekStart = null, nowMs = Date.now(), childId = null) {
  const currentWeek = getWeekStart(nowMs);
  let resolved = currentWeek;
  if (targetWeekStart && isValidDateStr(targetWeekStart)) {
    resolved = getWeekStart(targetWeekStart);
  } else if (targetWeek === 'next') {
    resolved = getNextWeekStart(currentWeek);
  }
  return clampToOpenTimerWeek(childId, resolved, nowMs);
}

function upsertOrMergeTimeRequest({
  childId,
  eligibleTime = [],
  resolvedWeek,
  actorRole = 'child',
  actorName = '',
  sourceDevice = 'child_ui',
  note = '',
  nowMs = Date.now(),
}) {
  if (eligibleTime.length === 0) return null;

  const openTimeReq = db
    .prepare("SELECT * FROM time_requests WHERE child_id = ? AND status = 'requested' ORDER BY id DESC LIMIT 1")
    .get(childId);

  let row;
  const isMerge = Boolean(openTimeReq);
  db.exec('BEGIN;');
  try {
    let tid;
    if (isMerge) {
      tid = openTimeReq.id;
      const prevChecks = db.prepare('SELECT * FROM praise_checks WHERE time_request_id = ?').all(tid);
      const allChecks = [...prevChecks, ...eligibleTime];
      const { bonusMinutes, penaltyMinutes, netMinutes } = summarizeTimeChecks(allChecks);
      db.prepare(
        `UPDATE time_requests
         SET target_week_start = ?, total_bonus_minutes = ?, total_penalty_minutes = ?, net_minutes = ?,
             item_count = ?, requested_by = ?, requested_at = ?, source_device = ?, note = ?
         WHERE id = ?`
      ).run(
        resolvedWeek,
        bonusMinutes,
        penaltyMinutes,
        netMinutes,
        allChecks.length,
        actorName,
        nowMs,
        sourceDevice,
        String(note || openTimeReq.note || '').trim(),
        tid
      );
    } else {
      const { bonusMinutes, penaltyMinutes, netMinutes } = summarizeTimeChecks(eligibleTime);
      const info = db
        .prepare(
          `INSERT INTO time_requests
           (child_id, target_week_start, total_bonus_minutes, total_penalty_minutes, net_minutes, item_count,
            status, requested_by, requested_at, source_device, note)
           VALUES (?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?)`
        )
        .run(
          childId,
          resolvedWeek,
          bonusMinutes,
          penaltyMinutes,
          netMinutes,
          eligibleTime.length,
          actorName,
          nowMs,
          sourceDevice,
          String(note || '').trim()
        );
      tid = Number(info.lastInsertRowid);
    }

    const updCheck = db.prepare(
      "UPDATE praise_checks SET time_status = 'requested', time_request_id = ?, updated_at = ? WHERE id = ?"
    );
    for (const c of eligibleTime) updCheck.run(tid, nowMs, c.id);
    row = db.prepare('SELECT * FROM time_requests WHERE id = ?').get(tid);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  writePraiseAuditLog({
    entityType: 'time_request',
    entityId: row.id,
    childId,
    action: isMerge ? 'update' : 'request',
    requestedByRole: actorRole,
    requestedByName: actorName,
    actorRole,
    actorName,
    source: sourceDevice,
    beforeObj: isMerge ? openTimeReq : null,
    afterObj: row,
    reason: note || (isMerge ? `${resolvedWeek} 시간 요청 항목 추가 합산` : `${resolvedWeek} 주차 미디어 시간 적용 요청`),
    nowMs,
  });

  return row;
}

function createAutoTimeRequestFromUnapplied({
  childId,
  targetWeek = 'current',
  targetWeekStart = null,
  actorRole = 'system',
  actorName = '스케줄러(자동)',
  sourceDevice = 'scheduler',
  note = '',
  nowMs = Date.now(),
}) {
  const eligibleTime = getEligibleTimeChecks(childId);
  if (eligibleTime.length === 0) return null;
  const resolvedWeek = resolveTimeTargetWeek(targetWeek, targetWeekStart, nowMs, childId);
  return upsertOrMergeTimeRequest({
    childId,
    eligibleTime,
    resolvedWeek,
    actorRole,
    actorName,
    sourceDevice,
    note: note || '정산 단계 자동 시간 적용 요청',
    nowMs,
  });
}

export async function createUnifiedChildSettlementRequest({
  child,
  targetWeek = 'current',
  targetWeekStart = null,
  note = '',
  sourceDevice = 'child_ui',
  nowMs = Date.now(),
}) {
  const win = getSettlementWindowStatus(child.id, nowMs);
  if (!win.allowed) {
    throw createPraiseError(403, win.block_reason || win.label || '현재는 정산 요청을 할 수 없습니다.');
  }

  const eligibleMoney = getEligibleMoneyChecks(child.id);
  const eligibleTime = getEligibleTimeChecks(child.id);

  if (eligibleMoney.length === 0 && eligibleTime.length === 0) {
    if (win.already_requested_this_week) {
      throw createPraiseError(403, win.block_reason || '정산 요청이 부모님 검토 대기 중입니다.');
    }
    throw createPraiseError(400, '정산 요청할 승인 완료 항목이 없습니다.');
  }

  const settlement =
    eligibleMoney.length > 0
      ? upsertOrMergeMoneySettlement({
          childId: child.id,
          eligible: eligibleMoney,
          weekStart: win.week_start,
          actorRole: 'child',
          actorName: child.name,
          sourceDevice,
          note,
          nowMs,
        })
      : null;

  const resolvedWeek = resolveTimeTargetWeek(targetWeek, targetWeekStart, nowMs, child.id);
  const timeRequest =
    eligibleTime.length > 0
      ? upsertOrMergeTimeRequest({
          childId: child.id,
          eligibleTime,
          resolvedWeek,
          actorRole: 'child',
          actorName: child.name,
          sourceDevice,
          note,
          nowMs,
        })
      : null;

  const bodyParts = [];
  if (settlement) {
    const signAmt =
      settlement.net_amount >= 0
        ? `+${settlement.net_amount.toLocaleString('ko-KR')}원`
        : `${settlement.net_amount.toLocaleString('ko-KR')}원`;
    bodyParts.push(`칭찬·벌금 ${signAmt} (${settlement.item_count}건)`);
  }
  if (timeRequest) {
    const signMin = timeRequest.net_minutes >= 0 ? `+${timeRequest.net_minutes}분` : `${timeRequest.net_minutes}분`;
    bodyParts.push(`미디어 시간 ${signMin} (${formatWeekRangeKo(timeRequest.target_week_start)})`);
  }

  await dispatchEventAlerts({
    childId: child.id,
    childName: child.name,
    childToken: child.access_token,
    eventType: settlement ? 'praise_settlement_requested' : 'praise_time_requested',
    title: `💰 ${child.name} 주간 정산 요청`,
    body: `${bodyParts.join(' · ')} — [칭찬·용돈]에서 토스 송금 및 정산을 진행해 주세요.`,
    targetParents: true,
    targetChild: false,
    tag: `praise-unified-req-${child.id}-${win.week_start}`,
    parentUrl: settlement
      ? `/parent?mode=praise&tab=inbox&filter=money_settlement&focus=settle-${settlement.id}`
      : `/parent?mode=praise&tab=inbox&filter=time_request&focus=time-${timeRequest?.id || ''}`,
    webhookPayload: {
      settlement_id: settlement?.id ?? null,
      net_amount: settlement?.net_amount ?? 0,
      time_request_id: timeRequest?.id ?? null,
      net_minutes: timeRequest?.net_minutes ?? 0,
    },
  });

  return { settlement, time_request: timeRequest };
}

export async function reviewMoneySettlement({
  settlementId,
  decision,
  rejectionReason = '',
  settlePendingRegular = false,
  applyTime = false,
  timeTargetWeek = null,
  timeTargetWeekStart = null,
  actorName,
  nowMs = Date.now(),
}) {
  if (!['approve', 'reject'].includes(decision)) {
    throw createPraiseError(400, '결정은 approve 또는 reject여야 합니다.');
  }
  const sRow = db.prepare('SELECT * FROM money_settlements WHERE id = ?').get(Number(settlementId));
  if (!sRow) throw createPraiseError(404, '정산 요청을 찾을 수 없습니다.');
  if (sRow.status !== 'requested') throw createPraiseError(409, '이미 처리된 정산 요청입니다.');

  const child = getChildById(sRow.child_id);
  const cleanReason = String(rejectionReason || '').trim();
  if (decision === 'reject' && !cleanReason) {
    throw createPraiseError(400, '반려 시 사유를 반드시 입력해 주세요.');
  }

  let updated;
  let linkedEntry = null;
  let settledRegularCount = 0;

  db.exec('BEGIN;');
  try {
    if (decision === 'reject') {
      db.prepare(
        `UPDATE money_settlements
         SET status = 'rejected', rejection_reason = ?, reviewed_by = ?, reviewed_at = ?
         WHERE id = ?`
      ).run(cleanReason, actorName, nowMs, sRow.id);
      db.prepare(
        `UPDATE praise_checks
         SET money_status = 'unsettled', money_settlement_id = NULL, updated_at = ?
         WHERE money_settlement_id = ?`
      ).run(nowMs, sRow.id);
    } else {
      const todayStr = getKstParts(nowMs).dateStr;
      let deductedFromRegular = 0;
      let entryId = null;

      if (sRow.net_amount !== 0) {
        const isNegative = sRow.net_amount < 0;
        if (isNegative) deductedFromRegular = Math.abs(sRow.net_amount);
        const entryType = isNegative ? 'penalty' : 'praise_bonus';
        const title = isNegative
          ? `${formatWeekRangeKo(sRow.period_week_start)} 벌금 초과분 (정기 용돈 차감)`
          : `${formatWeekRangeKo(sRow.period_week_start)} 칭찬 보너스 정산`;

        const entryInfo = db
          .prepare(
            `INSERT INTO allowance_entries
             (child_id, entry_type, category, title, source_person, amount, entry_date,
              settlement_status, settled_at, settled_by, linked_settlement_id, memo,
              created_by_role, created_by_name, created_at, updated_at)
             VALUES (?, ?, '칭찬정산', ?, '칭찬 정산 연동', ?, ?, 'settled', ?, ?, ?, ?, 'parent', ?, ?, ?)`
          )
          .run(
            sRow.child_id,
            entryType,
            title,
            sRow.net_amount,
            todayStr,
            nowMs,
            actorName,
            sRow.id,
            `${sRow.item_count}건 정산 (+${sRow.total_bonus_amount.toLocaleString()}원 / -${sRow.total_penalty_amount.toLocaleString()}원)`,
            actorName,
            nowMs,
            nowMs
          );
        entryId = Number(entryInfo.lastInsertRowid);
        linkedEntry = db.prepare('SELECT * FROM allowance_entries WHERE id = ?').get(entryId);
      }

      db.prepare(
        `UPDATE money_settlements
         SET status = 'approved', deducted_from_regular = ?, linked_allowance_entry_id = ?, reviewed_by = ?, reviewed_at = ?
         WHERE id = ?`
      ).run(deductedFromRegular, entryId, actorName, nowMs, sRow.id);

      db.prepare(
        "UPDATE praise_checks SET money_status = 'settled', updated_at = ? WHERE money_settlement_id = ?"
      ).run(nowMs, sRow.id);

      if (settlePendingRegular) {
        const regRes = db
          .prepare(
            `UPDATE allowance_entries
             SET settlement_status = 'settled', settled_at = ?, settled_by = ?, updated_at = ?
             WHERE child_id = ? AND entry_type = 'regular' AND settlement_status = 'pending'`
          )
          .run(nowMs, actorName, nowMs, sRow.child_id);
        settledRegularCount = Number(regRes.changes || 0);
      }
    }

    updated = db.prepare('SELECT * FROM money_settlements WHERE id = ?').get(sRow.id);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  const appliedTimeRequests = [];
  let appliedTimeMinutes = 0;
  if (decision === 'approve' && applyTime) {
    const overrideWeek =
      timeTargetWeekStart || timeTargetWeek
        ? resolveTimeTargetWeek(timeTargetWeek || 'current', timeTargetWeekStart, nowMs)
        : null;
    createAutoTimeRequestFromUnapplied({
      childId: sRow.child_id,
      targetWeek: timeTargetWeek || 'current',
      targetWeekStart: timeTargetWeekStart,
      actorRole: 'parent',
      actorName,
      sourceDevice: 'web_ui',
      note: '정산 시 칭찬·벌칙 시간 함께 반영',
      nowMs,
    });
    const openTimes = db
      .prepare("SELECT id FROM time_requests WHERE child_id = ? AND status = 'requested' ORDER BY id ASC")
      .all(sRow.child_id);
    for (const tr of openTimes) {
      const trRes = await reviewTimeRequest({
        timeRequestId: tr.id,
        decision: 'approve',
        overrideTargetWeekStart: overrideWeek,
        actorName,
        nowMs,
      });
      appliedTimeRequests.push(trRes.time_request);
      appliedTimeMinutes += Number(trRes.time_request?.net_minutes || 0);
    }
  }

  writePraiseAuditLog({
    entityType: 'money_settlement',
    entityId: sRow.id,
    childId: sRow.child_id,
    action: decision === 'approve' ? 'settle' : 'reject',
    requestedByRole: sRow.source_device === 'scheduler' ? 'system' : 'child',
    requestedByName: sRow.requested_by || child?.name || '',
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    beforeObj: sRow,
    afterObj: updated,
    reason:
      cleanReason ||
      (decision === 'approve'
        ? settledRegularCount > 0
          ? `주간 정산 승인 및 정기 용돈 ${settledRegularCount}건 지급 완료`
          : '주간 정산 승인 및 용돈 원장 반영'
        : ''),
    nowMs,
  });

  if (child) {
    await dispatchEventAlerts({
      childId: child.id,
      childName: child.name,
      childToken: child.access_token,
      eventType: decision === 'approve' ? 'praise_settlement_approved' : 'praise_settlement_rejected',
      title:
        decision === 'approve'
          ? `✅ ${child.name} 주간 금액 정산 완료 (${actorName})`
          : `↩️ ${child.name} 금액 정산 반려 (${actorName})`,
      body:
        decision === 'approve'
          ? sRow.net_amount >= 0
            ? `+${sRow.net_amount.toLocaleString()}원이 용돈 원장에 반영되었어요!`
            : `벌금 초과분 ${Math.abs(sRow.net_amount).toLocaleString()}원이 정기 용돈에서 차감 반영되었어요.`
          : `반려 사유: ${cleanReason}`,
      targetParents: false,
      targetChild: true,
      tag: `praise-settle-${sRow.id}`,
      childQuery:
        decision === 'approve'
          ? 'mode=praise&section=allowance'
          : `mode=praise&section=requests&focus=c-settle-${sRow.id}`,
    });
  }

  return {
    settlement: updated,
    allowance_entry: linkedEntry,
    settled_regular_count: settledRegularCount,
    settled_time_requests: appliedTimeRequests,
    applied_time_minutes: appliedTimeMinutes,
  };
}

export function undoMoneySettlement({
  settlementId,
  actorName,
  reason = '',
  revertLinkedRegular = true,
  revertLinkedTime = true,
  nowMs = Date.now(),
}) {
  const sRow = db.prepare('SELECT * FROM money_settlements WHERE id = ?').get(Number(settlementId));
  if (!sRow) throw createPraiseError(404, '정산 내역을 찾을 수 없습니다.');
  if (sRow.status !== 'approved') throw createPraiseError(409, '완료(승인)된 정산만 취소할 수 있습니다.');

  const cleanReason = String(reason || '').trim() || '정산 완료 취소(되돌리기)';
  let updated;
  let revertedCheckCount = 0;
  let revertedRegularCount = 0;
  let revertedTimeCount = 0;
  let revertedTimeMinutes = 0;

  db.exec('BEGIN;');
  try {
    if (sRow.linked_allowance_entry_id) {
      db.prepare('DELETE FROM allowance_entries WHERE id = ?').run(sRow.linked_allowance_entry_id);
    }

    const chkRes = db
      .prepare(
        `UPDATE praise_checks
         SET money_status = 'unsettled', money_settlement_id = NULL, updated_at = ?
         WHERE money_settlement_id = ?`
      )
      .run(nowMs, sRow.id);
    revertedCheckCount = Number(chkRes.changes || 0);

    if (revertLinkedRegular && sRow.reviewed_at) {
      const regRes = db
        .prepare(
          `UPDATE allowance_entries
           SET settlement_status = 'pending', settled_at = NULL, settled_by = '', updated_at = ?
           WHERE child_id = ? AND entry_type = 'regular' AND settlement_status = 'settled' AND settled_at = ?`
        )
        .run(nowMs, sRow.child_id, sRow.reviewed_at);
      revertedRegularCount = Number(regRes.changes || 0);
    }

    if (revertLinkedTime && sRow.reviewed_at) {
      const linkedTimes = db
        .prepare(
          `SELECT * FROM time_requests
           WHERE child_id = ? AND status = 'approved' AND reviewed_at = ?`
        )
        .all(sRow.child_id, sRow.reviewed_at);
      for (const tr of linkedTimes) {
        if (tr.linked_adjustment_id) {
          db.prepare('DELETE FROM adjustments WHERE id = ?').run(tr.linked_adjustment_id);
        }
        db.prepare(
          `UPDATE praise_checks
           SET time_status = 'unapplied', time_request_id = NULL, updated_at = ?
           WHERE time_request_id = ?`
        ).run(nowMs, tr.id);
        db.prepare(
          `UPDATE time_requests
           SET status = 'cancelled', linked_adjustment_id = NULL, reviewed_by = ?, reviewed_at = ?, note = ?
           WHERE id = ?`
        ).run(actorName, nowMs, cleanReason, tr.id);
        revertedTimeCount += 1;
        revertedTimeMinutes += Number(tr.net_minutes || 0);
      }
    }

    db.prepare(
      `UPDATE money_settlements
       SET status = 'cancelled', linked_allowance_entry_id = NULL, reviewed_by = ?, reviewed_at = ?, note = ?
       WHERE id = ?`
    ).run(actorName, nowMs, cleanReason, sRow.id);

    updated = db.prepare('SELECT * FROM money_settlements WHERE id = ?').get(sRow.id);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  const child = getChildById(sRow.child_id);
  writePraiseAuditLog({
    entityType: 'money_settlement',
    entityId: sRow.id,
    childId: sRow.child_id,
    action: 'cancel',
    requestedByRole: sRow.source_device === 'scheduler' ? 'system' : 'child',
    requestedByName: sRow.requested_by || child?.name || '',
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    beforeObj: sRow,
    afterObj: updated,
    reason: cleanReason,
    nowMs,
  });

  return {
    settlement: updated,
    reverted_check_count: revertedCheckCount,
    reverted_regular_count: revertedRegularCount,
    reverted_time_count: revertedTimeCount,
    reverted_time_minutes: revertedTimeMinutes,
  };
}

export function undoTimeRequest({ timeRequestId, actorName, reason = '', nowMs = Date.now() }) {
  const tRow = db.prepare('SELECT * FROM time_requests WHERE id = ?').get(Number(timeRequestId));
  if (!tRow) throw createPraiseError(404, '시간 반영 내역을 찾을 수 없습니다.');
  if (tRow.status !== 'approved') throw createPraiseError(409, '반영 완료된 시간 내역만 취소할 수 있습니다.');

  const cleanReason = String(reason || '').trim() || '시간 반영 취소(되돌리기)';
  let updated;
  let revertedCheckCount = 0;

  db.exec('BEGIN;');
  try {
    if (tRow.linked_adjustment_id) {
      db.prepare('DELETE FROM adjustments WHERE id = ?').run(tRow.linked_adjustment_id);
    }
    const chkRes = db
      .prepare(
        `UPDATE praise_checks
         SET time_status = 'unapplied', time_request_id = NULL, updated_at = ?
         WHERE time_request_id = ?`
      )
      .run(nowMs, tRow.id);
    revertedCheckCount = Number(chkRes.changes || 0);

    db.prepare(
      `UPDATE time_requests
       SET status = 'cancelled', linked_adjustment_id = NULL, reviewed_by = ?, reviewed_at = ?, note = ?
       WHERE id = ?`
    ).run(actorName, nowMs, cleanReason, tRow.id);

    updated = db.prepare('SELECT * FROM time_requests WHERE id = ?').get(tRow.id);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  const child = getChildById(tRow.child_id);
  writePraiseAuditLog({
    entityType: 'time_request',
    entityId: tRow.id,
    childId: tRow.child_id,
    action: 'cancel',
    requestedByRole: tRow.source_device === 'scheduler' ? 'system' : 'child',
    requestedByName: tRow.requested_by || child?.name || '',
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    beforeObj: tRow,
    afterObj: updated,
    reason: cleanReason,
    nowMs,
  });

  return {
    time_request: updated,
    reverted_check_count: revertedCheckCount,
  };
}

function prepareAutoSettlement({
  childId,
  actorRole = 'system',
  actorName = '스케줄러(자동)',
  sourceDevice = 'scheduler',
  note = '',
  autoApprovePending = true,
  createIfRegularPending = false,
  includeTime = true,
  timeTargetWeek = 'current',
  timeTargetWeekStart = null,
  nowMs = Date.now(),
}) {
  const approvedChecks = [];
  if (autoApprovePending) {
    const pendingChecks = db
      .prepare(
        `SELECT * FROM praise_checks
         WHERE child_id = ? AND confirm_status = 'pending'
         ORDER BY check_date ASC, id ASC`
      )
      .all(childId);

    for (const row of pendingChecks) {
      if (isQuotaExceededForPendingCheck(row)) continue;

      db.prepare(
        `UPDATE praise_checks
         SET confirm_status = 'approved', confirmed_by = ?, confirmed_at = ?, confirm_note = ?, updated_at = ?
         WHERE id = ?`
      ).run(actorName, nowMs, note || '자동 승인 처리', nowMs, row.id);
      const updated = db.prepare('SELECT * FROM praise_checks WHERE id = ?').get(row.id);
      writePraiseAuditLog({
        entityType: 'praise_check',
        entityId: row.id,
        childId: row.child_id,
        action: 'approve',
        requestedByRole: row.created_by_role,
        requestedByName: row.created_by_name,
        actorRole,
        actorName,
        source: sourceDevice,
        beforeObj: row,
        afterObj: updated,
        reason: note || '정산 단계 자동 승인',
        nowMs,
      });
      approvedChecks.push(updated);
    }
  }

  const eligible = getEligibleMoneyChecks(childId);
  const pendingRegAmt = Number(
    db
      .prepare(
        "SELECT COALESCE(SUM(amount), 0) AS s FROM allowance_entries WHERE child_id = ? AND entry_type = 'regular' AND settlement_status = 'pending'"
      )
      .get(childId).s || 0
  );

  const settlement = upsertOrMergeMoneySettlement({
    childId,
    eligible,
    weekStart: getPraiseWeekStart(nowMs),
    actorRole,
    actorName,
    sourceDevice,
    note,
    createEmpty: Boolean(createIfRegularPending && pendingRegAmt > 0),
    nowMs,
  });

  let timeRequest = null;
  if (includeTime) {
    timeRequest = createAutoTimeRequestFromUnapplied({
      childId,
      targetWeek: timeTargetWeek,
      targetWeekStart: timeTargetWeekStart,
      actorRole,
      actorName,
      sourceDevice,
      note: note || '정산 단계 자동 시간 적용 요청',
      nowMs,
    });
  }

  return { approvedChecks, settlement, timeRequest };
}

function isQuotaExceededForPendingCheck(row) {
  if (row.result === 'achieved' && row.item_id != null && (row.period_type === 'weekly' || row.period_type === 'monthly')) {
    const linkedItem = getPraiseItemById(row.item_id);
    const targetCount = linkedItem ? Math.max(1, Number(linkedItem.target_count || 1)) : 1;
    const others = getPeriodAchievedChecks({
      itemId: row.item_id,
      cycle: row.period_type,
      childId: row.child_id,
      checkDate: row.check_date,
      excludeCheckId: row.id,
      approvedOnly: true,
    });
    return others.length >= targetCount;
  }
  return false;
}

function normalizeIdSet(raw) {
  if (!Array.isArray(raw)) return null;
  const set = new Set();
  for (const v of raw) {
    const n = Number(v);
    if (Number.isInteger(n) && n > 0) set.add(n);
  }
  return set;
}

export async function executeParentSettlement({
  childId,
  actorName,
  settleNow = false,
  includeTime = true,
  settleRegular = true,
  timeTargetWeek = null,
  timeTargetWeekStart = null,
  selectedMoneyCheckIds = null,
  selectedRegularIds = null,
  selectedTimeCheckIds = null,
  nowMs = Date.now(),
}) {
  const child = getChildById(Number(childId));
  if (!child) throw createPraiseError(404, '자녀 정보를 찾을 수 없습니다.');

  const moneyIdSet = normalizeIdSet(selectedMoneyCheckIds);
  const regIdSet = normalizeIdSet(selectedRegularIds);
  const timeIdSet = normalizeIdSet(selectedTimeCheckIds);
  const isSelective = Boolean(settleNow && (moneyIdSet !== null || regIdSet !== null || timeIdSet !== null));

  if (isSelective) {
    const weekStart = getWeekStart(nowMs);
    const todayStr = getKstParts(nowMs).dateStr;

    const allChildChecks = db
      .prepare(
        `SELECT * FROM praise_checks
         WHERE child_id = ? AND confirm_status IN ('pending', 'auto_approved', 'approved')
         ORDER BY check_date ASC, id ASC`
      )
      .all(child.id);

    const candidateMoneyChecks = allChildChecks.filter((c) => {
      if (!['unsettled', 'requested'].includes(c.money_status)) return false;
      if (moneyIdSet !== null) return moneyIdSet.has(c.id);
      return true;
    });
    const candidateTimeChecks = includeTime
      ? allChildChecks.filter((c) => {
          if (!['unapplied', 'requested'].includes(c.time_status)) return false;
          if (timeIdSet !== null) return timeIdSet.has(c.id);
          return true;
        })
      : [];

    const allPendingRegulars = db
      .prepare(
        "SELECT * FROM allowance_entries WHERE child_id = ? AND entry_type = 'regular' AND settlement_status = 'pending' ORDER BY entry_date ASC, id ASC"
      )
      .all(child.id);
    const targetRegulars = settleRegular
      ? allPendingRegulars.filter((e) => (regIdSet !== null ? regIdSet.has(e.id) : true))
      : [];

    if (candidateMoneyChecks.length === 0 && targetRegulars.length === 0 && candidateTimeChecks.length === 0) {
      throw createPraiseError(400, '정산할 항목을 1개 이상 선택해 주세요.');
    }

    const totalOpenMoneyCount = allChildChecks.filter((c) => ['unsettled', 'requested'].includes(c.money_status)).length;
    const isPartialMoney = candidateMoneyChecks.length > 0 && candidateMoneyChecks.length < totalOpenMoneyCount;

    const approvedCheckAudits = [];
    const settledList = [];
    const settledRegularIds = [];
    const settledTimeList = [];
    let appliedTimeMinutes = 0;
    let settledEntryAudit = null;
    let createdSettlement = null;
    let createdTimeRequest = null;

    db.exec('BEGIN;');
    try {
      const approvedIdSet = new Set();
      const pendingToApprove = new Map();
      for (const c of [...candidateMoneyChecks, ...candidateTimeChecks]) {
        if (c.confirm_status === 'pending' && !pendingToApprove.has(c.id)) {
          pendingToApprove.set(c.id, c);
        }
      }
      for (const row of pendingToApprove.values()) {
        if (isQuotaExceededForPendingCheck(row)) continue;
        db.prepare(
          `UPDATE praise_checks
           SET confirm_status = 'approved', confirmed_by = ?, confirmed_at = ?, confirm_note = ?, updated_at = ?
           WHERE id = ?`
        ).run(actorName, nowMs, '선택 항목 정산 시 자동 승인', nowMs, row.id);
        const updated = db.prepare('SELECT * FROM praise_checks WHERE id = ?').get(row.id);
        approvedCheckAudits.push({ before: row, after: updated });
        approvedIdSet.add(row.id);
      }

      const selectedMoneyChecks = candidateMoneyChecks.filter(
        (c) => c.confirm_status !== 'pending' || approvedIdSet.has(c.id)
      );
      const selectedTimeChecks = candidateTimeChecks.filter(
        (c) => c.confirm_status !== 'pending' || approvedIdSet.has(c.id)
      );

      if (selectedMoneyChecks.length === 0 && targetRegulars.length === 0 && selectedTimeChecks.length === 0) {
        throw createPraiseError(400, '선택한 항목 중 정산 가능한 항목이 없습니다.');
      }

      // 1. Settle selected praise/penalty money checks into a clean approved settlement record
      if (selectedMoneyChecks.length > 0) {
        const touchedSettlementIds = new Set();
        for (const c of selectedMoneyChecks) {
          if (c.money_settlement_id) touchedSettlementIds.add(Number(c.money_settlement_id));
        }

        const { bonusSum, penaltySum, netAmount } = summarizeMoneyChecks(selectedMoneyChecks);
        const isNegative = netAmount < 0;
        const deductedFromRegular = isNegative ? Math.abs(netAmount) : 0;
        const noteText = isPartialMoney ? '부모 선택 항목 일부 정산' : '부모 정산 완료';

        const sInfo = db
          .prepare(
            `INSERT INTO money_settlements
             (child_id, period_week_start, total_bonus_amount, total_penalty_amount, net_amount,
              deducted_from_regular, item_count, status, requested_by, requested_at,
              reviewed_by, reviewed_at, source_device, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, 'web_ui', ?)`
          )
          .run(
            child.id,
            weekStart,
            bonusSum,
            penaltySum,
            netAmount,
            deductedFromRegular,
            selectedMoneyChecks.length,
            actorName,
            nowMs,
            actorName,
            nowMs,
            noteText
          );
        const newSid = Number(sInfo.lastInsertRowid);

        let entryId = null;
        if (netAmount !== 0) {
          const entryType = isNegative ? 'penalty' : 'praise_bonus';
          const title = isNegative
            ? `${formatWeekRangeKo(weekStart)} 벌금 초과분${isPartialMoney ? ' (일부 정산)' : ' (정기 용돈 차감)'}`
            : `${formatWeekRangeKo(weekStart)} 칭찬 보너스 정산${isPartialMoney ? ' (일부)' : ''}`;
          const entryInfo = db
            .prepare(
              `INSERT INTO allowance_entries
               (child_id, entry_type, category, title, source_person, amount, entry_date,
                settlement_status, settled_at, settled_by, linked_settlement_id, memo,
                created_by_role, created_by_name, created_at, updated_at)
               VALUES (?, ?, '칭찬정산', ?, '칭찬 정산 연동', ?, ?, 'settled', ?, ?, ?, ?, 'parent', ?, ?, ?)`
            )
            .run(
              child.id,
              entryType,
              title,
              netAmount,
              todayStr,
              nowMs,
              actorName,
              newSid,
              `${selectedMoneyChecks.length}건${isPartialMoney ? ' 일부' : ''} 정산 (+${bonusSum.toLocaleString()}원 / -${penaltySum.toLocaleString()}원)`,
              actorName,
              nowMs,
              nowMs
            );
          entryId = Number(entryInfo.lastInsertRowid);
          settledEntryAudit = db.prepare('SELECT * FROM allowance_entries WHERE id = ?').get(entryId);
          db.prepare('UPDATE money_settlements SET linked_allowance_entry_id = ? WHERE id = ?').run(entryId, newSid);
        }

        const updChk = db.prepare(
          "UPDATE praise_checks SET money_status = 'settled', money_settlement_id = ?, updated_at = ? WHERE id = ?"
        );
        for (const c of selectedMoneyChecks) updChk.run(newSid, nowMs, c.id);

        // Recompute any open requested settlements that had checks moved into newSid
        for (const oldSid of touchedSettlementIds) {
          if (oldSid === newSid) continue;
          const oldRow = db
            .prepare("SELECT * FROM money_settlements WHERE id = ? AND status = 'requested'")
            .get(oldSid);
          if (!oldRow) continue;
          const rem = db
            .prepare('SELECT * FROM praise_checks WHERE money_settlement_id = ? ORDER BY check_date ASC, id ASC')
            .all(oldSid);
          if (rem.length > 0) {
            const remSum = summarizeMoneyChecks(rem);
            db.prepare(
              `UPDATE money_settlements
               SET total_bonus_amount = ?, total_penalty_amount = ?, net_amount = ?, item_count = ?
               WHERE id = ?`
            ).run(remSum.bonusSum, remSum.penaltySum, remSum.netAmount, rem.length, oldSid);
          } else {
            db.prepare(
              `UPDATE money_settlements
               SET status = 'cancelled', reviewed_by = ?, reviewed_at = ?, note = '일부 항목 정산으로 분리 처리'
               WHERE id = ?`
            ).run(actorName, nowMs, oldSid);
          }
        }

        createdSettlement = db.prepare('SELECT * FROM money_settlements WHERE id = ?').get(newSid);
        settledList.push(createdSettlement);
      }

      // 2. Settle ONLY selected regular allowance entries
      if (targetRegulars.length > 0) {
        const updReg = db.prepare(
          "UPDATE allowance_entries SET settlement_status = 'settled', settled_at = ?, settled_by = ?, updated_at = ? WHERE id = ?"
        );
        for (const entry of targetRegulars) {
          updReg.run(nowMs, actorName, nowMs, entry.id);
          settledRegularIds.push(entry.id);
        }

        // If all regular entries are now settled and an empty regular-only requested settlement exists, close it cleanly
        const remRegCount = Number(
          db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM allowance_entries WHERE child_id = ? AND entry_type = 'regular' AND settlement_status = 'pending'"
            )
            .get(child.id).cnt || 0
        );
        if (remRegCount === 0) {
          const emptyReqs = db
            .prepare("SELECT * FROM money_settlements WHERE child_id = ? AND status = 'requested' AND item_count = 0")
            .all(child.id);
          for (const er of emptyReqs) {
            if (selectedMoneyChecks.length === 0) {
              db.prepare(
                `UPDATE money_settlements
                 SET status = 'approved', reviewed_by = ?, reviewed_at = ?, note = '정기 용돈 지급 완료'
                 WHERE id = ?`
              ).run(actorName, nowMs, er.id);
              const approvedEmpty = db.prepare('SELECT * FROM money_settlements WHERE id = ?').get(er.id);
              settledList.push(approvedEmpty);
            } else {
              db.prepare(
                `UPDATE money_settlements
                 SET status = 'cancelled', reviewed_by = ?, reviewed_at = ?, note = '칭찬·정기 통합 정산으로 처리'
                 WHERE id = ?`
              ).run(actorName, nowMs, er.id);
            }
          }
        }
      }

      // 3. Apply ONLY selected time checks (bonus/penalty game/media minutes)
      if (selectedTimeChecks.length > 0) {
        const touchedTimeReqIds = new Set();
        for (const c of selectedTimeChecks) {
          if (c.time_request_id) touchedTimeReqIds.add(Number(c.time_request_id));
        }

        const targetWeek = resolveTimeTargetWeek(timeTargetWeek || 'current', timeTargetWeekStart, nowMs);
        const { bonusMinutes, penaltyMinutes, netMinutes } = summarizeTimeChecks(selectedTimeChecks);
        let adjustmentId = null;

        if (netMinutes !== 0) {
          ensureWeekLedger(child.id, targetWeek, nowMs);
          const reasonText = `칭찬·벌금 시간 적용 (${selectedTimeChecks.length}건: +${bonusMinutes}분 / -${penaltyMinutes}분)`;
          const adjInfo = db
            .prepare(
              `INSERT INTO adjustments (child_id, week_start, delta_minutes, reason, kind, source_type, source_id, created_by, created_at)
               VALUES (?, ?, ?, ?, 'praise', 'time_request', NULL, ?, ?)`
            )
            .run(child.id, targetWeek, netMinutes, reasonText, actorName, nowMs);
          adjustmentId = Number(adjInfo.lastInsertRowid);
        }

        const tInfo = db
          .prepare(
            `INSERT INTO time_requests
             (child_id, target_week_start, total_bonus_minutes, total_penalty_minutes, net_minutes, item_count,
              status, requested_by, requested_at, reviewed_by, reviewed_at, linked_adjustment_id, source_device, note)
             VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?, 'web_ui', ?)`
          )
          .run(
            child.id,
            targetWeek,
            bonusMinutes,
            penaltyMinutes,
            netMinutes,
            selectedTimeChecks.length,
            actorName,
            nowMs,
            actorName,
            nowMs,
            adjustmentId,
            '정산 시 선택 항목 시간 반영'
          );
        const newTid = Number(tInfo.lastInsertRowid);
        if (adjustmentId) {
          db.prepare('UPDATE adjustments SET source_id = ? WHERE id = ?').run(newTid, adjustmentId);
        }

        const updTimeChk = db.prepare(
          "UPDATE praise_checks SET time_status = 'applied', time_request_id = ?, updated_at = ? WHERE id = ?"
        );
        for (const c of selectedTimeChecks) updTimeChk.run(newTid, nowMs, c.id);

        for (const oldTid of touchedTimeReqIds) {
          if (oldTid === newTid) continue;
          const oldTr = db
            .prepare("SELECT * FROM time_requests WHERE id = ? AND status = 'requested'")
            .get(oldTid);
          if (!oldTr) continue;
          const remT = db
            .prepare('SELECT * FROM praise_checks WHERE time_request_id = ? ORDER BY check_date ASC, id ASC')
            .all(oldTid);
          if (remT.length > 0) {
            const remTSum = summarizeTimeChecks(remT);
            db.prepare(
              `UPDATE time_requests
               SET total_bonus_minutes = ?, total_penalty_minutes = ?, net_minutes = ?, item_count = ?
               WHERE id = ?`
            ).run(remTSum.bonusMinutes, remTSum.penaltyMinutes, remTSum.netMinutes, remT.length, oldTid);
          } else {
            db.prepare(
              `UPDATE time_requests
               SET status = 'cancelled', reviewed_by = ?, reviewed_at = ?, note = '일부 항목 정산으로 분리 처리'
               WHERE id = ?`
            ).run(actorName, nowMs, oldTid);
          }
        }

        createdTimeRequest = db.prepare('SELECT * FROM time_requests WHERE id = ?').get(newTid);
        settledTimeList.push(createdTimeRequest);
        appliedTimeMinutes += Number(createdTimeRequest.net_minutes || 0);
      }

      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    }

    for (const a of approvedCheckAudits) {
      writePraiseAuditLog({
        entityType: 'praise_check',
        entityId: a.after.id,
        childId: child.id,
        action: 'approve',
        requestedByRole: a.before.created_by_role,
        requestedByName: a.before.created_by_name,
        actorRole: 'parent',
        actorName,
        source: 'web_ui',
        beforeObj: a.before,
        afterObj: a.after,
        reason: '선택 항목 정산 시 자동 승인',
        nowMs,
      });
    }
    if (createdSettlement) {
      writePraiseAuditLog({
        entityType: 'money_settlement',
        entityId: createdSettlement.id,
        childId: child.id,
        action: 'settle',
        requestedByRole: 'parent',
        requestedByName: actorName,
        actorRole: 'parent',
        actorName,
        source: 'web_ui',
        afterObj: createdSettlement,
        reason: isPartialMoney
          ? `선택 항목 일부 정산 (${createdSettlement.item_count}건)`
          : '주간 정산 승인 및 용돈 원장 반영',
        nowMs,
      });
    }
    if (createdTimeRequest) {
      writePraiseAuditLog({
        entityType: 'time_request',
        entityId: createdTimeRequest.id,
        childId: child.id,
        action: 'apply_time',
        requestedByRole: 'parent',
        requestedByName: actorName,
        actorRole: 'parent',
        actorName,
        source: 'web_ui',
        afterObj: createdTimeRequest,
        reason: `${createdTimeRequest.target_week_start} 주차 선택 시간 반영`,
        nowMs,
      });
    }

    const totalRegAmt = targetRegulars.reduce((acc, e) => acc + Number(e.amount || 0), 0);
    const totalMoneyNotif = Number(createdSettlement?.net_amount || 0) + totalRegAmt;
    if (settledList.length > 0 || settledRegularIds.length > 0 || settledTimeList.length > 0) {
      const msgParts = [];
      if (settledEntryAudit || settledRegularIds.length > 0) {
        msgParts.push(
          totalMoneyNotif >= 0
            ? `${totalMoneyNotif.toLocaleString('ko-KR')}원 정산`
            : `${totalMoneyNotif.toLocaleString('ko-KR')}원 차감`
        );
      }
      if (settledTimeList.length > 0) {
        const s = appliedTimeMinutes >= 0 ? `+${appliedTimeMinutes}분` : `${appliedTimeMinutes}분`;
        msgParts.push(`미디어 시간 ${s}`);
      }
      await dispatchEventAlerts({
        childId: child.id,
        childName: child.name,
        childToken: child.access_token,
        eventType: 'praise_settlement_approved',
        title: `✅ ${child.name} ${isPartialMoney ? '일부 ' : ''}정산 완료 (${actorName})`,
        body: `${msgParts.join(' · ') || '선택 항목 반영'} 처리되었어요.`,
        targetParents: false,
        targetChild: true,
        tag: `praise-settle-sel-${nowMs}`,
        childQuery: 'mode=praise&section=allowance',
      });
    }

    return {
      child_id: child.id,
      approved_count: approvedCheckAudits.length,
      settlement: createdSettlement,
      time_request: createdTimeRequest,
      settled_settlements: settledList,
      settled_regular_count: settledRegularIds.length,
      settled_time_requests: settledTimeList,
      applied_time_minutes: appliedTimeMinutes,
      settle_now: true,
      partial: Boolean(isPartialMoney),
    };
  }

  const { approvedChecks, settlement, timeRequest } = prepareAutoSettlement({
    childId: child.id,
    actorRole: 'parent',
    actorName,
    sourceDevice: 'web_ui',
    note: settleNow ? '부모 즉시 정산 처리' : '부모 수동 자동승인·정산 요청',
    createIfRegularPending: !settleNow,
    includeTime,
    timeTargetWeek: timeTargetWeek || 'current',
    timeTargetWeekStart,
    nowMs,
  });

  const pendingSettlements = db
    .prepare("SELECT id FROM money_settlements WHERE child_id = ? AND status = 'requested' ORDER BY id ASC")
    .all(child.id);
  const pendingRegulars = settleRegular
    ? db
        .prepare("SELECT * FROM allowance_entries WHERE child_id = ? AND entry_type = 'regular' AND settlement_status = 'pending' ORDER BY id ASC")
        .all(child.id)
    : [];
  const pendingTimeRequests = includeTime
    ? db
        .prepare("SELECT id FROM time_requests WHERE child_id = ? AND status = 'requested' ORDER BY id ASC")
        .all(child.id)
    : [];

  if (
    !settleNow &&
    approvedChecks.length === 0 &&
    !settlement &&
    !timeRequest &&
    pendingSettlements.length === 0 &&
    pendingRegulars.length === 0 &&
    pendingTimeRequests.length === 0
  ) {
    throw createPraiseError(400, '승인 대기 또는 정산할 금액·시간 항목이 없습니다.');
  }

  const settledList = [];
  const settledRegularIds = [];
  const settledTimeList = [];
  let appliedTimeMinutes = 0;

  if (settleNow) {
    if (pendingSettlements.length === 0 && pendingRegulars.length === 0 && pendingTimeRequests.length === 0) {
      throw createPraiseError(400, '정산 완료할 금액·용돈·시간 항목이 없습니다.');
    }
    for (const s of pendingSettlements) {
      const res = await reviewMoneySettlement({
        settlementId: s.id,
        decision: 'approve',
        actorName,
        nowMs,
      });
      settledList.push(res.settlement);
    }
    for (const entry of pendingRegulars) {
      settleAllowanceEntry(entry.id, actorName, nowMs);
      settledRegularIds.push(entry.id);
    }
    const overrideWeek =
      timeTargetWeekStart || timeTargetWeek
        ? resolveTimeTargetWeek(timeTargetWeek || 'current', timeTargetWeekStart, nowMs)
        : null;
    for (const tr of pendingTimeRequests) {
      const trRes = await reviewTimeRequest({
        timeRequestId: tr.id,
        decision: 'approve',
        overrideTargetWeekStart: overrideWeek,
        actorName,
        nowMs,
      });
      settledTimeList.push(trRes.time_request);
      appliedTimeMinutes += Number(trRes.time_request?.net_minutes || 0);
    }
  }

  return {
    child_id: child.id,
    approved_count: approvedChecks.length,
    settlement,
    time_request: timeRequest,
    settled_settlements: settledList,
    settled_regular_count: settledRegularIds.length,
    settled_time_requests: settledTimeList,
    applied_time_minutes: appliedTimeMinutes,
    settle_now: Boolean(settleNow),
  };
}

// ---------- Media Bonus/Penalty Time Requests (User chooses Current vs Next Week) ----------
function getEligibleTimeChecks(childId) {
  return db
    .prepare(
      `SELECT * FROM praise_checks
       WHERE child_id = ? AND time_status = 'unapplied'
         AND confirm_status IN ('auto_approved', 'approved')
       ORDER BY check_date ASC, id ASC`
    )
    .all(childId);
}

function summarizeTimeChecks(checks) {
  let bonusMinutes = 0;
  let penaltyMinutes = 0;
  for (const c of checks) {
    if (c.result === 'achieved') bonusMinutes += Number(c.snapshot_bonus_minutes || 0);
    else penaltyMinutes += Number(c.snapshot_penalty_minutes || 0);
  }
  return { bonusMinutes, penaltyMinutes, netMinutes: bonusMinutes - penaltyMinutes };
}

export async function createTimeRequest({
  child,
  targetWeek = 'current',
  targetWeekStart = null,
  note = '',
  sourceDevice = 'child_ui',
  nowMs = Date.now(),
}) {
  const win = getSettlementWindowStatus(child.id, nowMs);
  if (!win.allowed) {
    throw createPraiseError(403, win.label || '정산 요청 가능 시간에 요청할 수 있어요.');
  }

  const resolvedWeek = resolveTimeTargetWeek(targetWeek, targetWeekStart, nowMs, child.id);
  const eligible = getEligibleTimeChecks(child.id);
  if (eligible.length === 0) {
    throw createPraiseError(400, '적용 요청할 미적용 보너스/차감 시간 항목이 없습니다.');
  }

  const created = upsertOrMergeTimeRequest({
    childId: child.id,
    eligibleTime: eligible,
    resolvedWeek,
    actorRole: 'child',
    actorName: child.name,
    sourceDevice,
    note,
    nowMs,
  });

  const signStr = created.net_minutes >= 0 ? `+${created.net_minutes}분` : `${created.net_minutes}분`;
  await dispatchEventAlerts({
    childId: child.id,
    childName: child.name,
    childToken: child.access_token,
    eventType: 'praise_time_requested',
    title: `⏱️ ${child.name} 미디어 시간 적용 요청 (${signStr})`,
    body: `희망 주차: ${formatWeekRangeKo(created.target_week_start)} · ${created.item_count}건 (+${created.total_bonus_minutes}분 / -${created.total_penalty_minutes}분)`,
    targetParents: true,
    targetChild: false,
    tag: `praise-timereq-${created.id}`,
    parentUrl: `/parent?mode=praise&tab=inbox&filter=time_request&focus=time-${created.id}`,
    webhookPayload: { time_request_id: created.id, net_minutes: created.net_minutes, target_week_start: created.target_week_start },
  });

  return created;
}

export async function reviewTimeRequest({
  timeRequestId,
  decision,
  overrideTargetWeekStart = null,
  rejectionReason = '',
  actorName,
  nowMs = Date.now(),
}) {
  if (!['approve', 'reject'].includes(decision)) {
    throw createPraiseError(400, '결정은 approve 또는 reject여야 합니다.');
  }
  const tRow = db.prepare('SELECT * FROM time_requests WHERE id = ?').get(Number(timeRequestId));
  if (!tRow) throw createPraiseError(404, '시간 적용 요청을 찾을 수 없습니다.');
  if (tRow.status !== 'requested') throw createPraiseError(409, '이미 처리된 요청입니다.');

  const child = getChildById(tRow.child_id);
  const cleanReason = String(rejectionReason || '').trim();
  if (decision === 'reject' && !cleanReason) {
    throw createPraiseError(400, '반려 시 사유를 반드시 입력해 주세요.');
  }

  const rawTargetWeek =
    overrideTargetWeekStart && isValidDateStr(overrideTargetWeekStart)
      ? getWeekStart(overrideTargetWeekStart)
      : tRow.target_week_start;
  const targetWeek = clampToOpenTimerWeek(tRow.child_id, rawTargetWeek, nowMs);

  let updated;
  let adjustmentId = null;

  db.exec('BEGIN;');
  try {
    if (decision === 'reject') {
      db.prepare(
        `UPDATE time_requests
         SET status = 'rejected', rejection_reason = ?, reviewed_by = ?, reviewed_at = ?
         WHERE id = ?`
      ).run(cleanReason, actorName, nowMs, tRow.id);
      db.prepare(
        `UPDATE praise_checks
         SET time_status = 'unapplied', time_request_id = NULL, updated_at = ?
         WHERE time_request_id = ?`
      ).run(nowMs, tRow.id);
    } else {
      if (tRow.net_minutes !== 0) {
        ensureWeekLedger(tRow.child_id, targetWeek, nowMs);
        const reasonText = `칭찬·벌금 시간 적용 (${tRow.item_count}건: +${tRow.total_bonus_minutes}분 / -${tRow.total_penalty_minutes}분)`;
        const adjInfo = db
          .prepare(
            `INSERT INTO adjustments (child_id, week_start, delta_minutes, reason, kind, source_type, source_id, created_by, created_at)
             VALUES (?, ?, ?, ?, 'praise', 'time_request', ?, ?, ?)`
          )
          .run(tRow.child_id, targetWeek, tRow.net_minutes, reasonText, tRow.id, actorName, nowMs);
        adjustmentId = Number(adjInfo.lastInsertRowid);
      }

      db.prepare(
        `UPDATE time_requests
         SET status = 'approved', target_week_start = ?, linked_adjustment_id = ?, reviewed_by = ?, reviewed_at = ?
         WHERE id = ?`
      ).run(targetWeek, adjustmentId, actorName, nowMs, tRow.id);

      db.prepare(
        "UPDATE praise_checks SET time_status = 'applied', updated_at = ? WHERE time_request_id = ?"
      ).run(nowMs, tRow.id);
    }

    updated = db.prepare('SELECT * FROM time_requests WHERE id = ?').get(tRow.id);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  writePraiseAuditLog({
    entityType: 'time_request',
    entityId: tRow.id,
    childId: tRow.child_id,
    action: decision === 'approve' ? 'apply_time' : 'reject',
    requestedByRole: 'child',
    requestedByName: child?.name || tRow.requested_by,
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    beforeObj: tRow,
    afterObj: updated,
    reason: cleanReason || `${targetWeek} 주차 가감 시간 반영`,
    nowMs,
  });

  if (child) {
    const signStr = tRow.net_minutes >= 0 ? `+${formatMinutesKo(tRow.net_minutes)}` : formatMinutesKo(tRow.net_minutes);
    await dispatchEventAlerts({
      childId: child.id,
      childName: child.name,
      childToken: child.access_token,
      eventType: decision === 'approve' ? 'praise_time_approved' : 'praise_time_rejected',
      title:
        decision === 'approve'
          ? `✅ ${child.name} 미디어 시간 ${signStr} 반영 (${actorName})`
          : `↩️ ${child.name} 시간 적용 요청 반려 (${actorName})`,
      body:
        decision === 'approve'
          ? `${formatWeekRangeKo(targetWeek)} 사용 가능 시간에 반영되었습니다.`
          : `반려 사유: ${cleanReason}`,
      targetParents: false,
      targetChild: true,
      tag: `praise-timereq-${tRow.id}`,
      childQuery:
        decision === 'approve'
          ? 'mode=timer&tab=ledger'
          : `mode=praise&section=requests&focus=c-time-${tRow.id}`,
    });
  }

  return { time_request: updated, adjustment_id: adjustmentId };
}

// ---------- Allowance Rules & Ledger ----------
export function getAllowanceRules(childId = null) {
  if (childId != null) {
    return db
      .prepare(
        `SELECT r.*, c.name AS child_name
         FROM allowance_rules r
         JOIN children c ON c.id = r.child_id
         WHERE r.child_id = ?
         ORDER BY r.is_active DESC, r.id ASC`
      )
      .all(childId);
  }
  return db
    .prepare(
      `SELECT r.*, c.name AS child_name
       FROM allowance_rules r
       JOIN children c ON c.id = r.child_id
       ORDER BY r.is_active DESC, c.sort_order ASC, r.id ASC`
    )
    .all();
}

export function createAllowanceRule(body, actorName, nowMs = Date.now()) {
  const childId = Number(body.child_id);
  const child = getChildById(childId);
  if (!child) throw createPraiseError(400, '대상 자녀를 선택해 주세요.');
  const title = String(body.title || '').trim();
  if (!title) throw createPraiseError(400, '정기 용돈 이름을 입력해 주세요.');
  const amount = parseNonNegInt(body.amount, '정기 용돈 금액', 0, 10_000_000);
  if (amount <= 0) throw createPraiseError(400, '정기 용돈 금액은 0원보다 커야 합니다.');
  const cycle = body.cycle === 'monthly' ? 'monthly' : 'weekly';
  const payDay = Number(body.pay_day ?? (cycle === 'weekly' ? 0 : 1));
  if (cycle === 'weekly' && (!Number.isInteger(payDay) || payDay < 0 || payDay > 6)) {
    throw createPraiseError(400, '주간 지급 요일은 0(일)~6(토) 사이여야 합니다.');
  }
  if (cycle === 'monthly' && (!Number.isInteger(payDay) || payDay < 1 || payDay > 31)) {
    throw createPraiseError(400, '월간 지급일은 1~31 사이여야 합니다.');
  }
  const payTime = String(body.pay_time_hhmm || '09:00').trim();
  if (!isValidHhmm(payTime)) throw createPraiseError(400, '지급 시각(HH:MM) 형식이 올바르지 않습니다.');
  const startDate = String(body.start_date || '').trim() || getKstParts(nowMs).dateStr;
  if (!isValidDateStr(startDate)) throw createPraiseError(400, '시작일 형식(YYYY-MM-DD)이 올바르지 않습니다.');
  const endDateRaw = String(body.end_date || '').trim();
  const endDate = endDateRaw || null;
  if (endDate && (!isValidDateStr(endDate) || endDate < startDate)) {
    throw createPraiseError(400, '종료일이 올바르지 않습니다.');
  }
  const isActive = body.is_active === false ? 0 : 1;

  const info = db
    .prepare(
      `INSERT INTO allowance_rules
       (child_id, title, amount, cycle, pay_day, pay_time_hhmm, start_date, end_date, is_active, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(childId, title, amount, cycle, payDay, payTime, startDate, endDate, isActive, actorName, actorName, nowMs, nowMs);

  const created = db.prepare('SELECT r.*, c.name AS child_name FROM allowance_rules r JOIN children c ON c.id = r.child_id WHERE r.id = ?').get(Number(info.lastInsertRowid));
  writePraiseAuditLog({
    entityType: 'allowance_rule',
    entityId: created.id,
    childId,
    action: 'create',
    requestedByRole: 'parent',
    requestedByName: actorName,
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    afterObj: created,
    nowMs,
  });
  return created;
}

export function updateAllowanceRule(id, body, actorName, nowMs = Date.now()) {
  const existing = db.prepare('SELECT * FROM allowance_rules WHERE id = ?').get(Number(id));
  if (!existing) throw createPraiseError(404, '정기 용돈 규칙을 찾을 수 없습니다.');

  const title = body.title != null ? String(body.title).trim() : existing.title;
  if (!title) throw createPraiseError(400, '정기 용돈 이름을 입력해 주세요.');
  const amount = body.amount != null ? parseNonNegInt(body.amount, '정기 용돈 금액', existing.amount, 10_000_000) : existing.amount;
  if (amount <= 0) throw createPraiseError(400, '금액은 0원보다 커야 합니다.');
  const cycle = body.cycle != null ? (body.cycle === 'monthly' ? 'monthly' : 'weekly') : existing.cycle;
  const payDay = body.pay_day != null ? Number(body.pay_day) : existing.pay_day;
  const payTime = body.pay_time_hhmm != null ? String(body.pay_time_hhmm).trim() : existing.pay_time_hhmm;
  if (!isValidHhmm(payTime)) throw createPraiseError(400, '지급 시각(HH:MM) 형식이 올바르지 않습니다.');
  const startDate = body.start_date != null ? String(body.start_date).trim() : existing.start_date;
  const endDate =
    body.end_date !== undefined ? (String(body.end_date || '').trim() || null) : existing.end_date;
  const isActive = body.is_active != null ? (body.is_active ? 1 : 0) : existing.is_active;

  db.prepare(
    `UPDATE allowance_rules
     SET title = ?, amount = ?, cycle = ?, pay_day = ?, pay_time_hhmm = ?,
         start_date = ?, end_date = ?, is_active = ?, updated_by = ?, updated_at = ?
     WHERE id = ?`
  ).run(title, amount, cycle, payDay, payTime, startDate, endDate, isActive, actorName, nowMs, existing.id);

  const updated = db.prepare('SELECT r.*, c.name AS child_name FROM allowance_rules r JOIN children c ON c.id = r.child_id WHERE r.id = ?').get(existing.id);
  writePraiseAuditLog({
    entityType: 'allowance_rule',
    entityId: existing.id,
    childId: existing.child_id,
    action: 'update',
    requestedByRole: 'parent',
    requestedByName: actorName,
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    beforeObj: existing,
    afterObj: updated,
    nowMs,
  });
  return updated;
}

export function deleteAllowanceRule(id, actorName, nowMs = Date.now()) {
  const existing = db.prepare('SELECT * FROM allowance_rules WHERE id = ?').get(Number(id));
  if (!existing) throw createPraiseError(404, '정기 용돈 규칙을 찾을 수 없습니다.');
  db.prepare('DELETE FROM allowance_rules WHERE id = ?').run(existing.id);
  writePraiseAuditLog({
    entityType: 'allowance_rule',
    entityId: existing.id,
    childId: existing.child_id,
    action: 'delete',
    requestedByRole: 'parent',
    requestedByName: actorName,
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    beforeObj: existing,
    nowMs,
  });
  return { ok: true };
}

export function createAllowanceEntry({ body, actorRole, actorName, forcedChildId = null, source = 'web_ui', nowMs = Date.now() }) {
  const childId = forcedChildId != null ? Number(forcedChildId) : Number(body.child_id);
  const child = getChildById(childId);
  if (!child) throw createPraiseError(400, '대상 자녀를 선택해 주세요.');

  const validTypes = actorRole === 'child' ? ['expense'] : ['regular', 'praise_bonus', 'gift', 'other', 'penalty', 'expense'];
  const entryType = actorRole === 'child' ? 'expense' : String(body.entry_type || 'gift').trim();
  if (!validTypes.includes(entryType)) {
    throw createPraiseError(400, '올바르지 않은 용돈 구분입니다.');
  }

  const title = String(body.title || '').trim();
  if (!title) throw createPraiseError(400, '내용을 입력해 주세요.');

  const rawAmt = Number(body.amount);
  if (!Number.isFinite(rawAmt) || !Number.isInteger(rawAmt) || rawAmt === 0) {
    throw createPraiseError(400, '금액은 0이 아닌 정수(원)여야 합니다.');
  }
  const absAmt = Math.abs(rawAmt);
  if (absAmt > 100_000_000) throw createPraiseError(400, '금액이 너무 큽니다.');
  const signedAmount = entryType === 'expense' || entryType === 'penalty' ? -absAmt : absAmt;

  const entryDate = String(body.entry_date || '').trim() || getKstParts(nowMs).dateStr;
  if (!isValidDateStr(entryDate)) throw createPraiseError(400, '날짜 형식(YYYY-MM-DD)이 올바르지 않습니다.');

  const category = String(body.category || (entryType === 'expense' ? '간식' : '')).trim();
  const sourcePerson = String(
    body.source_person || (actorRole === 'child' ? `${child.name} 입력` : `${actorName} 입력`)
  ).trim();
  const memo = String(body.memo || '').trim();
  const settlementStatus =
    actorRole === 'child' || entryType === 'expense'
      ? 'settled'
      : body.settlement_status === 'pending'
        ? 'pending'
        : 'settled';
  const settledAt = settlementStatus === 'settled' ? nowMs : null;
  const settledBy = settlementStatus === 'settled' ? actorName : '';

  const info = db
    .prepare(
      `INSERT INTO allowance_entries
       (child_id, entry_type, category, title, source_person, amount, entry_date,
        settlement_status, settled_at, settled_by, memo, created_by_role, created_by_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      childId,
      entryType,
      category,
      title,
      sourcePerson,
      signedAmount,
      entryDate,
      settlementStatus,
      settledAt,
      settledBy,
      memo,
      actorRole,
      actorName,
      nowMs,
      nowMs
    );

  const created = db
    .prepare('SELECT e.*, c.name AS child_name FROM allowance_entries e JOIN children c ON c.id = e.child_id WHERE e.id = ?')
    .get(Number(info.lastInsertRowid));

  writePraiseAuditLog({
    entityType: 'allowance_entry',
    entityId: created.id,
    childId,
    action: 'create',
    requestedByRole: actorRole,
    requestedByName: actorName,
    actorRole,
    actorName,
    source,
    afterObj: created,
    nowMs,
  });
  return created;
}

export function settleAllowanceEntry(id, actorName, nowMs = Date.now()) {
  const existing = db.prepare('SELECT * FROM allowance_entries WHERE id = ?').get(Number(id));
  if (!existing) throw createPraiseError(404, '용돈 내역을 찾을 수 없습니다.');
  db.prepare(
    "UPDATE allowance_entries SET settlement_status = 'settled', settled_at = ?, settled_by = ?, updated_at = ? WHERE id = ?"
  ).run(nowMs, actorName, nowMs, existing.id);
  const updated = db
    .prepare('SELECT e.*, c.name AS child_name FROM allowance_entries e JOIN children c ON c.id = e.child_id WHERE e.id = ?')
    .get(existing.id);
  writePraiseAuditLog({
    entityType: 'allowance_entry',
    entityId: existing.id,
    childId: existing.child_id,
    action: 'settle',
    requestedByRole: 'parent',
    requestedByName: actorName,
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    beforeObj: existing,
    afterObj: updated,
    reason: '용돈 지급/정산 완료 처리',
    nowMs,
  });
  return updated;
}

export function unsettleAllowanceEntry(id, actorName, nowMs = Date.now()) {
  const existing = db.prepare('SELECT * FROM allowance_entries WHERE id = ?').get(Number(id));
  if (!existing) throw createPraiseError(404, '용돈 내역을 찾을 수 없습니다.');
  if (existing.entry_type !== 'regular') {
    throw createPraiseError(400, '정기 용돈 항목만 미지급 상태로 되돌릴 수 있습니다.');
  }
  if (existing.settlement_status !== 'settled') {
    throw createPraiseError(409, '이미 미지급 상태인 항목입니다.');
  }
  db.prepare(
    "UPDATE allowance_entries SET settlement_status = 'pending', settled_at = NULL, settled_by = '', updated_at = ? WHERE id = ?"
  ).run(nowMs, existing.id);
  const updated = db
    .prepare('SELECT e.*, c.name AS child_name FROM allowance_entries e JOIN children c ON c.id = e.child_id WHERE e.id = ?')
    .get(existing.id);
  writePraiseAuditLog({
    entityType: 'allowance_entry',
    entityId: existing.id,
    childId: existing.child_id,
    action: 'cancel',
    requestedByRole: 'parent',
    requestedByName: actorName,
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    beforeObj: existing,
    afterObj: updated,
    reason: '정기 용돈 지급 완료 취소(미지급 복원)',
    nowMs,
  });
  return updated;
}

export function deleteAllowanceEntry(id, actorName, nowMs = Date.now()) {
  const existing = db.prepare('SELECT * FROM allowance_entries WHERE id = ?').get(Number(id));
  if (!existing) throw createPraiseError(404, '용돈 내역을 찾을 수 없습니다.');
  db.exec('BEGIN;');
  try {
    if (existing.linked_settlement_id) {
      db.prepare(
        `UPDATE praise_checks
         SET money_status = 'unsettled', money_settlement_id = NULL, updated_at = ?
         WHERE money_settlement_id = ?`
      ).run(nowMs, existing.linked_settlement_id);
      db.prepare(
        `UPDATE money_settlements
         SET status = 'cancelled', linked_allowance_entry_id = NULL, reviewed_by = ?, reviewed_at = ?, note = '원장 삭제로 정산 취소'
         WHERE id = ?`
      ).run(actorName, nowMs, existing.linked_settlement_id);
    }
    db.prepare('DELETE FROM allowance_entries WHERE id = ?').run(existing.id);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }
  writePraiseAuditLog({
    entityType: 'allowance_entry',
    entityId: existing.id,
    childId: existing.child_id,
    action: 'delete',
    requestedByRole: 'parent',
    requestedByName: actorName,
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    beforeObj: existing,
    nowMs,
  });
  return { ok: true };
}

export function getChildAllowanceBalance(childId) {
  return (
    db.prepare('SELECT COALESCE(SUM(amount), 0) AS total FROM allowance_entries WHERE child_id = ?').get(childId).total || 0
  );
}

export function getAllowanceSummary({ childId = null, month = null, fromDate = null, toDate = null } = {}) {
  const kst = getKstParts();
  const targetMonth = month && isValidMonthStr(month) ? month : kst.dateStr.slice(0, 7);
  const clauses = [];
  const params = [];

  if (childId != null) {
    clauses.push('e.child_id = ?');
    params.push(childId);
  }
  if (fromDate && isValidDateStr(fromDate)) {
    clauses.push('e.entry_date >= ?');
    params.push(fromDate);
  } else if (!toDate && targetMonth) {
    clauses.push('e.entry_date LIKE ?');
    params.push(`${targetMonth}%`);
  }
  if (toDate && isValidDateStr(toDate)) {
    clauses.push('e.entry_date <= ?');
    params.push(toDate);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const entries = db
    .prepare(
      `SELECT e.*, c.name AS child_name
       FROM allowance_entries e
       JOIN children c ON c.id = e.child_id
       ${where}
       ORDER BY e.entry_date DESC, e.id DESC
       LIMIT 200`
    )
    .all(...params);

  const children = childId != null ? [getChildById(childId)].filter(Boolean) : getAllChildren();
  const balances = children.map((c) => ({
    child_id: c.id,
    child_name: c.name,
    balance: getChildAllowanceBalance(c.id),
  }));

  let regularTotal = 0;
  let irregularTotal = 0;
  let praiseBonusTotal = 0;
  let penaltyTotal = 0;
  let expenseTotal = 0;

  for (const e of entries) {
    if (e.entry_type === 'regular') regularTotal += e.amount;
    else if (e.entry_type === 'praise_bonus') praiseBonusTotal += e.amount;
    else if (e.entry_type === 'gift' || e.entry_type === 'other') irregularTotal += e.amount;
    else if (e.entry_type === 'penalty') penaltyTotal += e.amount;
    else if (e.entry_type === 'expense') expenseTotal += e.amount;
  }

  return {
    month: targetMonth,
    balances,
    rules: getAllowanceRules(childId),
    entries,
    bank_accounts: getChildBankAccounts(childId),
    totals: {
      regular: regularTotal,
      praise_bonus: praiseBonusTotal,
      irregular: irregularTotal,
      penalty: penaltyTotal,
      expense: expenseTotal,
    },
  };
}

// ---------- Queries: Pending Inbox, Child State, History, Calendar, Audit ----------
export function getPraisePendingSummary() {
  const itemReqCount = db.prepare("SELECT COUNT(*) AS cnt FROM praise_item_requests WHERE status = 'pending'").get().cnt;
  const checkConfirmCount = db.prepare("SELECT COUNT(*) AS cnt FROM praise_checks WHERE confirm_status = 'pending'").get().cnt;
  const settlementCount = db.prepare("SELECT COUNT(*) AS cnt FROM money_settlements WHERE status = 'requested'").get().cnt;
  const regularAllowanceCount = db
    .prepare("SELECT COUNT(*) AS cnt FROM allowance_entries WHERE entry_type = 'regular' AND settlement_status = 'pending'")
    .get().cnt;
  const timeReqCount = db.prepare("SELECT COUNT(*) AS cnt FROM time_requests WHERE status = 'requested'").get().cnt;
  return {
    item_requests: itemReqCount,
    check_confirms: checkConfirmCount,
    money_settlements: settlementCount,
    regular_allowances: regularAllowanceCount,
    time_requests: timeReqCount,
    total: itemReqCount + checkConfirmCount + settlementCount + regularAllowanceCount + timeReqCount,
  };
}

export function getParentPraiseInbox() {
  const itemRequests = db
    .prepare(
      `SELECT r.*, c.name AS child_name
       FROM praise_item_requests r
       JOIN children c ON c.id = r.child_id
       WHERE r.status = 'pending'
       ORDER BY r.created_at ASC`
    )
    .all();

  const checkConfirms = db
    .prepare(
      `SELECT pc.*, c.name AS child_name, COALESCE(pi.description, '') AS item_description
       FROM praise_checks pc
       JOIN children c ON c.id = pc.child_id
       LEFT JOIN praise_items pi ON pi.id = pc.item_id
       WHERE pc.confirm_status = 'pending'
       ORDER BY pc.check_date DESC, pc.id ASC`
    )
    .all();

  const moneySettlements = db
    .prepare(
      `SELECT ms.*, c.name AS child_name,
         (SELECT COALESCE(SUM(ae.amount), 0) FROM allowance_entries ae WHERE ae.child_id = ms.child_id AND ae.entry_type = 'regular' AND ae.settlement_status = 'pending') AS pending_regular_amount
       FROM money_settlements ms
       JOIN children c ON c.id = ms.child_id
       WHERE ms.status = 'requested'
       ORDER BY ms.requested_at ASC`
    )
    .all();

  const pendingRegularEntries = db
    .prepare(
      `SELECT ae.*, c.name AS child_name
       FROM allowance_entries ae
       JOIN children c ON c.id = ae.child_id
       WHERE ae.entry_type = 'regular' AND ae.settlement_status = 'pending'
       ORDER BY ae.entry_date ASC, ae.id ASC`
    )
    .all();

  const timeRequests = db
    .prepare(
      `SELECT tr.*, c.name AS child_name
       FROM time_requests tr
       JOIN children c ON c.id = tr.child_id
       WHERE tr.status = 'requested'
       ORDER BY tr.requested_at ASC`
    )
    .all();

  const childrenRows = db.prepare('SELECT id, name FROM children ORDER BY sort_order ASC, id ASC').all();
  const childTimeMetaMap = new Map();
  const childSelectableMap = new Map();
  const manualSettleCandidates = childrenRows
    .map((ch) => {
      const pendingCheckRows = db
        .prepare("SELECT * FROM praise_checks WHERE child_id = ? AND confirm_status = 'pending' ORDER BY check_date ASC, id ASC")
        .all(ch.id);
      let pendingMoneyBonus = 0;
      let pendingMoneyPenalty = 0;
      let pendingTimeBonus = 0;
      let pendingTimePenalty = 0;
      let pendingTimeCount = 0;
      for (const pc of pendingCheckRows) {
        if (pc.money_status === 'unsettled') {
          if (pc.result === 'achieved') pendingMoneyBonus += Number(pc.snapshot_bonus_amount || 0);
          else pendingMoneyPenalty += Number(pc.snapshot_penalty_amount || 0);
        }
        if (pc.time_status === 'unapplied') {
          pendingTimeCount += 1;
          if (pc.result === 'achieved') pendingTimeBonus += Number(pc.snapshot_bonus_minutes || 0);
          else pendingTimePenalty += Number(pc.snapshot_penalty_minutes || 0);
        }
      }

      const eligible = getEligibleMoneyChecks(ch.id);
      const { bonusSum: unsettledBonusAmt, penaltySum: unsettledPenaltyAmt, netAmount } = summarizeMoneyChecks(eligible);
      const eligibleTime = getEligibleTimeChecks(ch.id);
      const {
        bonusMinutes: unappliedBonusMin,
        penaltyMinutes: unappliedPenaltyMin,
        netMinutes: unappliedNetMin,
      } = summarizeTimeChecks(eligibleTime);

      const pendingRegRows = db
        .prepare(
          "SELECT id, title, amount, entry_date FROM allowance_entries WHERE child_id = ? AND entry_type = 'regular' AND settlement_status = 'pending' ORDER BY entry_date ASC, id ASC"
        )
        .all(ch.id);
      const pendingRegAmt = pendingRegRows.reduce((acc, r) => acc + Number(r.amount || 0), 0);
      const reqSettlements = db
        .prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(net_amount), 0) AS s FROM money_settlements WHERE child_id = ? AND status = 'requested'")
        .get(ch.id);
      const reqTimes = db
        .prepare(
          `SELECT COUNT(*) AS cnt,
             COALESCE(SUM(total_bonus_minutes), 0) AS bonus_m,
             COALESCE(SUM(total_penalty_minutes), 0) AS penalty_m,
             COALESCE(SUM(net_minutes), 0) AS net_m
           FROM time_requests
           WHERE child_id = ? AND status = 'requested'`
        )
        .get(ch.id);

      const openCheckRows = db
        .prepare(
          `SELECT * FROM praise_checks
           WHERE child_id = ?
             AND confirm_status IN ('pending', 'auto_approved', 'approved')
             AND (money_status IN ('unsettled', 'requested') OR time_status IN ('unapplied', 'requested'))
           ORDER BY check_date ASC, id ASC`
        )
        .all(ch.id);

      const moneyCheckItems = openCheckRows
        .filter((c) => ['unsettled', 'requested'].includes(c.money_status))
        .map((c) => {
          const amount =
            c.result === 'achieved'
              ? Number(c.snapshot_bonus_amount || 0)
              : -Number(c.snapshot_penalty_amount || 0);
          return {
            id: c.id,
            check_date: c.check_date,
            result: c.result,
            snapshot_title: c.snapshot_title,
            confirm_status: c.confirm_status,
            money_status: c.money_status,
            money_settlement_id: c.money_settlement_id ?? null,
            amount,
          };
        });

      const timeCheckItems = openCheckRows
        .filter((c) => ['unapplied', 'requested'].includes(c.time_status))
        .map((c) => {
          const minutes =
            c.result === 'achieved'
              ? Number(c.snapshot_bonus_minutes || 0)
              : -Number(c.snapshot_penalty_minutes || 0);
          return {
            id: c.id,
            check_date: c.check_date,
            result: c.result,
            snapshot_title: c.snapshot_title,
            confirm_status: c.confirm_status,
            time_status: c.time_status,
            time_request_id: c.time_request_id ?? null,
            minutes,
          };
        });

      const regularItems = pendingRegRows.map((r) => ({
        id: r.id,
        title: r.title,
        entry_date: r.entry_date,
        amount: Number(r.amount || 0),
      }));

      const selectableMeta = {
        regular_items: regularItems,
        money_check_items: moneyCheckItems,
        time_check_items: timeCheckItems,
      };
      childSelectableMap.set(ch.id, selectableMeta);

      const timeMeta = {
        unapplied_time_count: eligibleTime.length,
        unapplied_bonus_minutes: Number(unappliedBonusMin || 0),
        unapplied_penalty_minutes: Number(unappliedPenaltyMin || 0),
        unapplied_net_minutes: Number(unappliedNetMin || 0),
        requested_time_count: Number(reqTimes.cnt || 0),
        requested_time_bonus_minutes: Number(reqTimes.bonus_m || 0),
        requested_time_penalty_minutes: Number(reqTimes.penalty_m || 0),
        requested_time_net_minutes: Number(reqTimes.net_m || 0),
        pending_check_time_count: pendingTimeCount,
        pending_check_bonus_minutes: pendingTimeBonus,
        pending_check_penalty_minutes: pendingTimePenalty,
        pending_check_time_net: pendingTimeBonus - pendingTimePenalty,
      };
      childTimeMetaMap.set(ch.id, timeMeta);

      return {
        child_id: ch.id,
        child_name: ch.name,
        pending_check_count: pendingCheckRows.length,
        pending_check_bonus_amount: pendingMoneyBonus,
        pending_check_penalty_amount: pendingMoneyPenalty,
        pending_check_money_net: pendingMoneyBonus - pendingMoneyPenalty,
        unsettled_check_count: eligible.length,
        unsettled_bonus_amount: Number(unsettledBonusAmt || 0),
        unsettled_penalty_amount: Number(unsettledPenaltyAmt || 0),
        unsettled_net_amount: Number(netAmount || 0),
        requested_settlement_count: Number(reqSettlements.cnt || 0),
        requested_settlement_net: Number(reqSettlements.s || 0),
        pending_regular_amount: Number(pendingRegAmt || 0),
        ...timeMeta,
        ...selectableMeta,
      };
    })
    .filter(
      (c) =>
        c.pending_check_count > 0 ||
        c.unsettled_check_count > 0 ||
        c.requested_settlement_count > 0 ||
        c.pending_regular_amount > 0 ||
        c.unapplied_time_count > 0 ||
        c.requested_time_count > 0
    );

  const enrichedMoneySettlements = moneySettlements.map((ms) => {
    const tm = childTimeMetaMap.get(ms.child_id) || {
      unapplied_time_count: 0,
      unapplied_bonus_minutes: 0,
      unapplied_penalty_minutes: 0,
      unapplied_net_minutes: 0,
      requested_time_count: 0,
      requested_time_bonus_minutes: 0,
      requested_time_penalty_minutes: 0,
      requested_time_net_minutes: 0,
      pending_check_time_count: 0,
      pending_check_bonus_minutes: 0,
      pending_check_penalty_minutes: 0,
      pending_check_time_net: 0,
    };
    const sel = childSelectableMap.get(ms.child_id) || {
      regular_items: [],
      money_check_items: [],
      time_check_items: [],
    };
    return {
      ...ms,
      ...tm,
      ...sel,
    };
  });

  const recentSettledSettlements = db
    .prepare(
      `SELECT ms.*, c.name AS child_name,
         (SELECT COALESCE(SUM(ae.amount), 0)
            FROM allowance_entries ae
           WHERE ae.child_id = ms.child_id
             AND ae.entry_type = 'regular'
             AND ae.settlement_status = 'settled'
             AND ms.reviewed_at IS NOT NULL
             AND ae.settled_at = ms.reviewed_at) AS linked_regular_amount,
         (SELECT COALESCE(SUM(tr.net_minutes), 0)
            FROM time_requests tr
           WHERE tr.child_id = ms.child_id
             AND tr.status = 'approved'
             AND ms.reviewed_at IS NOT NULL
             AND tr.reviewed_at = ms.reviewed_at) AS linked_time_minutes,
         (SELECT COUNT(*)
            FROM time_requests tr
           WHERE tr.child_id = ms.child_id
             AND tr.status = 'approved'
             AND ms.reviewed_at IS NOT NULL
             AND tr.reviewed_at = ms.reviewed_at) AS linked_time_count
       FROM money_settlements ms
       JOIN children c ON c.id = ms.child_id
       WHERE ms.status = 'approved'
       ORDER BY ms.reviewed_at DESC, ms.id DESC
       LIMIT 6`
    )
    .all();

  const recentSettleKeys = new Set(
    recentSettledSettlements
      .filter((s) => s.reviewed_at && Number(s.linked_regular_amount || 0) > 0)
      .map((s) => `${s.child_id}:${s.reviewed_at}`)
  );
  const recentTimeSettleKeys = new Set(
    recentSettledSettlements
      .filter((s) => s.reviewed_at && Number(s.linked_time_count || 0) > 0)
      .map((s) => `${s.child_id}:${s.reviewed_at}`)
  );

  const recentSettledRegularEntries = db
    .prepare(
      `SELECT ae.*, c.name AS child_name
       FROM allowance_entries ae
       JOIN children c ON c.id = ae.child_id
       WHERE ae.entry_type = 'regular' AND ae.settlement_status = 'settled'
       ORDER BY ae.settled_at DESC, ae.id DESC
       LIMIT 12`
    )
    .all()
    .filter((e) => !recentSettleKeys.has(`${e.child_id}:${e.settled_at}`))
    .slice(0, 6);

  const recentSettledTimeRequests = db
    .prepare(
      `SELECT tr.*, c.name AS child_name
       FROM time_requests tr
       JOIN children c ON c.id = tr.child_id
       WHERE tr.status = 'approved'
       ORDER BY tr.reviewed_at DESC, tr.id DESC
       LIMIT 12`
    )
    .all()
    .filter((t) => !recentTimeSettleKeys.has(`${t.child_id}:${t.reviewed_at}`))
    .slice(0, 6);

  const summary = getPraisePendingSummary();
  return {
    summary,
    item_requests: itemRequests,
    check_confirms: checkConfirms,
    money_settlements: enrichedMoneySettlements,
    pending_regular_entries: pendingRegularEntries,
    time_requests: timeRequests,
    manual_settle_candidates: manualSettleCandidates,
    recent_settled_settlements: recentSettledSettlements,
    recent_settled_regular_entries: recentSettledRegularEntries,
    recent_settled_time_requests: recentSettledTimeRequests,
    bank_accounts: getChildBankAccounts(),
    auto_settle_settings: getAutoSettleSettings(),
  };
}

export function buildChildPraiseState(childId, dateStr = null, nowMs = Date.now()) {
  const kst = getKstParts(nowMs);
  const selectedDate = dateStr && isValidDateStr(dateStr) ? dateStr : kst.dateStr;
  const praiseWeekStartDay = getPraiseWeekStartDay();
  const praiseCycleEndDay = getPraiseCycleEndDay();
  const selPraiseWeekStart = getWeekStartForDay(selectedDate, praiseWeekStartDay);
  const selPraiseWeekEnd = addDaysToDateStr(selPraiseWeekStart, 6);
  const monthKey = selectedDate.slice(0, 7);

  const items = db
    .prepare(
      `SELECT pi.*, c.name AS child_name
       FROM praise_items pi
       LEFT JOIN children c ON c.id = pi.child_id
       WHERE pi.is_active = 1
         AND (pi.child_id IS NULL OR pi.child_id = ?)
         AND pi.start_date <= ?
         AND (pi.end_date IS NULL OR pi.end_date >= ?)
       ORDER BY pi.sort_order ASC, pi.id ASC`
    )
    .all(childId, selectedDate, selectedDate);

  const dayChecks = db
    .prepare('SELECT * FROM praise_checks WHERE child_id = ? AND check_date = ?')
    .all(childId, selectedDate);
  const dayCheckByItem = new Map();
  for (const ck of dayChecks) dayCheckByItem.set(ck.item_id, ck);

  const weekAchRows = db
    .prepare(
      `SELECT id, item_id, check_date, result, confirm_status
       FROM praise_checks
       WHERE child_id = ? AND check_date >= ? AND check_date <= ? AND result = 'achieved' AND confirm_status != 'rejected'
       ORDER BY check_date ASC, id ASC`
    )
    .all(childId, selPraiseWeekStart, selPraiseWeekEnd);
  const weekCountMap = new Map();
  const weekOtherListMap = new Map();
  for (const r of weekAchRows) {
    weekCountMap.set(r.item_id, (weekCountMap.get(r.item_id) || 0) + 1);
    if (r.check_date !== selectedDate) {
      const list = weekOtherListMap.get(r.item_id) || [];
      list.push({
        id: r.id,
        check_date: r.check_date,
        result: r.result,
        confirm_status: r.confirm_status,
      });
      weekOtherListMap.set(r.item_id, list);
    }
  }

  const monthAchRows = db
    .prepare(
      `SELECT id, item_id, check_date, result, confirm_status
       FROM praise_checks
       WHERE child_id = ? AND substr(check_date, 1, 7) = ? AND result = 'achieved' AND confirm_status != 'rejected'
       ORDER BY check_date ASC, id ASC`
    )
    .all(childId, monthKey);
  const monthCountMap = new Map();
  const monthOtherListMap = new Map();
  for (const r of monthAchRows) {
    monthCountMap.set(r.item_id, (monthCountMap.get(r.item_id) || 0) + 1);
    if (r.check_date !== selectedDate) {
      const list = monthOtherListMap.get(r.item_id) || [];
      list.push({
        id: r.id,
        check_date: r.check_date,
        result: r.result,
        confirm_status: r.confirm_status,
      });
      monthOtherListMap.set(r.item_id, list);
    }
  }

  const childOverrideRows = db
    .prepare('SELECT * FROM praise_item_child_reminders WHERE child_id = ?')
    .all(childId);
  const childOverrideByItem = new Map(childOverrideRows.map((r) => [r.item_id, r]));

  const enrichedItems = items.map((it) => {
    const targetCount = it.cycle === 'weekly' || it.cycle === 'monthly' ? Math.max(1, Number(it.target_count || 1)) : 1;
    const otherList =
      it.cycle === 'weekly'
        ? weekOtherListMap.get(it.id) || []
        : it.cycle === 'monthly'
          ? monthOtherListMap.get(it.id) || []
          : [];
    const periodCompleted = otherList.length >= targetCount ? otherList[otherList.length - 1] : null;
    const effReminder = resolveEffectiveItemReminder(it, childOverrideByItem.get(it.id) || null);
    return {
      ...it,
      ...effReminder,
      target_count: targetCount,
      requires_parent_confirm: Boolean(it.requires_parent_confirm),
      is_active: Boolean(it.is_active),
      today_check: dayCheckByItem.get(it.id) || null,
      week_achieved_count: weekCountMap.get(it.id) || 0,
      month_achieved_count: monthCountMap.get(it.id) || 0,
      period_completed_check: periodCompleted,
    };
  });

  const eligibleMoney = getEligibleMoneyChecks(childId);
  const moneySummary = summarizeMoneyChecks(eligibleMoney);
  const eligibleTime = getEligibleTimeChecks(childId);
  const timeSummary = summarizeTimeChecks(eligibleTime);
  const pendingConfirmCount = Number(
    db
      .prepare("SELECT COUNT(*) AS cnt FROM praise_checks WHERE child_id = ? AND confirm_status = 'pending'")
      .get(childId)?.cnt || 0
  );

  const itemRequests = db
    .prepare('SELECT * FROM praise_item_requests WHERE child_id = ? ORDER BY created_at DESC LIMIT 20')
    .all(childId);
  const moneySettlements = db
    .prepare('SELECT * FROM money_settlements WHERE child_id = ? ORDER BY requested_at DESC LIMIT 15')
    .all(childId);
  const timeRequests = db
    .prepare('SELECT * FROM time_requests WHERE child_id = ? ORDER BY requested_at DESC LIMIT 15')
    .all(childId);

  // Game/media timer week remains Mon-Sun; praise cycle week follows praiseWeekStartDay
  const currentWeekStart = getWeekStart(nowMs);
  const nextWeekStart = getNextWeekStart(currentWeekStart);
  const currentPraiseWeekStart = getWeekStartForDay(nowMs, praiseWeekStartDay);
  const currentPraiseWeekEnd = addDaysToDateStr(currentPraiseWeekStart, 6);

  // Compute 6-week grid around selectedDate's month aligned to praiseWeekStartDay
  const firstOfMonth = `${selectedDate.slice(0, 7)}-01`;
  const gridStart = getWeekStartForDay(firstOfMonth, praiseWeekStartDay);
  const gridEnd = addDaysToDateStr(gridStart, 41);
  const calendarDays = getPraiseCalendarSummary({
    childId,
    fromDate: gridStart,
    toDate: gridEnd,
  }).days;

  return {
    server_now_ms: nowMs,
    today_date: kst.dateStr,
    selected_date: selectedDate,
    current_week_start: currentWeekStart,
    current_week_label: formatWeekRangeKo(currentWeekStart),
    next_week_start: nextWeekStart,
    next_week_label: formatWeekRangeKo(nextWeekStart),
    praise_week_start_day: praiseWeekStartDay,
    praise_cycle_end_day: praiseCycleEndDay,
    praise_week_start: currentPraiseWeekStart,
    praise_week_end: currentPraiseWeekEnd,
    praise_week_label: formatWeekRangeForDayKo(currentPraiseWeekStart, praiseWeekStartDay),
    items: enrichedItems,
    calendar_days: calendarDays,
    summary: {
      total_items: enrichedItems.length,
      checked_achieved_today: enrichedItems.filter((it) => it.today_check?.result === 'achieved').length,
      checked_missed_today: enrichedItems.filter((it) => it.today_check?.result === 'missed').length,
      pending_confirm_count: pendingConfirmCount,
      unsettled_bonus_amount: moneySummary.bonusSum,
      unsettled_penalty_amount: moneySummary.penaltySum,
      unsettled_net_amount: moneySummary.netAmount,
      unsettled_money_count: eligibleMoney.length,
      unapplied_bonus_minutes: timeSummary.bonusMinutes,
      unapplied_penalty_minutes: timeSummary.penaltyMinutes,
      unapplied_net_minutes: timeSummary.netMinutes,
      unapplied_time_count: eligibleTime.length,
      allowance_balance: getChildAllowanceBalance(childId),
    },
    settlement_window: getSettlementWindowStatus(childId, nowMs),
    item_requests: itemRequests,
    money_settlements: moneySettlements,
    time_requests: timeRequests,
  };
}

export function searchPraiseHistory({
  childId = null,
  fromDate = null,
  toDate = null,
  cycle = null,
  settlementStatus = null,
  query = '',
  limit = 150,
} = {}) {
  const clauses = [];
  const params = [];
  if (childId != null) {
    clauses.push('pc.child_id = ?');
    params.push(childId);
  }
  if (fromDate && isValidDateStr(fromDate)) {
    clauses.push('pc.check_date >= ?');
    params.push(fromDate);
  }
  if (toDate && isValidDateStr(toDate)) {
    clauses.push('pc.check_date <= ?');
    params.push(toDate);
  }
  if (cycle && VALID_CYCLES.includes(cycle)) {
    clauses.push('pc.period_type = ?');
    params.push(cycle);
  }
  if (settlementStatus && settlementStatus !== 'all') {
    if (['unsettled', 'requested', 'settled', 'rejected'].includes(settlementStatus)) {
      clauses.push('(pc.money_status = ? OR pc.time_status = ?)');
      params.push(settlementStatus, settlementStatus === 'unsettled' ? 'unapplied' : settlementStatus === 'settled' ? 'applied' : settlementStatus);
    }
  }
  const q = String(query || '').trim();
  if (q) {
    clauses.push('(pc.snapshot_title LIKE ? OR pc.note LIKE ? OR COALESCE(pi.description, \'\') LIKE ?)');
    params.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(
      `SELECT pc.*, c.name AS child_name, COALESCE(pi.description, '') AS item_description
       FROM praise_checks pc
       JOIN children c ON c.id = pc.child_id
       LEFT JOIN praise_items pi ON pi.id = pc.item_id
       ${where}
       ORDER BY pc.check_date DESC, pc.id DESC
       LIMIT ?`
    )
    .all(...params, Math.max(1, Math.min(500, Number(limit) || 150)));
}

export function getPraiseCalendarSummary({ childId = null, month = null, fromDate = null, toDate = null } = {}) {
  const targetMonth = month && isValidMonthStr(month) ? month : getKstParts().dateStr.slice(0, 7);
  const clauses = [];
  const params = [];
  if (fromDate && toDate && isValidDateStr(fromDate) && isValidDateStr(toDate)) {
    clauses.push('pc.check_date >= ?', 'pc.check_date <= ?');
    params.push(fromDate, toDate);
  } else {
    clauses.push('pc.check_date LIKE ?');
    params.push(`${targetMonth}%`);
  }
  if (childId != null) {
    clauses.push('pc.child_id = ?');
    params.push(childId);
  }
  const rows = db
    .prepare(
      `SELECT pc.check_date,
              COUNT(*) AS total_count,
              SUM(CASE WHEN pc.result = 'achieved' THEN 1 ELSE 0 END) AS achieved_count,
              SUM(CASE WHEN pc.result = 'missed' THEN 1 ELSE 0 END) AS missed_count,
              SUM(CASE WHEN pc.money_status = 'settled' THEN 1 ELSE 0 END) AS settled_count
       FROM praise_checks pc
       WHERE ${clauses.join(' AND ')}
       GROUP BY pc.check_date
       ORDER BY pc.check_date ASC`
    )
    .all(...params);
  return { month: targetMonth, from: fromDate || null, to: toDate || null, days: rows };
}

export function getPraiseAuditLogs({ childId = null, entityType = null, source = null, query = '', limit = 150 } = {}) {
  const clauses = [];
  const params = [];
  if (childId != null) {
    clauses.push('l.child_id = ?');
    params.push(childId);
  }
  if (entityType && entityType !== 'all') {
    clauses.push('l.entity_type = ?');
    params.push(entityType);
  }
  if (source && source !== 'all') {
    clauses.push('l.source = ?');
    params.push(source);
  }
  const q = String(query || '').trim();
  if (q) {
    clauses.push('(l.actor_name LIKE ? OR l.requested_by_name LIKE ? OR l.reason LIKE ? OR l.after_json LIKE ? OR l.before_json LIKE ?)');
    params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(
      `SELECT l.*, c.name AS child_name
       FROM praise_audit_logs l
       LEFT JOIN children c ON c.id = l.child_id
       ${where}
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT ?`
    )
    .all(...params, Math.max(1, Math.min(500, Number(limit) || 150)));
}

// ---------- Scheduler: Regular Allowance Auto-Generation ----------
function daysInMonth(year, month1To12) {
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
}

export async function runRegularAllowanceScheduler(
  nowMs = Date.now(),
  broadcast = null,
  { promoteExistingPending = false } = {}
) {
  const kst = getKstParts(nowMs);
  const rules = db
    .prepare('SELECT r.*, c.name AS child_name FROM allowance_rules r JOIN children c ON c.id = r.child_id WHERE r.is_active = 1')
    .all();

  const generated = [];
  for (const rule of rules) {
    if (kst.dateStr < rule.start_date) continue;
    if (rule.end_date && kst.dateStr > rule.end_date) continue;
    if (kst.hhmm < (rule.pay_time_hhmm || '09:00')) continue;

    let due = false;
    let linkedKey = '';
    let entryTitle = '';

    if (rule.cycle === 'weekly') {
      const weekStart = getWeekStart(nowMs);
      const offsetFromMon = (Number(rule.pay_day) + 6) % 7;
      const scheduledDateStr = addDaysToDateStr(weekStart, offsetFromMon);
      if (kst.dateStr > scheduledDateStr || (kst.dateStr === scheduledDateStr && kst.hhmm >= (rule.pay_time_hhmm || '09:00'))) {
        due = true;
        linkedKey = `w:${weekStart}`;
        entryTitle = `${rule.title} (${formatWeekRangeKo(weekStart)})`;
      }
    } else if (rule.cycle === 'monthly') {
      const targetDay = Math.min(Number(rule.pay_day || 1), daysInMonth(kst.year, kst.month));
      if (kst.day > targetDay || (kst.day === targetDay && kst.hhmm >= (rule.pay_time_hhmm || '09:00'))) {
        due = true;
        linkedKey = `m:${kst.dateStr.slice(0, 7)}`;
        entryTitle = `${rule.title} (${kst.year}년 ${kst.month}월)`;
      }
    }

    if (!due || !linkedKey) continue;

    const existing = db
      .prepare('SELECT id FROM allowance_entries WHERE linked_rule_id = ? AND linked_key = ?')
      .get(rule.id, linkedKey);
    if (existing) continue;

    let entry = null;
    try {
      const info = db
        .prepare(
          `INSERT INTO allowance_entries
           (child_id, entry_type, category, title, source_person, amount, entry_date,
            settlement_status, linked_rule_id, linked_key, memo,
            created_by_role, created_by_name, created_at, updated_at)
           VALUES (?, 'regular', '정기용돈', ?, '스케줄러 자동', ?, ?, 'pending', ?, ?, ?, 'system', '스케줄러', ?, ?)`
        )
        .run(rule.child_id, entryTitle, rule.amount, kst.dateStr, rule.id, linkedKey, `${rule.cycle === 'weekly' ? '주간' : '월간'} 정기 자동 생성`, nowMs, nowMs);

      db.prepare('UPDATE allowance_rules SET last_generated_key = ?, updated_at = ? WHERE id = ?').run(linkedKey, nowMs, rule.id);
      const entryId = Number(info.lastInsertRowid);
      entry = db.prepare('SELECT * FROM allowance_entries WHERE id = ?').get(entryId);
      writePraiseAuditLog({
        entityType: 'allowance_entry',
        entityId: entryId,
        childId: rule.child_id,
        action: 'create',
        requestedByRole: 'system',
        requestedByName: '스케줄러',
        actorRole: 'system',
        actorName: '스케줄러',
        source: 'scheduler',
        afterObj: entry,
        reason: `정기 용돈 자동 생성 (${linkedKey})`,
        nowMs,
      });
      generated.push(entry);
    } catch {
      // ignore unique constraint race
      continue;
    }

    await dispatchEventAlerts({
      childId: rule.child_id,
      childName: rule.child_name,
      eventType: 'praise_regular_allowance_generated',
      title: `💰 ${rule.child_name} 정기 용돈 생성`,
      body: `정기 용돈 ${Number(rule.amount).toLocaleString('ko-KR')}원이 미지급 상태로 등록되었습니다. [칭찬·용돈] 정산 시 함께 송금할 수 있어요.`,
      targetParents: true,
      targetChild: false,
      tag: `praise-reg-gen-${entry.id}`,
      parentUrl: '/parent?mode=praise&tab=inbox',
      webhookPayload: {
        allowance_entry_id: entry.id,
        amount: Number(rule.amount || 0),
      },
    });
  }

  if (generated.length > 0 && broadcast) broadcast(null);
  return generated;
}

// ---------- Scheduler: Periodic Parent Approval Reminder ----------
export function isWithinQuietHours(hhmm, startHhmm = '22:00', endHhmm = '08:00') {
  if (!isValidHhmm(hhmm) || !isValidHhmm(startHhmm) || !isValidHhmm(endHhmm)) return false;
  if (startHhmm === endHhmm) return false;
  if (startHhmm < endHhmm) {
    return hhmm >= startHhmm && hhmm < endHhmm;
  }
  // Wrap-around midnight (e.g. 22:00 ~ 08:00)
  return hhmm >= startHhmm || hhmm < endHhmm;
}

export async function runPraisePendingReminderIfNeeded(nowMs = Date.now()) {
  const settings = getSettings();
  if (!settings || !settings.praise_remind_enabled) return { sent: false, reason: 'disabled' };

  const intervalMin = Math.max(15, Number(settings.praise_remind_interval_minutes || 120));
  const lastSent = Number(settings.praise_remind_last_sent_at || 0);
  if (nowMs - lastSent < intervalMin * 60_000) {
    return { sent: false, reason: 'interval' };
  }

  const kst = getKstParts(nowMs);
  if (isWithinQuietHours(kst.hhmm, settings.praise_remind_quiet_start || '22:00', settings.praise_remind_quiet_end || '08:00')) {
    return { sent: false, reason: 'quiet_hours' };
  }

  const pending = getPraisePendingSummary();
  if (pending.total <= 0) {
    return { sent: false, reason: 'no_pending' };
  }

  db.prepare('UPDATE settings SET praise_remind_last_sent_at = ? WHERE id = 1').run(nowMs);

  const parts = [];
  if (pending.item_requests > 0) parts.push(`항목요청 ${pending.item_requests}`);
  if (pending.money_settlements > 0) parts.push(`정산 ${pending.money_settlements}`);
  if (pending.time_requests > 0) parts.push(`시간적용 ${pending.time_requests}`);
  if (pending.check_confirms > 0) parts.push(`달성확인 ${pending.check_confirms}`);

  const activeFilters = [
    pending.item_requests > 0 ? 'item_request' : null,
    pending.money_settlements > 0 ? 'money_settlement' : null,
    pending.time_requests > 0 ? 'time_request' : null,
    pending.check_confirms > 0 ? 'check_confirm' : null,
  ].filter(Boolean);
  const targetFilter = activeFilters.length === 1 ? activeFilters[0] : 'all';

  await dispatchEventAlerts({
    childId: null,
    eventType: 'praise_pending_reminder',
    title: `🔔 미처리 칭찬 승인 요청 ${pending.total}건`,
    body: `${parts.join(' · ')} — 부모 화면 [칭찬·용돈] 승인 대기함에서 확인해 주세요.`,
    targetParents: true,
    targetChild: false,
    tag: 'praise-pending-reminder',
    parentUrl: `/parent?mode=praise&tab=inbox&filter=${targetFilter}`,
    webhookPayload: { pending },
  });

  return { sent: true, pending };
}

// ---------- Child Bank Accounts (Toss Youth Card / Kids Account / Banks) ----------
function sanitizeAccountNumber(raw) {
  const cleaned = String(raw || '').trim().replace(/\s+/g, '');
  const digits = cleaned.replace(/[^0-9]/g, '');
  if (digits.length < 6 || digits.length > 20) {
    throw createPraiseError(400, '계좌번호는 숫자 6~20자리로 입력해 주세요.');
  }
  if (/[^0-9-]/.test(cleaned)) {
    throw createPraiseError(400, '계좌번호에는 숫자와 하이픈(-)만 입력할 수 있습니다.');
  }
  return cleaned.slice(0, 30);
}

export function listChildBankAccounts(childId = null) {
  return getChildBankAccounts(childId);
}

export function createChildBankAccount(body, actorName, nowMs = Date.now()) {
  const childId = Number(body.child_id);
  const child = getChildById(childId);
  if (!child) throw createPraiseError(404, '자녀 정보를 찾을 수 없습니다.');

  const accountType = VALID_ACCOUNT_TYPES.includes(body.account_type) ? body.account_type : 'youth_card';
  const bankName = String(body.bank_name || (accountType === 'kids_account' ? '토스뱅크' : '')).trim();
  if (!bankName || bankName.length > 30) {
    throw createPraiseError(400, '은행명을 입력해 주세요 (최대 30자).');
  }
  const accountNumber = sanitizeAccountNumber(body.account_number);
  const rawLabel = String(body.label || '').trim();
  const label = (rawLabel || ACCOUNT_TYPE_DEFAULT_LABELS[accountType] || bankName).slice(0, 24);

  const existingCount = db
    .prepare('SELECT COUNT(*) AS cnt FROM child_bank_accounts WHERE child_id = ?')
    .get(childId).cnt;
  const isDefault = existingCount === 0 || Boolean(body.is_default) ? 1 : 0;

  let created;
  db.exec('BEGIN;');
  try {
    if (isDefault) {
      db.prepare('UPDATE child_bank_accounts SET is_default = 0, updated_at = ? WHERE child_id = ?').run(nowMs, childId);
    }
    const maxSort = db
      .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM child_bank_accounts WHERE child_id = ?')
      .get(childId).m;
    const info = db
      .prepare(
        `INSERT INTO child_bank_accounts
         (child_id, label, bank_name, account_number, account_type, is_default, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(childId, label, bankName, accountNumber, accountType, isDefault, Number(maxSort || 0) + 1, nowMs, nowMs);
    created = db
      .prepare(
        `SELECT a.*, c.name AS child_name
         FROM child_bank_accounts a
         JOIN children c ON c.id = a.child_id
         WHERE a.id = ?`
      )
      .get(Number(info.lastInsertRowid));
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  writePraiseAuditLog({
    entityType: 'child_bank_account',
    entityId: created.id,
    childId,
    action: 'create',
    requestedByRole: 'parent',
    requestedByName: actorName,
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    afterObj: created,
    reason: `송금 계좌 등록 (${label} · ${bankName})`,
    nowMs,
  });

  return { ...created, is_default: Boolean(created.is_default) };
}

export function updateChildBankAccount(id, body, actorName, nowMs = Date.now()) {
  const existing = db.prepare('SELECT * FROM child_bank_accounts WHERE id = ?').get(Number(id));
  if (!existing) throw createPraiseError(404, '등록된 계좌를 찾을 수 없습니다.');

  const accountType =
    body.account_type !== undefined
      ? VALID_ACCOUNT_TYPES.includes(body.account_type)
        ? body.account_type
        : existing.account_type
      : existing.account_type;
  const bankName =
    body.bank_name !== undefined ? String(body.bank_name || '').trim() : existing.bank_name;
  if (!bankName || bankName.length > 30) {
    throw createPraiseError(400, '은행명을 입력해 주세요 (최대 30자).');
  }
  const accountNumber =
    body.account_number !== undefined ? sanitizeAccountNumber(body.account_number) : existing.account_number;
  const label =
    body.label !== undefined
      ? (String(body.label || '').trim() || ACCOUNT_TYPE_DEFAULT_LABELS[accountType] || bankName).slice(0, 24)
      : existing.label;
  const wantDefault = body.is_default !== undefined ? Boolean(body.is_default) : Boolean(existing.is_default);

  let updated;
  db.exec('BEGIN;');
  try {
    if (wantDefault) {
      db.prepare('UPDATE child_bank_accounts SET is_default = 0, updated_at = ? WHERE child_id = ?').run(nowMs, existing.child_id);
    }
    db.prepare(
      `UPDATE child_bank_accounts
       SET label = ?, bank_name = ?, account_number = ?, account_type = ?, is_default = ?, updated_at = ?
       WHERE id = ?`
    ).run(label, bankName, accountNumber, accountType, wantDefault ? 1 : 0, nowMs, existing.id);

    // Ensure at least one default remains if this child has any accounts
    const hasDefault = db
      .prepare('SELECT id FROM child_bank_accounts WHERE child_id = ? AND is_default = 1 LIMIT 1')
      .get(existing.child_id);
    if (!hasDefault) {
      const first = db
        .prepare('SELECT id FROM child_bank_accounts WHERE child_id = ? ORDER BY sort_order ASC, id ASC LIMIT 1')
        .get(existing.child_id);
      if (first) {
        db.prepare('UPDATE child_bank_accounts SET is_default = 1, updated_at = ? WHERE id = ?').run(nowMs, first.id);
      }
    }

    updated = db
      .prepare(
        `SELECT a.*, c.name AS child_name
         FROM child_bank_accounts a
         JOIN children c ON c.id = a.child_id
         WHERE a.id = ?`
      )
      .get(existing.id);
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  writePraiseAuditLog({
    entityType: 'child_bank_account',
    entityId: existing.id,
    childId: existing.child_id,
    action: 'update',
    requestedByRole: 'parent',
    requestedByName: actorName,
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    beforeObj: existing,
    afterObj: updated,
    reason: `송금 계좌 수정 (${label} · ${bankName})`,
    nowMs,
  });

  return { ...updated, is_default: Boolean(updated.is_default) };
}

export function deleteChildBankAccount(id, actorName, nowMs = Date.now()) {
  const existing = db.prepare('SELECT * FROM child_bank_accounts WHERE id = ?').get(Number(id));
  if (!existing) throw createPraiseError(404, '등록된 계좌를 찾을 수 없습니다.');

  db.exec('BEGIN;');
  try {
    db.prepare('DELETE FROM child_bank_accounts WHERE id = ?').run(existing.id);
    if (existing.is_default) {
      const next = db
        .prepare('SELECT id FROM child_bank_accounts WHERE child_id = ? ORDER BY sort_order ASC, id ASC LIMIT 1')
        .get(existing.child_id);
      if (next) {
        db.prepare('UPDATE child_bank_accounts SET is_default = 1, updated_at = ? WHERE id = ?').run(nowMs, next.id);
      }
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  writePraiseAuditLog({
    entityType: 'child_bank_account',
    entityId: existing.id,
    childId: existing.child_id,
    action: 'delete',
    requestedByRole: 'parent',
    requestedByName: actorName,
    actorRole: 'parent',
    actorName,
    source: 'web_ui',
    beforeObj: existing,
    reason: `송금 계좌 삭제 (${existing.label} · ${existing.bank_name})`,
    nowMs,
  });

  return { ok: true, child_id: existing.child_id };
}

// ---------- Weekly Settlement Cycle, Open Window & Auto-Request Scheduler ----------
export function getAutoSettleSettings() {
  const s = getSettings() || {};
  const rawEndDay = Number.isInteger(Number(s.praise_cycle_end_day))
    ? Number(s.praise_cycle_end_day)
    : Number.isInteger(Number(s.praise_auto_settle_day))
      ? Number(s.praise_auto_settle_day)
      : 0;
  const endDay = ((rawEndDay % 7) + 7) % 7;
  const weekStartDay = (endDay + 1) % 7;
  const rawOpenDay = Number.isInteger(Number(s.praise_settle_open_day))
    ? Number(s.praise_settle_open_day)
    : (endDay + 5) % 7;
  const openDay = ((rawOpenDay % 7) + 7) % 7;
  const openTime = isValidHhmm(s.praise_settle_open_time_hhmm) ? s.praise_settle_open_time_hhmm : '17:00';
  const holidayEarlyOpen =
    s.praise_settle_holiday_early_open !== 0 && s.praise_settle_holiday_early_open !== false;
  const autoEnabled = s.praise_auto_settle_enabled !== 0 && s.praise_auto_settle_enabled !== false;
  const autoTime = isValidHhmm(s.praise_auto_settle_time_hhmm) ? s.praise_auto_settle_time_hhmm : '17:00';

  return {
    praise_cycle_end_day: endDay,
    praise_week_start_day: weekStartDay,
    praise_settle_open_day: openDay,
    praise_settle_open_time_hhmm: openTime,
    praise_settle_holiday_early_open: holidayEarlyOpen,
    praise_auto_settle_enabled: autoEnabled,
    praise_auto_settle_day: endDay,
    praise_auto_settle_time_hhmm: autoTime,
    praise_auto_settle_last_week: String(s.praise_auto_settle_last_week || ''),
  };
}

export function updateAutoSettleSettings(body, nowMs = Date.now()) {
  const cur = getAutoSettleSettings();
  const enabled =
    body.praise_auto_settle_enabled !== undefined
      ? body.praise_auto_settle_enabled
        ? 1
        : 0
      : cur.praise_auto_settle_enabled
        ? 1
        : 0;

  const endDay =
    body.praise_cycle_end_day !== undefined
      ? Number(body.praise_cycle_end_day)
      : body.praise_auto_settle_day !== undefined
        ? Number(body.praise_auto_settle_day)
        : cur.praise_cycle_end_day;

  if (!Number.isInteger(endDay) || endDay < 0 || endDay > 6) {
    throw createPraiseError(400, '정산 마감 요일은 0(일)~6(토) 사이여야 합니다.');
  }

  let openDay;
  if (body.praise_settle_open_day !== undefined) {
    openDay = Number(body.praise_settle_open_day);
  } else if (endDay !== cur.praise_cycle_end_day) {
    openDay = (cur.praise_settle_open_day + (endDay - cur.praise_cycle_end_day) + 7) % 7;
  } else {
    openDay = cur.praise_settle_open_day;
  }

  if (!Number.isInteger(openDay) || openDay < 0 || openDay > 6) {
    throw createPraiseError(400, '정산 요청 오픈 요일은 0(일)~6(토) 사이여야 합니다.');
  }

  const openTime =
    body.praise_settle_open_time_hhmm !== undefined
      ? String(body.praise_settle_open_time_hhmm || '').trim()
      : cur.praise_settle_open_time_hhmm;
  const hhmm =
    body.praise_auto_settle_time_hhmm !== undefined
      ? String(body.praise_auto_settle_time_hhmm || '').trim()
      : cur.praise_auto_settle_time_hhmm;
  const holidayEarlyOpen =
    body.praise_settle_holiday_early_open !== undefined
      ? body.praise_settle_holiday_early_open
        ? 1
        : 0
      : cur.praise_settle_holiday_early_open
        ? 1
        : 0;

  if (!isValidHhmm(openTime)) {
    throw createPraiseError(400, '정산 요청 오픈 시각(HH:MM) 형식이 올바르지 않습니다.');
  }
  if (!isValidHhmm(hhmm)) {
    throw createPraiseError(400, '자동 정산 요청 시각(HH:MM) 형식이 올바르지 않습니다.');
  }
  if (openDay === endDay && enabled && openTime > hhmm) {
    throw createPraiseError(400, '오픈 요일과 마감 요일이 같을 때는 오픈 시각이 자동 정산 요청 시각보다 늦을 수 없습니다.');
  }

  // Compute current praise cycle week start & closing date (day 7 of the cycle)
  const kst = getKstParts(nowMs);
  const weekStartDay = (endDay + 1) % 7;
  const weekStart = getWeekStartForDay(nowMs, weekStartDay);
  const scheduledDateStr = addDaysToDateStr(weekStart, 6);
  const alreadyPassedThisWeek =
    kst.dateStr > scheduledDateStr || (kst.dateStr === scheduledDateStr && kst.hhmm >= hhmm);
  const nextLastWeek = alreadyPassedThisWeek && cur.praise_auto_settle_last_week === weekStart ? weekStart : '';

  db.prepare(
    `UPDATE settings
     SET praise_cycle_end_day = ?,
         praise_settle_open_day = ?,
         praise_settle_open_time_hhmm = ?,
         praise_settle_holiday_early_open = ?,
         praise_auto_settle_enabled = ?,
         praise_auto_settle_day = ?,
         praise_auto_settle_time_hhmm = ?,
         praise_auto_settle_last_week = ?,
         updated_at = ?
     WHERE id = 1`
  ).run(endDay, openDay, openTime, holidayEarlyOpen, enabled, endDay, hhmm, nextLastWeek, nowMs);

  return getAutoSettleSettings();
}

export async function runWeeklyAutoSettlementScheduler(nowMs = Date.now(), broadcast = null) {
  const cfg = getAutoSettleSettings();
  if (!cfg.praise_auto_settle_enabled) {
    return { triggered: false, reason: 'disabled', results: [] };
  }

  const kst = getKstParts(nowMs);
  const weekStart = getWeekStartForDay(nowMs, cfg.praise_week_start_day);
  if (cfg.praise_auto_settle_last_week === weekStart) {
    return { triggered: false, reason: 'already_ran', results: [] };
  }

  // Closing day is always the 7th (last) day of the configured praise week
  const scheduledDateStr = addDaysToDateStr(weekStart, 6);
  const isDue =
    kst.dateStr > scheduledDateStr ||
    (kst.dateStr === scheduledDateStr && kst.hhmm >= cfg.praise_auto_settle_time_hhmm);
  if (!isDue) {
    return { triggered: false, reason: 'not_due', results: [] };
  }

  // Record weekly run marker so subsequent ticks in the same praise week won't re-trigger
  db.prepare('UPDATE settings SET praise_auto_settle_last_week = ?, updated_at = ? WHERE id = 1').run(weekStart, nowMs);

  const dayKo = WEEKDAY_KO[cfg.praise_cycle_end_day] || '일';
  const children = getAllChildren();
  const results = [];

  for (const child of children) {
    const pendingCheckCount = Number(
      db
        .prepare("SELECT COUNT(*) AS cnt FROM praise_checks WHERE child_id = ? AND confirm_status = 'pending'")
        .get(child.id)?.cnt || 0
    );
    const unsettledMoneyCount = getEligibleMoneyChecks(child.id).length;
    const unappliedTimeCount = getEligibleTimeChecks(child.id).length;
    const pendingRegAmt = Number(
      db
        .prepare(
          "SELECT COALESCE(SUM(amount), 0) AS s FROM allowance_entries WHERE child_id = ? AND entry_type = 'regular' AND settlement_status = 'pending'"
        )
        .get(child.id)?.s || 0
    );
    const hasOpenSettle = Boolean(
      db.prepare("SELECT id FROM money_settlements WHERE child_id = ? AND status = 'requested' LIMIT 1").get(child.id)
    );

    const hasApprovedToRequest =
      unsettledMoneyCount > 0 ||
      unappliedTimeCount > 0 ||
      (pendingRegAmt > 0 && !hasOpenSettle);

    if (!hasApprovedToRequest) continue;

    // Never force-approve pending checks on scheduler ticks; default auto-requested time to 'next' week so closing-day requests don't expire
    const { settlement, timeRequest } = prepareAutoSettlement({
      childId: child.id,
      actorRole: 'system',
      actorName: '스케줄러(자동)',
      sourceDevice: 'scheduler',
      note: `주간 자동 정산 요청 (${dayKo}요일 ${cfg.praise_auto_settle_time_hhmm})`,
      autoApprovePending: false,
      createIfRegularPending: true,
      includeTime: true,
      timeTargetWeek: 'next',
      nowMs,
    });

    if (!settlement && !timeRequest) continue;

    results.push({
      child_id: child.id,
      child_name: child.name,
      approved_count: 0,
      pending_unconfirmed_count: pendingCheckCount,
      settlement_id: settlement?.id ?? null,
      time_request_id: timeRequest?.id ?? null,
    });

    const parts = [];
    if (pendingRegAmt > 0) parts.push(`정기 용돈 ${pendingRegAmt.toLocaleString('ko-KR')}원`);
    if (settlement && Number(settlement.item_count || 0) > 0) {
      const net = Number(settlement.net_amount || 0);
      parts.push(`칭찬 정산 ${net >= 0 ? '+' : ''}${net.toLocaleString('ko-KR')}원`);
    }
    if (timeRequest) {
      const netM = Number(timeRequest.net_minutes || 0);
      parts.push(`칭찬·벌칙 시간 ${netM >= 0 ? '+' : ''}${netM}분(다음 주)`);
    }
    if (pendingCheckCount > 0) {
      parts.push(`미확인 체크 ${pendingCheckCount}건 별도 확인 필요`);
    }

    await dispatchEventAlerts({
      childId: child.id,
      childName: child.name,
      eventType: 'praise_settlement_requested',
      title: `⏰ ${child.name} 주간 자동 정산 요청`,
      body: `${parts.join(' · ')} — [칭찬·용돈]에서 토스 송금 및 정산 완료를 진행해 주세요.`,
      targetParents: true,
      targetChild: false,
      tag: `praise-auto-weekly-${weekStart}-${child.id}`,
      parentUrl: '/parent?mode=praise&tab=inbox&filter=money_settlement',
      webhookPayload: {
        week_start: weekStart,
        settlement_id: settlement?.id ?? null,
        time_request_id: timeRequest?.id ?? null,
        pending_unconfirmed_count: pendingCheckCount,
      },
    });
  }

  if (results.length > 0 && broadcast) broadcast(null);
  return { triggered: true, week_start: weekStart, results };
}

/**
 * 정산 요청 창이 열리면 자녀 폰·태블릿으로 1회 알림.
 * - getSettlementWindowStatus().allowed 가 처음 true 가 되는 시점을 사용하므로
 *   오픈 요일/시각 변경과 공휴일 조기 오픈을 자동으로 따른다.
 * - 요청할 승인 항목이 없으면 기록하지 않고 대기 → 같은 주기 안에 항목이 생기면 그때 1회 발송.
 * - 이미 요청이 모든 항목을 덮고 있거나, 이번 주기 자동 정산이 이미 실행됐으면 발송하지 않는다.
 */
export async function runSettlementWindowOpenNotifier(nowMs = Date.now()) {
  const cfg = getAutoSettleSettings();
  const children = getAllChildren();
  const sent = [];

  for (const child of children) {
    const win = getSettlementWindowStatus(child.id, nowMs);
    if (!win.allowed) continue;
    if (cfg.praise_auto_settle_enabled && cfg.praise_auto_settle_last_week === win.week_start) continue;

    const already = db
      .prepare('SELECT id FROM praise_window_notices WHERE child_id = ? AND week_start = ? LIMIT 1')
      .get(child.id, win.week_start);
    if (already) continue;
    if (win.already_requested_this_week) continue;

    const moneyChecks = getEligibleMoneyChecks(child.id);
    const money = summarizeMoneyChecks(moneyChecks);
    const moneyCount = moneyChecks.length;
    const timeChecks = getEligibleTimeChecks(child.id);
    const time = summarizeTimeChecks(timeChecks);
    if (moneyCount === 0 && timeChecks.length === 0) continue;

    const ins = db
      .prepare('INSERT OR IGNORE INTO praise_window_notices (child_id, week_start, notified_at) VALUES (?, ?, ?)')
      .run(child.id, win.week_start, nowMs);
    if (!ins.changes) continue;

    const endDayKo = WEEKDAY_KO[win.cycle_end_day] || '일';
    const until = win.auto_settle_enabled
      ? `${endDayKo}요일 ${win.auto_settle_time_hhmm} 자동 정산 전까지`
      : `${endDayKo}요일까지`;
    const parts = [];
    if (moneyCount > 0) {
      parts.push(`${money.netAmount >= 0 ? '+' : ''}${money.netAmount.toLocaleString('ko-KR')}원`);
    }
    if (timeChecks.length > 0) {
      parts.push(`${time.netMinutes >= 0 ? '+' : ''}${time.netMinutes}분`);
    }
    const lead = win.is_holiday_early_open ? '오늘은 휴일이라 정산 요청이 일찍 열렸어요. ' : '';

    await dispatchEventAlerts({
      childId: child.id,
      childName: child.name,
      childToken: child.access_token,
      eventType: 'praise_settle_window_open',
      title: `💰 ${child.name} 정산 요청 시간이에요`,
      body: `${lead}지금부터 ${until} [칭찬·용돈]에서 정산 요청을 할 수 있어요. (미정산 ${parts.join(' · ')})`,
      targetParents: false,
      targetChild: true,
      tag: `praise-window-open-${child.id}-${win.week_start}`,
      childQuery: 'mode=praise&section=allowance',
      webhookPayload: {
        week_start: win.week_start,
        is_holiday_early_open: win.is_holiday_early_open,
        money_count: moneyCount,
        time_count: timeChecks.length,
      },
    });
    sent.push({ child_id: child.id, week_start: win.week_start });
  }

  return { sent };
}

// ---------- Per-Item Reminder Overrides & Scheduler ----------
export function getChildRemindersByItemMap() {
  const rows = db
    .prepare(
      `SELECT r.*, c.name AS child_name
       FROM praise_item_child_reminders r
       JOIN children c ON c.id = r.child_id
       ORDER BY c.sort_order ASC, c.id ASC`
    )
    .all();
  const map = new Map();
  for (const r of rows) {
    const list = map.get(r.item_id) || [];
    list.push({
      item_id: r.item_id,
      child_id: r.child_id,
      child_name: r.child_name,
      remind_enabled: r.remind_enabled == null ? null : Boolean(r.remind_enabled),
      remind_time_hhmm: r.remind_time_hhmm || null,
      updated_by_role: r.updated_by_role,
      updated_by_name: r.updated_by_name,
      updated_at: r.updated_at,
    });
    map.set(r.item_id, list);
  }
  return map;
}

export function upsertChildItemReminder({
  child,
  itemId,
  body = {},
  sourceDevice = 'child_ui',
  nowMs = Date.now(),
}) {
  const item = getPraiseItemById(Number(itemId));
  if (!item || !item.is_active) {
    throw createPraiseError(404, '활성화된 칭찬 항목을 찾을 수 없습니다.');
  }
  if (item.child_id != null && item.child_id !== child.id) {
    throw createPraiseError(403, '다른 자녀 전용 항목의 알림은 변경할 수 없습니다.');
  }
  if (item.remind_target === 'parent') {
    throw createPraiseError(403, '부모님 전용 알림 항목은 자녀가 변경할 수 없습니다.');
  }

  const existing = db
    .prepare('SELECT * FROM praise_item_child_reminders WHERE item_id = ? AND child_id = ?')
    .get(item.id, child.id);

  let nextEnabled;
  if (body.remind_enabled !== undefined) {
    nextEnabled = body.remind_enabled === null ? null : body.remind_enabled ? 1 : 0;
  } else {
    nextEnabled = existing ? existing.remind_enabled : null;
  }

  let nextTime;
  if (body.remind_time_hhmm !== undefined) {
    const rawTime = body.remind_time_hhmm === null ? '' : String(body.remind_time_hhmm).trim();
    if (!rawTime) {
      nextTime = null;
    } else {
      if (!isValidHhmm(rawTime)) {
        throw createPraiseError(400, '알림 시각 형식(HH:MM)이 올바르지 않습니다.');
      }
      nextTime = rawTime;
    }
  } else {
    nextTime = existing ? existing.remind_time_hhmm : null;
  }

  const effPreview = resolveEffectiveItemReminder(item, {
    remind_enabled: nextEnabled,
    remind_time_hhmm: nextTime,
  });
  if (effPreview.remind_enabled && !effPreview.remind_time_hhmm) {
    throw createPraiseError(400, '알림을 켤 때는 알림 시각(HH:MM)을 입력해 주세요.');
  }

  if (existing) {
    db.prepare(
      `UPDATE praise_item_child_reminders
       SET remind_enabled = ?, remind_time_hhmm = ?, updated_by_role = 'child', updated_by_name = ?, updated_at = ?
       WHERE item_id = ? AND child_id = ?`
    ).run(nextEnabled, nextTime, child.name, nowMs, item.id, child.id);
  } else {
    db.prepare(
      `INSERT INTO praise_item_child_reminders
       (item_id, child_id, remind_enabled, remind_time_hhmm, updated_by_role, updated_by_name, updated_at)
       VALUES (?, ?, ?, ?, 'child', ?, ?)`
    ).run(item.id, child.id, nextEnabled, nextTime, child.name, nowMs);
  }

  const updated = db
    .prepare('SELECT * FROM praise_item_child_reminders WHERE item_id = ? AND child_id = ?')
    .get(item.id, child.id);

  writePraiseAuditLog({
    entityType: 'praise_item_reminder',
    entityId: item.id,
    childId: child.id,
    action: 'update',
    requestedByRole: 'child',
    requestedByName: child.name,
    actorRole: 'child',
    actorName: child.name,
    source: sourceDevice,
    beforeObj: existing || { remind_enabled: item.remind_enabled, remind_time_hhmm: item.remind_time_hhmm },
    afterObj: updated,
    reason: `자녀 개별 알림 설정 (${item.title})`,
    nowMs,
  });

  return resolveEffectiveItemReminder(item, updated);
}

export function deleteChildItemReminder({
  child,
  itemId,
  sourceDevice = 'child_ui',
  nowMs = Date.now(),
}) {
  const item = getPraiseItemById(Number(itemId));
  if (!item || !item.is_active) {
    throw createPraiseError(404, '활성화된 칭찬 항목을 찾을 수 없습니다.');
  }
  if (item.child_id != null && item.child_id !== child.id) {
    throw createPraiseError(403, '다른 자녀 전용 항목의 알림은 변경할 수 없습니다.');
  }
  if (item.remind_target === 'parent') {
    throw createPraiseError(403, '부모님 전용 알림 항목은 자녀가 변경할 수 없습니다.');
  }

  const existing = db
    .prepare('SELECT * FROM praise_item_child_reminders WHERE item_id = ? AND child_id = ?')
    .get(item.id, child.id);

  if (existing) {
    db.prepare('DELETE FROM praise_item_child_reminders WHERE item_id = ? AND child_id = ?').run(item.id, child.id);
    writePraiseAuditLog({
      entityType: 'praise_item_reminder',
      entityId: item.id,
      childId: child.id,
      action: 'delete',
      requestedByRole: 'child',
      requestedByName: child.name,
      actorRole: 'child',
      actorName: child.name,
      source: sourceDevice,
      beforeObj: existing,
      afterObj: { remind_enabled: item.remind_enabled, remind_time_hhmm: item.remind_time_hhmm },
      reason: `부모 기본 알림값으로 복원 (${item.title})`,
      nowMs,
    });
  }

  return resolveEffectiveItemReminder(item, null);
}

function formatPraiseItemRewardText(item) {
  const parts = [];
  if (Number(item.bonus_amount || 0) > 0) parts.push(`+${Number(item.bonus_amount).toLocaleString('ko-KR')}원`);
  if (Number(item.bonus_minutes || 0) > 0) parts.push(`+${Number(item.bonus_minutes)}분`);
  if (Number(item.penalty_amount || 0) > 0) parts.push(`-${Number(item.penalty_amount).toLocaleString('ko-KR')}원`);
  if (Number(item.penalty_minutes || 0) > 0) parts.push(`-${Number(item.penalty_minutes)}분`);
  return parts.join(' · ');
}

function shouldSkipPraiseItemReminder(item, childId, todayKst, praiseWeekStart, praiseWeekEnd) {
  // Skip if already checked today (and not rejected so rejected checks can be retried)
  const todayCk = db
    .prepare(
      `SELECT id FROM praise_checks
       WHERE item_id = ? AND child_id = ? AND check_date = ? AND confirm_status != 'rejected'
       LIMIT 1`
    )
    .get(item.id, childId, todayKst);
  if (todayCk) return 'checked_today';

  const targetCount =
    item.cycle === 'weekly' || item.cycle === 'monthly' ? Math.max(1, Number(item.target_count || 1)) : 1;

  if (item.cycle === 'weekly') {
    const cnt = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM praise_checks
           WHERE item_id = ? AND child_id = ? AND check_date >= ? AND check_date <= ?
             AND result = 'achieved' AND confirm_status != 'rejected'`
        )
        .get(item.id, childId, praiseWeekStart, praiseWeekEnd)?.cnt || 0
    );
    if (cnt >= targetCount) return 'weekly_goal_met';
  } else if (item.cycle === 'monthly') {
    const cnt = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM praise_checks
           WHERE item_id = ? AND child_id = ? AND substr(check_date, 1, 7) = ?
             AND result = 'achieved' AND confirm_status != 'rejected'`
        )
        .get(item.id, childId, todayKst.slice(0, 7))?.cnt || 0
    );
    if (cnt >= targetCount) return 'monthly_goal_met';
  } else if (item.cycle === 'once') {
    const done = db
      .prepare(
        `SELECT id FROM praise_checks
         WHERE item_id = ? AND child_id = ? AND result = 'achieved' AND confirm_status != 'rejected'
         LIMIT 1`
      )
      .get(item.id, childId);
    if (done) return 'once_completed';
  }

  return null;
}

/**
 * 칭찬 항목별 설정 시각 알림 발송.
 * - 부모 기본값(praise_items) + 자녀 개별 오버라이드(praise_item_child_reminders) 병합 후 실효값 계산
 * - 요일 필터 및 15분 catch-up 창(0 <= 현재 분 - 설정 분 < 15) 적용
 * - 오늘 이미 체크(반려 제외)했거나 주간·월간·수시 목표가 완료된 항목은 건너뜀
 * - 방해금지 시간의 영향을 받지 않고, praise_item_reminder_logs로 (항목 × 자녀 × 날짜 × 시각)당 1회만 발송
 */
export async function runPraiseItemReminders(nowMs = Date.now()) {
  const kst = getKstParts(nowMs);
  const todayKst = kst.dateStr;
  const nowMin = kst.hour * 60 + kst.minute;
  const todayDowStr = String(kst.dayOfWeek);
  const praiseWeekStartDay = getPraiseWeekStartDay();
  const praiseWeekStart = getWeekStartForDay(todayKst, praiseWeekStartDay);
  const praiseWeekEnd = addDaysToDateStr(praiseWeekStart, 6);

  const items = db
    .prepare(
      `SELECT * FROM praise_items
       WHERE is_active = 1
         AND start_date <= ?
         AND (end_date IS NULL OR end_date >= ?)
       ORDER BY sort_order ASC, id ASC`
    )
    .all(todayKst, todayKst);
  if (items.length === 0) return { sent: [] };

  const children = getAllChildren();
  const overrideRows = db.prepare('SELECT * FROM praise_item_child_reminders').all();
  const overrideByKey = new Map(overrideRows.map((r) => [`${r.item_id}:${r.child_id}`, r]));

  const sent = [];
  for (const item of items) {
    const targetChildren = item.child_id == null ? children : children.filter((c) => c.id === item.child_id);
    for (const child of targetChildren) {
      const ov = overrideByKey.get(`${item.id}:${child.id}`) || null;
      const eff = resolveEffectiveItemReminder(item, ov);
      if (!eff.remind_enabled || !eff.remind_time_hhmm) continue;

      const daySet = new Set(String(eff.remind_days || '').split(',').map((s) => s.trim()));
      if (!daySet.has(todayDowStr)) continue;

      const targetMin = hhmmToMinutes(eff.remind_time_hhmm);
      if (targetMin < 0) continue;
      const diffMin = nowMin - targetMin;
      if (diffMin < 0 || diffMin >= 15) continue;

      const skipReason = shouldSkipPraiseItemReminder(item, child.id, todayKst, praiseWeekStart, praiseWeekEnd);
      if (skipReason) continue;

      const ins = db
        .prepare(
          `INSERT OR IGNORE INTO praise_item_reminder_logs
           (item_id, child_id, remind_date, remind_time_hhmm, sent_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(item.id, child.id, todayKst, eff.remind_time_hhmm, nowMs);
      if (!ins.changes) continue;

      const targetParents = eff.remind_target === 'parent' || eff.remind_target === 'both';
      const targetChild = eff.remind_target === 'child' || eff.remind_target === 'both';
      const rewardText = formatPraiseItemRewardText(item);
      const descPart = String(item.description || '').trim();
      const title = targetParents ? `⏰ ${child.name} · ${item.title}` : `⏰ ${item.title}`;
      const body =
        targetParents && !targetChild
          ? `${rewardText ? `${rewardText} — ` : ''}아직 오늘 체크되지 않았어요. 확인해 주세요!`
          : `${rewardText ? `${rewardText} — ` : ''}오늘 달성 체크를 잊지 마세요!${descPart ? ` (${descPart})` : ''}`;

      await dispatchEventAlerts({
        childId: child.id,
        childName: child.name,
        childToken: child.access_token,
        eventType: 'praise_item_reminder',
        title,
        body,
        targetParents,
        targetChild,
        tag: `praise-item-remind-${item.id}-${child.id}-${todayKst}`,
        parentUrl: `/parent?mode=praise&tab=inbox&date=${todayKst}`,
        childQuery: `mode=praise&section=checklist&date=${todayKst}&focus=c-item-${item.id}`,
        webhookPayload: {
          item_id: item.id,
          item_title: item.title,
          cycle: item.cycle,
          remind_time_hhmm: eff.remind_time_hhmm,
          remind_days: eff.remind_days,
          remind_target: eff.remind_target,
          is_override: eff.has_remind_override,
        },
      });

      sent.push({
        item_id: item.id,
        child_id: child.id,
        remind_time_hhmm: eff.remind_time_hhmm,
        remind_target: eff.remind_target,
      });
    }
  }

  return { sent };
}


