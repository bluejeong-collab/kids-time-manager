import { db, getSettings } from './db.js';
import {
  getAllPraiseItems,
  createPraiseItem,
  updatePraiseItem,
  archivePraiseItem,
  restorePraiseItem,
  upsertPraiseCheck,
  deletePraiseCheck,
  notifyParentDirectCheck,
  notifyChildCheckSubmitted,
  reviewPraiseCheck,
  batchReviewPraiseChecks,
  createItemRequest,
  reviewItemRequest,
  createMoneySettlementRequest,
  createUnifiedChildSettlementRequest,
  reviewMoneySettlement,
  undoMoneySettlement,
  executeParentSettlement,
  createTimeRequest,
  reviewTimeRequest,
  undoTimeRequest,
  createAllowanceRule,
  updateAllowanceRule,
  deleteAllowanceRule,
  createAllowanceEntry,
  settleAllowanceEntry,
  unsettleAllowanceEntry,
  deleteAllowanceEntry,
  getAllowanceSummary,
  getPraisePendingSummary,
  getParentPraiseInbox,
  buildChildPraiseState,
  searchPraiseHistory,
  getPraiseCalendarSummary,
  getPraiseAuditLogs,
  listChildBankAccounts,
  createChildBankAccount,
  updateChildBankAccount,
  deleteChildBankAccount,
  getAutoSettleSettings,
  updateAutoSettleSettings,
  isValidHhmm,
  getChildRemindersByItemMap,
  upsertChildItemReminder,
  deleteChildItemReminder,
} from './praise.js';
import {
  exportPraiseItemsXlsx,
  parseAndPreviewPraiseXlsx,
  commitPraiseExcelImport,
} from './excel.js';
import { getKstParts } from './time.js';

async function readBinaryBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error('파일 크기가 너무 큽니다 (최대 5MB).');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function handleErr(res, sendError, err) {
  const status = Number(err?.status) || 400;
  sendError(res, status, err?.message || '요청 처리 중 오류가 발생했습니다.');
}

// Handles /api/child/:token/praise/... and /api/child/:token/allowance/...
export async function handleChildPraiseRoute({
  req,
  res,
  method,
  subPath,
  parsedUrl,
  child,
  sourceDevice = 'child_ui',
  readJsonBody,
  sendJson,
  sendError,
  broadcastUpdate,
}) {
  try {
    if (method === 'GET' && subPath === '/praise/state') {
      const dateStr = parsedUrl.searchParams.get('date') || null;
      return sendJson(res, 200, buildChildPraiseState(child.id, dateStr, Date.now()));
    }

    if (method === 'POST' && subPath === '/praise/checks') {
      const body = await readJsonBody(req);
      const check = upsertPraiseCheck({
        childId: child.id,
        itemId: body.item_id,
        checkDate: body.check_date,
        result: body.result,
        note: body.note || '',
        actorRole: 'child',
        actorName: child.name,
        sourceDevice,
      });
      await notifyChildCheckSubmitted({ child, check });
      broadcastUpdate(child.id);
      return sendJson(res, 201, {
        ok: true,
        check,
        state: buildChildPraiseState(child.id, check.check_date, Date.now()),
      });
    }

    const delCheckMatch = subPath.match(/^\/praise\/checks\/(\d+)$/);
    if (method === 'DELETE' && delCheckMatch) {
      const dateParam = parsedUrl.searchParams.get('date') || null;
      const result = deletePraiseCheck({
        checkId: Number(delCheckMatch[1]),
        childId: child.id,
        actorRole: 'child',
        actorName: child.name,
        sourceDevice,
      });
      broadcastUpdate(child.id);
      return sendJson(res, 200, {
        ...result,
        state: buildChildPraiseState(child.id, dateParam, Date.now()),
      });
    }

    if (method === 'GET' && subPath === '/praise/history') {
      const rows = searchPraiseHistory({
        childId: child.id,
        fromDate: parsedUrl.searchParams.get('from'),
        toDate: parsedUrl.searchParams.get('to'),
        cycle: parsedUrl.searchParams.get('cycle'),
        settlementStatus: parsedUrl.searchParams.get('settlement'),
        query: parsedUrl.searchParams.get('q') || '',
      });
      return sendJson(res, 200, { rows });
    }

    if (method === 'GET' && subPath === '/praise/calendar') {
      return sendJson(
        res,
        200,
        getPraiseCalendarSummary({
          childId: child.id,
          month: parsedUrl.searchParams.get('month'),
          fromDate: parsedUrl.searchParams.get('from'),
          toDate: parsedUrl.searchParams.get('to'),
        })
      );
    }

    const itemRemindMatch = subPath.match(/^\/praise\/items\/(\d+)\/reminder$/);
    if (itemRemindMatch && (method === 'PUT' || method === 'DELETE')) {
      const itemId = Number(itemRemindMatch[1]);
      const dateParam = parsedUrl.searchParams.get('date') || null;
      const reminder =
        method === 'PUT'
          ? upsertChildItemReminder({
              child,
              itemId,
              body: await readJsonBody(req),
              sourceDevice,
            })
          : deleteChildItemReminder({
              child,
              itemId,
              sourceDevice,
            });
      broadcastUpdate(child.id);
      return sendJson(res, 200, {
        ok: true,
        reminder,
        state: buildChildPraiseState(child.id, dateParam, Date.now()),
      });
    }

    // Child can ONLY submit new item addition requests
    if (method === 'POST' && subPath === '/praise/item-requests') {
      const body = await readJsonBody(req);
      const created = await createItemRequest({
        child,
        body,
        sourceDevice,
      });
      broadcastUpdate(child.id);
      return sendJson(res, 201, {
        ok: true,
        request: created,
        state: buildChildPraiseState(child.id, null, Date.now()),
      });
    }

    if (method === 'POST' && subPath === '/praise/settlements') {
      const body = await readJsonBody(req);
      const created = await createMoneySettlementRequest({
        child,
        note: body.note || '',
        sourceDevice,
      });
      broadcastUpdate(child.id);
      return sendJson(res, 201, {
        ok: true,
        settlement: created,
        state: buildChildPraiseState(child.id, null, Date.now()),
      });
    }

    if (method === 'POST' && subPath === '/praise/request-settlement') {
      const body = await readJsonBody(req);
      const result = await createUnifiedChildSettlementRequest({
        child,
        targetWeek: body.target_week || 'current',
        targetWeekStart: body.target_week_start || null,
        note: body.note || '',
        sourceDevice,
      });
      broadcastUpdate(child.id);
      return sendJson(res, 201, {
        ok: true,
        ...result,
        state: buildChildPraiseState(child.id, null, Date.now()),
      });
    }

    if (method === 'POST' && subPath === '/praise/time-requests') {
      const body = await readJsonBody(req);
      const created = await createTimeRequest({
        child,
        targetWeek: body.target_week || 'current',
        targetWeekStart: body.target_week_start || null,
        note: body.note || '',
        sourceDevice,
      });
      broadcastUpdate(child.id);
      return sendJson(res, 201, {
        ok: true,
        time_request: created,
        state: buildChildPraiseState(child.id, null, Date.now()),
      });
    }

    if (method === 'GET' && subPath === '/allowance') {
      const month = parsedUrl.searchParams.get('month') || null;
      const fromDate = parsedUrl.searchParams.get('from') || null;
      const toDate = parsedUrl.searchParams.get('to') || null;
      return sendJson(res, 200, getAllowanceSummary({ childId: child.id, month, fromDate, toDate }));
    }

    // Child can record expenses ONLY for themselves (forcedChildId = child.id)
    if (method === 'POST' && subPath === '/allowance/expenses') {
      const body = await readJsonBody(req);
      const entry = createAllowanceEntry({
        body: { ...body, entry_type: 'expense' },
        actorRole: 'child',
        actorName: child.name,
        forcedChildId: child.id,
        source: sourceDevice,
      });
      broadcastUpdate(child.id);
      return sendJson(res, 201, {
        ok: true,
        entry,
        allowance: getAllowanceSummary({ childId: child.id }),
      });
    }

    return false;
  } catch (err) {
    handleErr(res, sendError, err);
    return true;
  }
}

// Handles /api/parent/praise/... and /api/parent/allowance/...
export async function handleParentPraiseRoute({
  req,
  res,
  method,
  pathname,
  parsedUrl,
  session,
  readJsonBody,
  sendJson,
  sendError,
  broadcastUpdate,
  securityHeaders,
}) {
  if (!pathname.startsWith('/api/parent/praise') && !pathname.startsWith('/api/parent/allowance')) {
    return false;
  }

  try {
    // ---- Reminder Settings ----
    if (method === 'PUT' && pathname === '/api/parent/praise/reminder-settings') {
      const body = await readJsonBody(req);
      const cur = getSettings();
      const enabled = body.praise_remind_enabled != null ? (body.praise_remind_enabled ? 1 : 0) : cur.praise_remind_enabled;
      const interval =
        body.praise_remind_interval_minutes != null
          ? Number(body.praise_remind_interval_minutes)
          : cur.praise_remind_interval_minutes;
      const quietStart =
        body.praise_remind_quiet_start != null
          ? String(body.praise_remind_quiet_start).trim()
          : cur.praise_remind_quiet_start || '22:00';
      const quietEnd =
        body.praise_remind_quiet_end != null
          ? String(body.praise_remind_quiet_end).trim()
          : cur.praise_remind_quiet_end || '08:00';

      if (!Number.isInteger(interval) || interval < 15 || interval > 1440) {
        return sendError(res, 400, '반복 알람 간격은 15~1440분 사이의 정수여야 합니다.');
      }
      if (!isValidHhmm(quietStart) || !isValidHhmm(quietEnd)) {
        return sendError(res, 400, '방해금지 시각(HH:MM) 형식이 올바르지 않습니다.');
      }

      db.prepare(
        `UPDATE settings
         SET praise_remind_enabled = ?, praise_remind_interval_minutes = ?,
             praise_remind_quiet_start = ?, praise_remind_quiet_end = ?, updated_at = ?
         WHERE id = 1`
      ).run(enabled, interval, quietStart, quietEnd, Date.now());

      broadcastUpdate(null);
      return sendJson(res, 200, {
        ok: true,
        reminder_settings: {
          praise_remind_enabled: Boolean(enabled),
          praise_remind_interval_minutes: interval,
          praise_remind_quiet_start: quietStart,
          praise_remind_quiet_end: quietEnd,
        },
      });
    }

    // ---- Weekly Auto-Settlement Request Settings ----
    if (method === 'GET' && pathname === '/api/parent/praise/auto-settle-settings') {
      return sendJson(res, 200, { auto_settle_settings: getAutoSettleSettings() });
    }

    if (method === 'PUT' && pathname === '/api/parent/praise/auto-settle-settings') {
      const body = await readJsonBody(req);
      const updated = updateAutoSettleSettings(body);
      broadcastUpdate(null);
      return sendJson(res, 200, { ok: true, auto_settle_settings: updated });
    }

    // ---- Child Bank Accounts (Toss Youth Card / Kids Account / Banks) ----
    if (method === 'GET' && pathname === '/api/parent/praise/bank-accounts') {
      const cParam = parsedUrl.searchParams.get('child_id');
      const childId = cParam && cParam !== 'all' ? Number(cParam) : null;
      return sendJson(res, 200, { accounts: listChildBankAccounts(Number.isInteger(childId) ? childId : null) });
    }

    if (method === 'POST' && pathname === '/api/parent/praise/bank-accounts') {
      const body = await readJsonBody(req);
      const account = createChildBankAccount(body, session.actor);
      broadcastUpdate(account.child_id);
      return sendJson(res, 201, {
        ok: true,
        account,
        accounts: listChildBankAccounts(),
      });
    }

    const bankAccMatch = pathname.match(/^\/api\/parent\/praise\/bank-accounts\/(\d+)$/);
    if (bankAccMatch) {
      const accId = Number(bankAccMatch[1]);
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const account = updateChildBankAccount(accId, body, session.actor);
        broadcastUpdate(account.child_id);
        return sendJson(res, 200, {
          ok: true,
          account,
          accounts: listChildBankAccounts(),
        });
      }
      if (method === 'DELETE') {
        const resDel = deleteChildBankAccount(accId, session.actor);
        broadcastUpdate(resDel.child_id ?? null);
        return sendJson(res, 200, {
          ...resDel,
          accounts: listChildBankAccounts(),
        });
      }
    }

    // ---- Inbox ----
    if (method === 'GET' && pathname === '/api/parent/praise/inbox') {
      const s = getSettings();
      return sendJson(res, 200, {
        ...getParentPraiseInbox(),
        reminder_settings: {
          praise_remind_enabled: Boolean(s.praise_remind_enabled),
          praise_remind_interval_minutes: Number(s.praise_remind_interval_minutes || 120),
          praise_remind_quiet_start: s.praise_remind_quiet_start || '22:00',
          praise_remind_quiet_end: s.praise_remind_quiet_end || '08:00',
          praise_remind_last_sent_at: Number(s.praise_remind_last_sent_at || 0),
        },
      });
    }

    // ---- Excel Export / Preview / Commit ----
    if (method === 'GET' && pathname === '/api/parent/praise/items/export.xlsx') {
      const buf = await exportPraiseItemsXlsx();
      const today = getKstParts().dateStr;
      const filename = `praise-items-${today}.xlsx`;
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
        ...securityHeaders,
      });
      res.end(buf);
      return true;
    }

    if (method === 'POST' && pathname === '/api/parent/praise/items/import/preview') {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      let fileBuf;
      if (contentType.includes('application/json')) {
        const body = await readJsonBody(req);
        if (!body.data_base64) return sendError(res, 400, '엑셀 파일 데이터가 없습니다.');
        fileBuf = Buffer.from(String(body.data_base64), 'base64');
      } else {
        fileBuf = await readBinaryBody(req);
      }
      const preview = await parseAndPreviewPraiseXlsx(fileBuf);
      return sendJson(res, 200, preview);
    }

    if (method === 'POST' && pathname === '/api/parent/praise/items/import/commit') {
      const body = await readJsonBody(req);
      const result = commitPraiseExcelImport(body.rows, session.actor);
      broadcastUpdate(null);
      return sendJson(res, 200, result);
    }

    // ---- Praise Items CRUD ----
    if (method === 'GET' && pathname === '/api/parent/praise/items') {
      const includeInactive = parsedUrl.searchParams.get('include_inactive') !== '0';
      const childParam = parsedUrl.searchParams.get('child_id');
      const childId = childParam && childParam !== 'all' ? Number(childParam) : null;
      const childOverridesMap = getChildRemindersByItemMap();
      const items = getAllPraiseItems({ includeInactive, childId: Number.isInteger(childId) ? childId : null }).map(
        (it) => ({
          ...it,
          is_active: Boolean(it.is_active),
          requires_parent_confirm: Boolean(it.requires_parent_confirm),
          remind_enabled: Boolean(it.remind_enabled),
          child_reminders: childOverridesMap.get(it.id) || [],
        })
      );
      return sendJson(res, 200, { items });
    }

    if (method === 'POST' && pathname === '/api/parent/praise/items') {
      const body = await readJsonBody(req);
      const created = createPraiseItem(body, session.actor, 'web_ui');
      broadcastUpdate(created.child_id ?? null);
      return sendJson(res, 201, { ok: true, item: created });
    }

    const itemMatch = pathname.match(/^\/api\/parent\/praise\/items\/(\d+)$/);
    if (itemMatch) {
      const itemId = Number(itemMatch[1]);
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = updatePraiseItem(itemId, body, session.actor, 'web_ui');
        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, item: updated });
      }
      if (method === 'DELETE') {
        const archived = archivePraiseItem(itemId, session.actor, 'web_ui');
        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, item: archived });
      }
    }

    const restoreMatch = pathname.match(/^\/api\/parent\/praise\/items\/(\d+)\/restore$/);
    if (method === 'POST' && restoreMatch) {
      const restored = restorePraiseItem(Number(restoreMatch[1]), session.actor, 'web_ui');
      broadcastUpdate(null);
      return sendJson(res, 200, { ok: true, item: restored });
    }

    // ---- Parent Direct Check Management ----
    if (method === 'POST' && pathname === '/api/parent/praise/checks') {
      const body = await readJsonBody(req);
      const check = upsertPraiseCheck({
        childId: Number(body.child_id),
        itemId: Number(body.item_id),
        checkDate: body.check_date,
        result: body.result,
        note: body.note || '',
        actorRole: 'parent',
        actorName: session.actor,
        sourceDevice: 'web_ui',
      });
      await notifyParentDirectCheck({ check, action: 'check', actorName: session.actor });
      broadcastUpdate(check.child_id);
      return sendJson(res, 201, { ok: true, check, pending_summary: getPraisePendingSummary() });
    }

    const delParentCheckMatch = pathname.match(/^\/api\/parent\/praise\/checks\/(\d+)$/);
    if (method === 'DELETE' && delParentCheckMatch) {
      const { deleted, ...result } = deletePraiseCheck({
        checkId: Number(delParentCheckMatch[1]),
        childId: null,
        actorRole: 'parent',
        actorName: session.actor,
        sourceDevice: 'web_ui',
      });
      if (deleted) {
        await notifyParentDirectCheck({ check: deleted, action: 'uncheck', actorName: session.actor });
      }
      broadcastUpdate(result.child_id ?? null);
      return sendJson(res, 200, { ...result, pending_summary: getPraisePendingSummary() });
    }

    if (method === 'POST' && pathname === '/api/parent/praise/checks/batch-review') {
      const body = await readJsonBody(req);
      const cidRaw = body.child_id;
      const cid = cidRaw != null && cidRaw !== '' && cidRaw !== 'all' ? Number(cidRaw) : null;
      const result = await batchReviewPraiseChecks({
        childId: Number.isInteger(cid) ? cid : null,
        checkIds: Array.isArray(body.check_ids) ? body.check_ids : null,
        actorName: session.actor,
      });
      broadcastUpdate(null);
      return sendJson(res, 200, { ok: true, ...result, pending_summary: getPraisePendingSummary() });
    }

    const checkReviewMatch = pathname.match(/^\/api\/parent\/praise\/checks\/(\d+)\/review$/);
    if (method === 'POST' && checkReviewMatch) {
      const body = await readJsonBody(req);
      const updated = await reviewPraiseCheck({
        checkId: Number(checkReviewMatch[1]),
        decision: body.decision,
        note: body.note || body.rejection_reason || '',
        actorName: session.actor,
      });
      broadcastUpdate(updated.child_id);
      return sendJson(res, 200, { ok: true, check: updated, pending_summary: getPraisePendingSummary() });
    }

    // ---- Reviews: Item Requests, Money Settlements, Time Requests ----
    const reqReviewMatch = pathname.match(/^\/api\/parent\/praise\/item-requests\/(\d+)\/review$/);
    if (method === 'POST' && reqReviewMatch) {
      const body = await readJsonBody(req);
      const result = await reviewItemRequest({
        requestId: Number(reqReviewMatch[1]),
        decision: body.decision,
        overrides: body.overrides || {},
        rejectionReason: body.rejection_reason || body.reason || '',
        actorName: session.actor,
      });
      broadcastUpdate(result.request.child_id);
      return sendJson(res, 200, { ok: true, ...result, pending_summary: getPraisePendingSummary() });
    }

    if (method === 'POST' && pathname === '/api/parent/praise/settlements/execute') {
      const body = await readJsonBody(req);
      const result = await executeParentSettlement({
        childId: Number(body.child_id),
        actorName: session.actor,
        settleNow: Boolean(body.settle_now),
        includeTime: body.include_time !== false,
        settleRegular: body.settle_regular !== false,
        timeTargetWeek: body.time_target_week || null,
        timeTargetWeekStart: body.time_target_week_start || null,
        selectedMoneyCheckIds: Array.isArray(body.selected_money_check_ids) ? body.selected_money_check_ids : null,
        selectedRegularIds: Array.isArray(body.selected_regular_ids) ? body.selected_regular_ids : null,
        selectedTimeCheckIds: Array.isArray(body.selected_time_check_ids) ? body.selected_time_check_ids : null,
      });
      broadcastUpdate(result.child_id);
      return sendJson(res, 200, { ok: true, ...result, pending_summary: getPraisePendingSummary() });
    }

    const settleReviewMatch = pathname.match(/^\/api\/parent\/praise\/settlements\/(\d+)\/review$/);
    if (method === 'POST' && settleReviewMatch) {
      const body = await readJsonBody(req);
      const result = await reviewMoneySettlement({
        settlementId: Number(settleReviewMatch[1]),
        decision: body.decision,
        rejectionReason: body.rejection_reason || body.reason || '',
        settlePendingRegular: Boolean(body.settle_pending_regular),
        applyTime: Boolean(body.apply_time),
        timeTargetWeek: body.time_target_week || null,
        timeTargetWeekStart: body.time_target_week_start || null,
        actorName: session.actor,
      });
      broadcastUpdate(result.settlement.child_id);
      return sendJson(res, 200, { ok: true, ...result, pending_summary: getPraisePendingSummary() });
    }

    const settleUndoMatch = pathname.match(/^\/api\/parent\/praise\/settlements\/(\d+)\/undo$/);
    if (method === 'POST' && settleUndoMatch) {
      const body = await readJsonBody(req);
      const result = undoMoneySettlement({
        settlementId: Number(settleUndoMatch[1]),
        actorName: session.actor,
        reason: body.reason || '',
      });
      broadcastUpdate(result.settlement.child_id);
      return sendJson(res, 200, { ok: true, ...result, pending_summary: getPraisePendingSummary() });
    }

    const timeReviewMatch = pathname.match(/^\/api\/parent\/praise\/time-requests\/(\d+)\/review$/);
    if (method === 'POST' && timeReviewMatch) {
      const body = await readJsonBody(req);
      const result = await reviewTimeRequest({
        timeRequestId: Number(timeReviewMatch[1]),
        decision: body.decision,
        overrideTargetWeekStart: body.target_week_start || null,
        rejectionReason: body.rejection_reason || body.reason || '',
        actorName: session.actor,
      });
      broadcastUpdate(result.time_request.child_id);
      return sendJson(res, 200, { ok: true, ...result, pending_summary: getPraisePendingSummary() });
    }

    const timeUndoMatch = pathname.match(/^\/api\/parent\/praise\/time-requests\/(\d+)\/undo$/);
    if (method === 'POST' && timeUndoMatch) {
      const body = await readJsonBody(req);
      const result = undoTimeRequest({
        timeRequestId: Number(timeUndoMatch[1]),
        actorName: session.actor,
        reason: body.reason || '',
      });
      broadcastUpdate(result.time_request.child_id);
      return sendJson(res, 200, { ok: true, ...result, pending_summary: getPraisePendingSummary() });
    }

    // ---- History, Calendar, Audit Logs ----
    if (method === 'GET' && pathname === '/api/parent/praise/history') {
      const cParam = parsedUrl.searchParams.get('child_id');
      const childId = cParam && cParam !== 'all' ? Number(cParam) : null;
      const rows = searchPraiseHistory({
        childId: Number.isInteger(childId) ? childId : null,
        fromDate: parsedUrl.searchParams.get('from'),
        toDate: parsedUrl.searchParams.get('to'),
        cycle: parsedUrl.searchParams.get('cycle'),
        settlementStatus: parsedUrl.searchParams.get('settlement'),
        query: parsedUrl.searchParams.get('q') || '',
      });
      return sendJson(res, 200, { rows });
    }

    if (method === 'GET' && pathname === '/api/parent/praise/calendar') {
      const cParam = parsedUrl.searchParams.get('child_id');
      const childId = cParam && cParam !== 'all' ? Number(cParam) : null;
      return sendJson(
        res,
        200,
        getPraiseCalendarSummary({
          childId: Number.isInteger(childId) ? childId : null,
          month: parsedUrl.searchParams.get('month'),
          fromDate: parsedUrl.searchParams.get('from'),
          toDate: parsedUrl.searchParams.get('to'),
        })
      );
    }

    if (method === 'GET' && pathname === '/api/parent/praise/audit-logs') {
      const cParam = parsedUrl.searchParams.get('child_id');
      const childId = cParam && cParam !== 'all' ? Number(cParam) : null;
      const logs = getPraiseAuditLogs({
        childId: Number.isInteger(childId) ? childId : null,
        entityType: parsedUrl.searchParams.get('entity_type') || 'all',
        source: parsedUrl.searchParams.get('source') || 'all',
        query: parsedUrl.searchParams.get('q') || '',
      });
      return sendJson(res, 200, { logs });
    }

    // ---- Allowance Summary, Rules, Entries ----
    if (method === 'GET' && pathname === '/api/parent/allowance') {
      const cParam = parsedUrl.searchParams.get('child_id');
      const childId = cParam && cParam !== 'all' ? Number(cParam) : null;
      return sendJson(
        res,
        200,
        getAllowanceSummary({
          childId: Number.isInteger(childId) ? childId : null,
          month: parsedUrl.searchParams.get('month'),
          fromDate: parsedUrl.searchParams.get('from'),
          toDate: parsedUrl.searchParams.get('to'),
        })
      );
    }

    if (method === 'POST' && pathname === '/api/parent/allowance/rules') {
      const body = await readJsonBody(req);
      const rule = createAllowanceRule(body, session.actor);
      broadcastUpdate(rule.child_id);
      return sendJson(res, 201, { ok: true, rule });
    }

    const ruleMatch = pathname.match(/^\/api\/parent\/allowance\/rules\/(\d+)$/);
    if (ruleMatch) {
      const ruleId = Number(ruleMatch[1]);
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const rule = updateAllowanceRule(ruleId, body, session.actor);
        broadcastUpdate(rule.child_id);
        return sendJson(res, 200, { ok: true, rule });
      }
      if (method === 'DELETE') {
        const resDel = deleteAllowanceRule(ruleId, session.actor);
        broadcastUpdate(null);
        return sendJson(res, 200, resDel);
      }
    }

    if (method === 'POST' && pathname === '/api/parent/allowance/entries') {
      const body = await readJsonBody(req);
      const entry = createAllowanceEntry({
        body,
        actorRole: 'parent',
        actorName: session.actor,
        source: 'web_ui',
      });
      broadcastUpdate(entry.child_id);
      return sendJson(res, 201, { ok: true, entry });
    }

    const settleEntryMatch = pathname.match(/^\/api\/parent\/allowance\/entries\/(\d+)\/settle$/);
    if (method === 'POST' && settleEntryMatch) {
      const entry = settleAllowanceEntry(Number(settleEntryMatch[1]), session.actor);
      broadcastUpdate(entry.child_id);
      return sendJson(res, 200, { ok: true, entry });
    }

    const unsettleEntryMatch = pathname.match(/^\/api\/parent\/allowance\/entries\/(\d+)\/unsettle$/);
    if (method === 'POST' && unsettleEntryMatch) {
      const entry = unsettleAllowanceEntry(Number(unsettleEntryMatch[1]), session.actor);
      broadcastUpdate(entry.child_id);
      return sendJson(res, 200, { ok: true, entry, pending_summary: getPraisePendingSummary() });
    }

    const entryMatch = pathname.match(/^\/api\/parent\/allowance\/entries\/(\d+)$/);
    if (method === 'DELETE' && entryMatch) {
      const resDel = deleteAllowanceEntry(Number(entryMatch[1]), session.actor);
      broadcastUpdate(null);
      return sendJson(res, 200, resDel);
    }

    return sendError(res, 404, '존재하지 않는 칭찬·용돈 API 경로입니다.');
  } catch (err) {
    handleErr(res, sendError, err);
    return true;
  }
}
