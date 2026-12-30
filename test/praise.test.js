import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ktm-praise-test-'));
process.env.DATA_DIR = tmpDir;
process.env.NODE_ENV = 'test';
process.env.DEFAULT_PARENT_PIN = '1234';

const dbMod = await import('../server/db.js');
const praiseMod = await import('../server/praise.js');
const excelMod = await import('../server/excel.js');
const timeMod = await import('../server/time.js');
const { server } = await import('../server/index.js');

let baseUrl = '';
let parentCookie = '';
let jiwoo = null;
let junwoo = null;
let ipadTablet = null;

before(async () => {
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  const kids = dbMod.getAllChildren();
  jiwoo = kids[0];
  junwoo = kids[1];
  ipadTablet = dbMod.getAllTablets()[0];

  const loginRes = await fetch(`${baseUrl}/api/parent/auth/login-pin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '1234', actor_name: '아빠' }),
  });
  assert.equal(loginRes.status, 200);
  parentCookie = loginRes.headers.get('set-cookie').split(';')[0];
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  dbMod.db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function api(pathname, { method = 'GET', body, cookie } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, headers: res.headers, json };
}

describe('Praise items CRUD, defaults, validation, and snapshot history', () => {
  test('defaults to bonus 500 won / 0 min and penalty 0 won / 0 min; rejects negative time', async () => {
    const res = await api('/api/parent/praise/items', {
      method: 'POST',
      cookie: parentCookie,
      body: { title: '책 20분 읽기', cycle: 'daily', start_date: '2026-12-01' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.item.bonus_amount, 500);
    assert.equal(res.json.item.bonus_minutes, 0);
    assert.equal(res.json.item.penalty_amount, 0);
    assert.equal(res.json.item.penalty_minutes, 0);
    assert.equal(res.json.item.child_id, null);

    // Negative minutes rejected
    const badMin = await api('/api/parent/praise/items', {
      method: 'POST',
      cookie: parentCookie,
      body: { title: '잘못된 항목', bonus_amount: 500, bonus_minutes: -5 },
    });
    assert.equal(badMin.status, 400);

    const badPenMin = await api('/api/parent/praise/items', {
      method: 'POST',
      cookie: parentCookie,
      body: { title: '잘못된 벌금', penalty_amount: 500, penalty_minutes: -10 },
    });
    assert.equal(badPenMin.status, 400);
  });

  test('supports combined praise+penalty item and preserves check snapshot after edit/archive', async () => {
    const createRes = await api('/api/parent/praise/items', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        title: '학교 숙제 완료',
        child_id: jiwoo.id,
        bonus_amount: 1000,
        bonus_minutes: 15,
        penalty_amount: 500,
        penalty_minutes: 10,
        cycle: 'daily',
        start_date: '2026-12-01',
      },
    });
    assert.equal(createRes.status, 201);
    const itemId = createRes.json.item.id;

    // Child checks achieved on 2026-12-27
    const ckRes = await api(`/api/child/${jiwoo.access_token}/praise/checks`, {
      method: 'POST',
      body: { item_id: itemId, check_date: '2026-12-27', result: 'achieved' },
    });
    assert.equal(ckRes.status, 201);
    assert.equal(ckRes.json.check.snapshot_bonus_amount, 1000);
    assert.equal(ckRes.json.check.snapshot_bonus_minutes, 15);
    assert.equal(ckRes.json.check.money_status, 'unsettled');
    assert.equal(ckRes.json.check.time_status, 'unapplied');

    // Parent edits the item bonus_amount to 2000 & archives it
    const updRes = await api(`/api/parent/praise/items/${itemId}`, {
      method: 'PUT',
      cookie: parentCookie,
      body: { bonus_amount: 2000, title: '숙제 완료(수정됨)' },
    });
    assert.equal(updRes.status, 200);
    const archRes = await api(`/api/parent/praise/items/${itemId}`, { method: 'DELETE', cookie: parentCookie });
    assert.equal(archRes.status, 200);

    // Snapshot in history must still reflect original 1000 won / 15 min / original title
    const hist = await api(`/api/parent/praise/history?child_id=${jiwoo.id}&from=2026-12-27&to=2026-12-27`, {
      cookie: parentCookie,
    });
    assert.equal(hist.status, 200);
    const row = hist.json.rows.find((r) => r.item_id === itemId);
    assert.equal(row.snapshot_title, '학교 숙제 완료');
    assert.equal(row.snapshot_bonus_amount, 1000);
    assert.equal(row.snapshot_bonus_minutes, 15);

    // Restore works
    const restRes = await api(`/api/parent/praise/items/${itemId}/restore`, { method: 'POST', cookie: parentCookie, body: {} });
    assert.equal(restRes.status, 200);
    assert.equal(Boolean(restRes.json.item.is_active), true);
  });
});

describe('Child new item request and parent review (approve w/ override & reject w/ reason)', () => {
  test('requires rejection reason and logs requester + reviewer in audit log', async () => {
    const req1 = await api(`/api/child/${jiwoo.access_token}/praise/item-requests`, {
      method: 'POST',
      body: { title: '게임 1시간 더 하기', bonus_amount: 0, bonus_minutes: 60, cycle: 'daily', child_note: '하고 싶어요' },
    });
    assert.equal(req1.status, 201);
    const req1Id = req1.json.request.id;

    // Reject without reason must fail
    const badReject = await api(`/api/parent/praise/item-requests/${req1Id}/review`, {
      method: 'POST',
      cookie: parentCookie,
      body: { decision: 'reject', rejection_reason: '' },
    });
    assert.equal(badReject.status, 400);

    const okReject = await api(`/api/parent/praise/item-requests/${req1Id}/review`, {
      method: 'POST',
      cookie: parentCookie,
      body: { decision: 'reject', rejection_reason: '30분 이내만 가능합니다.' },
    });
    assert.equal(okReject.status, 200);
    assert.equal(okReject.json.request.status, 'rejected');
    assert.equal(okReject.json.request.rejection_reason, '30분 이내만 가능합니다.');

    // Approve with override
    const req2 = await api(`/api/child/${jiwoo.access_token}/praise/item-requests`, {
      method: 'POST',
      body: { title: '설거지 도와주기', bonus_amount: 1000, bonus_minutes: 20, cycle: 'daily' },
    });
    const okApprove = await api(`/api/parent/praise/item-requests/${req2.json.request.id}/review`, {
      method: 'POST',
      cookie: parentCookie,
      body: { decision: 'approve', overrides: { bonus_amount: 500, bonus_minutes: 10 } },
    });
    assert.equal(okApprove.status, 200);
    assert.equal(okApprove.json.item.bonus_amount, 500);
    assert.equal(okApprove.json.item.bonus_minutes, 10);

    const logs = await api('/api/parent/praise/audit-logs?entity_type=praise_item_request', { cookie: parentCookie });
    assert.equal(logs.status, 200);
    const rejLog = logs.json.logs.find((l) => l.action === 'reject' && l.entity_id === req1Id);
    assert.ok(rejLog);
    assert.equal(rejLog.requested_by_name, jiwoo.name);
    assert.equal(rejLog.actor_name, '아빠');
    assert.equal(rejLog.reason, '30분 이내만 가능합니다.');
  });
});

describe('Settlement window policy (Fri 17:00~Sun, Holiday Fri all day)', () => {
  test('enforces weekday lock, Fri 17:00 unlock, Holiday Fri all-day unlock, and weekend unlock', () => {
    const thu12 = Date.parse('2026-12-24T12:00:00+09:00');
    const fri1659 = Date.parse('2026-12-25T16:59:00+09:00');
    const fri1700 = Date.parse('2026-12-25T17:00:00+09:00');
    const fri0900 = Date.parse('2026-12-25T09:00:00+09:00');
    const sun1500 = Date.parse('2026-12-27T15:00:00+09:00');

    assert.equal(praiseMod.getSettlementWindowStatus(jiwoo.id, thu12).allowed, false);
    assert.equal(praiseMod.getSettlementWindowStatus(jiwoo.id, fri1659).allowed, false);
    assert.equal(praiseMod.getSettlementWindowStatus(jiwoo.id, fri1700).allowed, true);
    assert.equal(praiseMod.getSettlementWindowStatus(jiwoo.id, sun1500).allowed, true);

    // Add 2026-12-25 as a holiday for jiwoo -> Friday 09:00 unlocks!
    dbMod.db.prepare(
      `INSERT INTO holidays (child_id, week_start, holiday_date, title, bonus_minutes, created_by, created_at)
       VALUES (?, ?, '2026-12-25', '성탄절', 60, '아빠', ?)`
    ).run(jiwoo.id, timeMod.getWeekStart('2026-12-25'), fri0900);

    const holStatus = praiseMod.getSettlementWindowStatus(jiwoo.id, fri0900);
    assert.equal(holStatus.allowed, true);
    assert.equal(holStatus.mode, 'holiday_friday');
  });
});

describe('Time request week choice & computeWeekBalance integration', () => {
  test('applies approved praise bonus minutes to chosen week (next week) and updates week balance', async () => {
    const nextWeekStart = timeMod.getNextWeekStart(timeMod.getWeekStart(Date.now()));
    const timeReq = await api(`/api/child/${jiwoo.access_token}/praise/time-requests`, {
      method: 'POST',
      body: { target_week: 'next' },
    });
    assert.equal(timeReq.status, 201);
    assert.equal(timeReq.json.time_request.target_week_start, nextWeekStart);
    assert.equal(timeReq.json.time_request.net_minutes, 15);

    const approve = await api(`/api/parent/praise/time-requests/${timeReq.json.time_request.id}/review`, {
      method: 'POST',
      cookie: parentCookie,
      body: { decision: 'approve' },
    });
    assert.equal(approve.status, 200);
    assert.ok(approve.json.adjustment_id);

    const bal = dbMod.computeWeekBalance(jiwoo.id, nextWeekStart, Date.now());
    assert.equal(bal.manualAdjSum, 15);

    const weekApi = await api(`/api/parent/children/${jiwoo.id}/week/${nextWeekStart}`, { cookie: parentCookie });
    assert.equal(weekApi.status, 200);
    assert.equal(weekApi.json.manual_adjustment_minutes, 15);
  });
});

describe('Negative settlement deduction, regular allowance scheduler, and child expense isolation', () => {
  test('penalty-exceeding settlement records negative penalty entry and deducts from allowance balance', async () => {
    const penItem = praiseMod.createPraiseItem(
      { title: '정리 미실시 벌금', child_id: junwoo.id, bonus_amount: 0, bonus_minutes: 0, penalty_amount: 2000, penalty_minutes: 15, cycle: 'daily', start_date: '2026-12-01' },
      '아빠'
    );
    const fri18 = Date.parse('2026-12-25T18:00:00+09:00');
    praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: penItem.id,
      checkDate: '2026-12-25',
      result: 'missed',
      actorRole: 'child',
      actorName: junwoo.name,
      nowMs: fri18,
    });

    const settle = await praiseMod.createMoneySettlementRequest({ child: junwoo, nowMs: fri18 });
    assert.equal(settle.net_amount, -2000);

    const reviewed = await praiseMod.reviewMoneySettlement({ settlementId: settle.id, decision: 'approve', actorName: '아빠', nowMs: fri18 });
    assert.equal(reviewed.settlement.deducted_from_regular, 2000);
    assert.equal(reviewed.allowance_entry.entry_type, 'penalty');
    assert.equal(reviewed.allowance_entry.amount, -2000);
  });

  test('regular allowance scheduler runs idempotently and child expense cannot target sibling', async () => {
    const rule = await api('/api/parent/allowance/rules', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: junwoo.id, title: '주간 정기 용돈', amount: 5000, cycle: 'weekly', pay_day: 0, pay_time_hhmm: '09:00', start_date: '2026-12-01' },
    });
    assert.equal(rule.status, 201);

    const sun10 = Date.parse('2026-12-27T10:00:00+09:00');
    const g1 = await praiseMod.runRegularAllowanceScheduler(sun10);
    const g2 = await praiseMod.runRegularAllowanceScheduler(sun10);
    assert.equal(g1.length, 1);
    assert.equal(g2.length, 0); // idempotent!

    // Child posts expense attempting to pass sibling's child_id -> server must force own ID
    const exp = await api(`/api/child/${junwoo.access_token}/allowance/expenses`, {
      method: 'POST',
      body: { child_id: jiwoo.id, amount: 1500, title: '아이스크림', category: '간식', entry_date: '2026-12-27' },
    });
    assert.equal(exp.status, 201);
    assert.equal(exp.json.entry.child_id, junwoo.id);
    assert.equal(exp.json.entry.amount, -1500);
    // junwoo balance: -2000 + 5000 - 1500 = 1500
    assert.equal(praiseMod.getChildAllowanceBalance(junwoo.id), 1500);
  });
});

describe('Real .xlsx export, dry-run diff preview, and commit with audit logs', () => {
  test('exports current DB items as valid .xlsx ZIP, round-trips preview, and logs excel_import', async () => {
    const expRes = await fetch(`${baseUrl}/api/parent/praise/items/export.xlsx`, {
      headers: { Cookie: parentCookie },
    });
    assert.equal(expRes.status, 200);
    assert.ok(expRes.headers.get('content-type').includes('spreadsheetml.sheet'));
    const xlsxBuf = Buffer.from(await expRes.arrayBuffer());
    assert.equal(xlsxBuf.subarray(0, 2).toString('ascii'), 'PK'); // real ZIP/.xlsx magic bytes

    // Preview unchanged exported file via raw binary upload endpoint
    const prevRes = await fetch(`${baseUrl}/api/parent/praise/items/import/preview`, {
      method: 'POST',
      headers: {
        Cookie: parentCookie,
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
      body: xlsxBuf,
    });
    assert.equal(prevRes.status, 200);
    const preview = await prevRes.json();
    assert.ok(preview.summary.unchanged_count >= 1);
    assert.equal(preview.summary.error_count, 0);

    // Commit a simulated new row + update row
    const existingItem = praiseMod.getAllPraiseItems()[0];
    const commitRes = await api('/api/parent/praise/items/import/commit', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        rows: [
          {
            row_num: 2,
            mode: 'update',
            payload: { ...existingItem, bonus_amount: existingItem.bonus_amount + 500 },
          },
          {
            row_num: 3,
            mode: 'create',
            payload: { child_id: null, title: '엑셀 신규 항목', bonus_amount: 500, bonus_minutes: 5, penalty_amount: 0, penalty_minutes: 0, cycle: 'weekly', start_date: '2026-12-27' },
          },
        ],
      },
    });
    assert.equal(commitRes.status, 200);
    assert.equal(commitRes.json.created, 1);
    assert.equal(commitRes.json.updated, 1);

    const logs = await api('/api/parent/praise/audit-logs?source=excel_import', { cookie: parentCookie });
    assert.equal(logs.status, 200);
    assert.ok(logs.json.logs.length >= 2);
  });

  test('normalizes Korean Excel date formats (dot, spaces, hangul, slash, compact) and serial numbers', () => {
    assert.equal(excelMod.excelSerialToDateStr('2027.12.28'), '2027-12-28');
    assert.equal(excelMod.excelSerialToDateStr('2026. 1. 5.'), '2026-01-05');
    assert.equal(excelMod.excelSerialToDateStr('2026/1/5'), '2026-01-05');
    assert.equal(excelMod.excelSerialToDateStr('2026-1-5'), '2026-01-05');
    assert.equal(excelMod.excelSerialToDateStr('2026년 12월 28일'), '2026-12-28');
    assert.equal(excelMod.excelSerialToDateStr('20261228'), '2026-12-28');
    assert.equal(excelMod.excelSerialToDateStr('46384'), '2026-12-28');
  });
});

describe('Tablet route permissions & periodic approval reminder scheduler', () => {
  test('tablet honors default child lock when allow_switch=false', async () => {
    const allowedKid = ipadTablet.default_child_id;
    const otherKid = allowedKid === jiwoo.id ? junwoo.id : jiwoo.id;
    const ok = await api(`/api/tablet/${ipadTablet.access_token}/praise/state?child_id=${allowedKid}`);
    assert.equal(ok.status, 200);
    const denied = await api(`/api/tablet/${ipadTablet.access_token}/praise/state?child_id=${otherKid}`);
    assert.equal(denied.status, 403);
  });

  test('reminder skips quiet hours and sends summary outside quiet hours honoring interval', async () => {
    // Create a pending request so reminder has work
    await api(`/api/child/${jiwoo.access_token}/praise/item-requests`, {
      method: 'POST',
      body: { title: '리마인드 테스트 항목', bonus_amount: 500, bonus_minutes: 0, cycle: 'daily' },
    });

    await api('/api/parent/praise/reminder-settings', {
      method: 'PUT',
      cookie: parentCookie,
      body: { praise_remind_enabled: true, praise_remind_interval_minutes: 60, praise_remind_quiet_start: '22:00', praise_remind_quiet_end: '08:00' },
    });
    dbMod.db.prepare('UPDATE settings SET praise_remind_last_sent_at = 0 WHERE id = 1').run();

    // 23:30 KST -> quiet hours skip
    const rQuiet = await praiseMod.runPraisePendingReminderIfNeeded(Date.parse('2026-12-27T23:30:00+09:00'));
    assert.equal(rQuiet.sent, false);
    assert.equal(rQuiet.reason, 'quiet_hours');

    // 14:00 KST -> sends once
    const t1400 = Date.parse('2026-12-27T14:00:00+09:00');
    const rSent = await praiseMod.runPraisePendingReminderIfNeeded(t1400);
    assert.equal(rSent.sent, true);

    // 14:30 KST -> interval cooldown skip
    const rCool = await praiseMod.runPraisePendingReminderIfNeeded(t1400 + 30 * 60_000);
    assert.equal(rCool.sent, false);
    assert.equal(rCool.reason, 'interval');
  });
});

describe('Phase 2: 10-item notification pagination, 6-week calendar API, and new frontend modules', () => {
  test('paginates parent notifications 10 items per page and supports child_id filter', async () => {
    const insertNotif = dbMod.db.prepare(
      `INSERT INTO notifications_log (child_id, event_type, title, body, created_at)
       VALUES (?, ?, ?, ?, ?)`
    );
    const baseTs = Date.now();
    for (let i = 0; i < 14; i += 1) {
      insertNotif.run(
        i % 2 === 0 ? jiwoo.id : junwoo.id,
        'praise_checked',
        `알림 #${i + 1}`,
        '테스트 페이징',
        baseTs + i * 100
      );
    }

    const page1 = await api('/api/parent/notifications?page=1&limit=10', { cookie: parentCookie });
    assert.equal(page1.status, 200);
    assert.equal(page1.json.page, 1);
    assert.equal(page1.json.limit, 10);
    assert.equal(page1.json.rows.length, 10);
    assert.ok(page1.json.total >= 14);
    assert.ok(page1.json.total_pages >= 2);

    const page2 = await api('/api/parent/notifications?page=2&limit=10', { cookie: parentCookie });
    assert.equal(page2.status, 200);
    assert.equal(page2.json.page, 2);
    assert.ok(page2.json.rows.length >= 4);
    assert.notEqual(page1.json.rows[0].id, page2.json.rows[0].id);

    const jiwooOnly = await api(`/api/parent/notifications?page=1&limit=10&child_id=${jiwoo.id}`, {
      cookie: parentCookie,
    });
    assert.equal(jiwooOnly.status, 200);
    for (const row of jiwooOnly.json.rows) {
      assert.ok(row.child_id === null || row.child_id === jiwoo.id);
    }

    const overview = await api('/api/parent/overview', { cookie: parentCookie });
    assert.equal(overview.status, 200);
    assert.ok(overview.json.notifications_paged);
    assert.equal(overview.json.notifications_paged.limit, 10);
    assert.equal(overview.json.notifications_paged.rows.length, 10);
  });

  test('serves 6-week from/to praise calendar summaries for parent, child, and tablet and serves new ES modules', async () => {
    const parentCal = await api(
      `/api/parent/praise/calendar?from=2026-11-30&to=2027-01-10&child_id=${jiwoo.id}`,
      { cookie: parentCookie }
    );
    assert.equal(parentCal.status, 200);
    assert.equal(parentCal.json.from, '2026-11-30');
    assert.equal(parentCal.json.to, '2027-01-10');
    assert.ok(Array.isArray(parentCal.json.days));
    const dec27 = parentCal.json.days.find((d) => d.check_date === '2026-12-27');
    assert.ok(dec27);
    assert.ok(Number(dec27.total_count) >= 1);

    const childCal = await api(
      `/api/child/${jiwoo.access_token}/praise/calendar?from=2026-11-30&to=2027-01-10`
    );
    assert.equal(childCal.status, 200);
    assert.ok(Array.isArray(childCal.json.days));
    assert.ok(childCal.json.days.some((d) => d.check_date === '2026-12-27'));

    const childState = await api(`/api/child/${jiwoo.access_token}/praise/state?date=2026-12-27`);
    assert.equal(childState.status, 200);
    assert.ok(Array.isArray(childState.json.calendar_days));

    for (const modPath of ['/src/views/weeklyCalendar.js', '/src/utils/brothTimer.js']) {
      const modRes = await fetch(`${baseUrl}${modPath}`);
      assert.equal(modRes.status, 200);
      assert.ok((modRes.headers.get('content-type') || '').includes('javascript'));
    }
  });

  test('serves timer records calendar (/api/parent/records/calendar) with KST day color aggregations and week_label', async () => {
    const startNormal = Date.parse('2026-12-26T10:00:00+09:00'); // Sat KST
    const startOver = Date.parse('2026-12-27T11:00:00+09:00'); // Sun KST
    const adjTs = Date.parse('2026-12-25T09:00:00+09:00'); // Fri KST

    dbMod.db.prepare(
      `INSERT INTO sessions (child_id, week_start, category, planned_minutes, planned_detail, started_at, planned_end_at, ended_at, duration_seconds, status)
       VALUES (?, '2026-12-21', 'game', 30, '정상 테스트', ?, ?, ?, 1500, 'completed')`
    ).run(jiwoo.id, startNormal, startNormal + 1800_000, startNormal + 1500_000);
    dbMod.db.prepare(
      `INSERT INTO sessions (child_id, week_start, category, planned_minutes, planned_detail, started_at, planned_end_at, ended_at, duration_seconds, status)
       VALUES (?, '2026-12-21', 'media', 20, '초과 테스트', ?, ?, ?, 1800, 'completed')`
    ).run(jiwoo.id, startOver, startOver + 1200_000, startOver + 1800_000);
    dbMod.db.prepare(
      `INSERT INTO adjustments (child_id, week_start, kind, delta_minutes, reason, created_by, created_at)
       VALUES (?, '2026-12-21', 'manual', 15, '칭찬 시간', '아빠', ?)`
    ).run(jiwoo.id, adjTs);
    dbMod.ensureWeekLedger(jiwoo.id, '2026-12-21', adjTs);

    const cal = await api(
      `/api/parent/records/calendar?from=2026-11-30&to=2027-01-10&child_id=${jiwoo.id}`,
      { cookie: parentCookie }
    );
    assert.equal(cal.status, 200);
    const sat = cal.json.days.find((d) => d.check_date === '2026-12-26');
    const sun = cal.json.days.find((d) => d.check_date === '2026-12-27');
    const fri = cal.json.days.find((d) => d.check_date === '2026-12-25');
    assert.ok(sat && sat.normal_count >= 1 && sat.overtime_count === 0);
    assert.ok(sun && sun.overtime_count >= 1);
    assert.ok(fri && fri.adjust_count >= 1 && fri.settled_count === fri.adjust_count);
    assert.ok(cal.json.sessions.length >= 2);

    const wk = await api(`/api/parent/children/${jiwoo.id}/week/2026-12-21`, { cookie: parentCookie });
    assert.equal(wk.status, 200);
    assert.equal(wk.json.exists, true);
    assert.ok(typeof wk.json.week_label === 'string' && wk.json.week_label.includes('12/21'));
  });
});

describe('Parent direct praise checks (auto-approve, bonus/penalty toggle, delete) & Excel dedupe/archive', () => {
  test('parent can directly mark achieved/missed on confirm-required bonus-only or penalty-only items and delete them', async () => {
    const bonusOnlyRes = await api('/api/parent/praise/items', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        title: '발씻기 테스트',
        child_id: junwoo.id,
        bonus_amount: 500,
        penalty_amount: 0,
        cycle: 'daily',
        start_date: '2026-12-01',
        requires_parent_confirm: true,
      },
    });
    assert.equal(bonusOnlyRes.status, 201);
    const bonusOnlyId = bonusOnlyRes.json.item.id;

    // Parent marks achieved -> confirm_status must be 'approved' (not 'pending')
    const pAch = await api('/api/parent/praise/checks', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: junwoo.id, item_id: bonusOnlyId, check_date: '2026-12-28', result: 'achieved' },
    });
    assert.equal(pAch.status, 201);
    assert.equal(pAch.json.check.confirm_status, 'approved');
    assert.equal(pAch.json.check.confirmed_by, '아빠');
    assert.equal(pAch.json.check.money_status, 'unsettled');

    // Parent switches bonus-only item to missed (0 won penalty) -> allowed with money_status 'none'
    const pMiss = await api('/api/parent/praise/checks', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: junwoo.id, item_id: bonusOnlyId, check_date: '2026-12-28', result: 'missed' },
    });
    assert.equal(pMiss.status, 201);
    assert.equal(pMiss.json.check.result, 'missed');
    assert.equal(pMiss.json.check.confirm_status, 'approved');
    assert.equal(pMiss.json.check.money_status, 'none');

    // Child still cannot mark missed on bonus-only item
    const childMiss = await api(`/api/child/${junwoo.access_token}/praise/checks`, {
      method: 'POST',
      body: { item_id: bonusOnlyId, check_date: '2026-12-26', result: 'missed' },
    });
    assert.equal(childMiss.status, 400);

    // Parent can delete unlocked check record
    const delRes = await api(`/api/parent/praise/checks/${pMiss.json.check.id}`, {
      method: 'DELETE',
      cookie: parentCookie,
    });
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.ok, true);
    assert.equal(delRes.json.child_id, junwoo.id);

    // Parent marks a child-submitted pending check directly -> clears pending state
    const childAch = await api(`/api/child/${junwoo.access_token}/praise/checks`, {
      method: 'POST',
      body: { item_id: bonusOnlyId, check_date: '2026-12-28', result: 'achieved' },
    });
    assert.equal(childAch.status, 201);
    assert.equal(childAch.json.check.confirm_status, 'pending');

    const parentOverride = await api('/api/parent/praise/checks', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: junwoo.id, item_id: bonusOnlyId, check_date: '2026-12-28', result: 'achieved' },
    });
    assert.equal(parentOverride.status, 201);
    assert.equal(parentOverride.json.check.confirm_status, 'approved');
    assert.equal(parentOverride.json.check.confirmed_by, '아빠');
  });

  test('Excel import auto-matches ID-less duplicate rows, stays idempotent on commit, and archives omitted active items', async () => {
    const firstCommit = await api('/api/parent/praise/items/import/commit', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        rows: [
          {
            row_num: 2,
            mode: 'create',
            payload: {
              child_id: junwoo.id,
              title: '발씻기 중복방지',
              category: '일상',
              bonus_amount: 500,
              bonus_minutes: 0,
              penalty_amount: 0,
              penalty_minutes: 0,
              cycle: 'daily',
              start_date: '2026-12-28',
              requires_parent_confirm: 1,
              is_active: 1,
            },
          },
        ],
      },
    });
    assert.equal(firstCommit.status, 200);
    assert.equal(firstCommit.json.created, 1);

    // Committing exact same 'create' row again skips instead of duplicating
    const repeatCommit = await api('/api/parent/praise/items/import/commit', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        rows: [
          {
            row_num: 2,
            mode: 'create',
            payload: {
              child_id: junwoo.id,
              title: '발씻기 중복방지',
              category: '일상',
              bonus_amount: 500,
              bonus_minutes: 0,
              penalty_amount: 0,
              penalty_minutes: 0,
              cycle: 'daily',
              start_date: '2026-12-28',
              requires_parent_confirm: 1,
              is_active: 1,
            },
          },
        ],
      },
    });
    assert.equal(repeatCommit.status, 200);
    assert.equal(repeatCommit.json.created, 0);
    assert.equal(repeatCommit.json.skipped, 1);

    // Committing modified ID-less row updates existing item instead of duplicating
    const updCommit = await api('/api/parent/praise/items/import/commit', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        rows: [
          {
            row_num: 2,
            mode: 'create',
            payload: {
              child_id: junwoo.id,
              title: '  발씻기  중복방지 ',
              category: '일상',
              bonus_amount: 1000,
              bonus_minutes: 0,
              penalty_amount: 0,
              penalty_minutes: 0,
              cycle: 'daily',
              start_date: '2026-12-28',
              requires_parent_confirm: 1,
              is_active: 1,
            },
          },
        ],
      },
    });
    assert.equal(updCommit.status, 200);
    assert.equal(updCommit.json.created, 0);
    assert.equal(updCommit.json.updated, 1);

    const matches = praiseMod
      .getAllPraiseItems({ includeInactive: true })
      .filter((it) => it.child_id === junwoo.id && it.title === '발씻기 중복방지');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].bonus_amount, 1000);

    // Export current xlsx, drop ID on one row AND delete another row in XML -> preview auto-matches and marks omitted row as archive
    const fullXlsx = await excelMod.exportPraiseItemsXlsx();
    const previewFull = await excelMod.parseAndPreviewPraiseXlsx(fullXlsx);
    assert.equal(previewFull.summary.archive_count, 0);
    assert.equal(previewFull.summary.error_count, 0);

    // Simulate deleting rows via archive mode commit: omit target item
    const archPreviewRow = {
      row_num: null,
      mode: 'archive',
      selected: true,
      payload: { id: matches[0].id },
    };
    const unselectedRow = {
      row_num: null,
      mode: 'archive',
      selected: false,
      payload: { id: praiseMod.getAllPraiseItems({ includeInactive: false }).find((it) => it.id !== matches[0].id).id },
    };
    const archRes = await api('/api/parent/praise/items/import/commit', {
      method: 'POST',
      cookie: parentCookie,
      body: { rows: [archPreviewRow, unselectedRow] },
    });
    assert.equal(archRes.status, 200);
    assert.equal(archRes.json.archived, 1);
    assert.equal(archRes.json.skipped, 1);
    assert.equal(praiseMod.getPraiseItemById(matches[0].id).is_active, 0);
    assert.equal(praiseMod.getPraiseItemById(unselectedRow.payload.id).is_active, 1);
  });

  test('enforces weekly (1/week) and monthly (1/month) achievement limits, frees quota on reject/delete, and keeps once repeatable', async () => {
    const wkItem = praiseMod.createPraiseItem(
      {
        child_id: jiwoo.id,
        title: '주간 독서 1권',
        cycle: 'weekly',
        bonus_amount: 1000,
        penalty_amount: 500,
        start_date: '2026-12-01',
        requires_parent_confirm: false,
      },
      '아빠'
    );
    const moItem = praiseMod.createPraiseItem(
      {
        child_id: jiwoo.id,
        title: '월간 대청소',
        cycle: 'monthly',
        bonus_amount: 3000,
        start_date: '2026-12-01',
        requires_parent_confirm: true,
      },
      '아빠'
    );
    const onceItem = praiseMod.createPraiseItem(
      {
        child_id: jiwoo.id,
        title: '수시 심부름',
        cycle: 'once',
        bonus_amount: 500,
        start_date: '2026-12-01',
        requires_parent_confirm: false,
      },
      '아빠'
    );

    // Weekly: miss on Mon allowed, achieve on Tue allowed, duplicate achieve on Wed blocked (409), miss on Thu still allowed
    praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: wkItem.id,
      checkDate: '2026-12-21', // Mon
      result: 'missed',
      actorRole: 'parent',
      actorName: '아빠',
    });
    const tueCk = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: wkItem.id,
      checkDate: '2026-12-22', // Tue
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });
    assert.throws(
      () =>
        praiseMod.upsertPraiseCheck({
          childId: jiwoo.id,
          itemId: wkItem.id,
          checkDate: '2026-12-23', // Wed same week
          result: 'achieved',
          actorRole: 'child',
          actorName: jiwoo.name,
        }),
      (err) => err.status === 409 && err.message.includes('이번 주')
    );

    // Child state exposes period_completed_check on Wed for weekly item
    const wedState = praiseMod.buildChildPraiseState(jiwoo.id, '2026-12-23');
    const wkEntry = wedState.items.find((it) => it.id === wkItem.id);
    assert.equal(wkEntry.period_completed_check?.check_date, '2026-12-22');

    // Next week (Mon 2026-12-28) is unlocked
    const nextWkCk = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: wkItem.id,
      checkDate: '2026-12-28',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });
    assert.equal(nextWkCk.result, 'achieved');

    // Deleting Tue check unlocks Wed in the same week
    praiseMod.deletePraiseCheck({ checkId: tueCk.id, actorRole: 'parent', actorName: '아빠' });
    const wedCk = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: wkItem.id,
      checkDate: '2026-12-23',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });
    assert.equal(wedCk.check_date, '2026-12-23');

    // Monthly: pending on 12/05 blocks 12/20; rejecting 12/05 unlocks 12/20; next month 01/05 allowed
    const moCk1 = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: moItem.id,
      checkDate: '2026-12-05',
      result: 'achieved',
      actorRole: 'child',
      actorName: jiwoo.name,
    });
    assert.throws(
      () =>
        praiseMod.upsertPraiseCheck({
          childId: jiwoo.id,
          itemId: moItem.id,
          checkDate: '2026-12-20',
          result: 'achieved',
          actorRole: 'parent',
          actorName: '아빠',
        }),
      (err) => err.status === 409 && err.message.includes('이번 달')
    );
    await praiseMod.reviewPraiseCheck({
      checkId: moCk1.id,
      decision: 'reject',
      note: '정리 덜 됨',
      actorName: '아빠',
    });
    const moCk2 = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: moItem.id,
      checkDate: '2026-12-20',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });
    assert.equal(moCk2.result, 'achieved');
    const moNextCk = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: moItem.id,
      checkDate: '2027-01-05',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });
    assert.equal(moNextCk.check_date, '2027-01-05');

    // Once (수시) stays repeatable across different days
    const o1 = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: onceItem.id,
      checkDate: '2026-12-22',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });
    const o2 = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: onceItem.id,
      checkDate: '2026-12-23',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });
    assert.notEqual(o1.id, o2.id);

    // Parent summary card renders compact dual-child totals without per-child tabs
    const parentPraiseJs = fs.readFileSync(path.join(process.cwd(), 'src', 'views', 'parentPraiseView.js'), 'utf8');
    assert.ok(parentPraiseJs.includes('praise-child-sum-totals'));
    assert.ok(parentPraiseJs.includes('praise-child-sum-total-card'));
    assert.ok(!parentPraiseJs.includes("actionName: 'pp-sum-child'"));
  });

  test('supports configurable weekly (2/3+) and monthly target_count quotas, validation, requests, and Excel round-trip', async () => {
    // Validation errors
    assert.throws(
      () => praiseMod.createPraiseItem({ child_id: jiwoo.id, title: '주8회불가', cycle: 'weekly', target_count: 8, bonus_amount: 500, start_date: '2026-12-01' }, '아빠'),
      (err) => err.status === 400
    );
    assert.throws(
      () => praiseMod.createPraiseItem({ child_id: jiwoo.id, title: '월32회불가', cycle: 'monthly', target_count: 32, bonus_amount: 500, start_date: '2026-12-01' }, '아빠'),
      (err) => err.status === 400
    );
    assert.throws(
      () => praiseMod.createPraiseItem({ child_id: jiwoo.id, title: '0회불가', cycle: 'weekly', target_count: 0, bonus_amount: 500, start_date: '2026-12-01' }, '아빠'),
      (err) => err.status === 400
    );

    // Weekly target_count = 2
    const wk2 = praiseMod.createPraiseItem(
      { child_id: jiwoo.id, title: '줄넘기 연습', cycle: 'weekly', target_count: 2, bonus_amount: 1000, start_date: '2026-12-01' },
      '아빠'
    );
    assert.equal(wk2.target_count, 2);

    const w1 = praiseMod.upsertPraiseCheck({ childId: jiwoo.id, itemId: wk2.id, checkDate: '2026-12-21', result: 'achieved', actorRole: 'parent', actorName: '아빠' });
    // After 1/2, Tuesday is still open (period_completed_check === null)
    const tueOpen = praiseMod.buildChildPraiseState(jiwoo.id, '2026-12-22').items.find((it) => it.id === wk2.id);
    assert.equal(tueOpen.week_achieved_count, 1);
    assert.equal(tueOpen.target_count, 2);
    assert.equal(tueOpen.period_completed_check, null);

    // 2/2 allowed on Tuesday
    const w2 = praiseMod.upsertPraiseCheck({ childId: jiwoo.id, itemId: wk2.id, checkDate: '2026-12-22', result: 'achieved', actorRole: 'parent', actorName: '아빠' });
    assert.equal(w2.result, 'achieved');

    // 3/2 blocked on Wednesday with 409, and period_completed_check is populated
    const wedClosed = praiseMod.buildChildPraiseState(jiwoo.id, '2026-12-23').items.find((it) => it.id === wk2.id);
    assert.equal(wedClosed.week_achieved_count, 2);
    assert.ok(wedClosed.period_completed_check);
    assert.throws(
      () => praiseMod.upsertPraiseCheck({ childId: jiwoo.id, itemId: wk2.id, checkDate: '2026-12-23', result: 'achieved', actorRole: 'child', actorName: jiwoo.name }),
      (err) => err.status === 409 && err.message.includes('2회')
    );

    // Deleting Monday check frees one slot -> Wednesday succeeds
    praiseMod.deletePraiseCheck({ checkId: w1.id, actorRole: 'parent', actorName: '아빠' });
    const w3 = praiseMod.upsertPraiseCheck({ childId: jiwoo.id, itemId: wk2.id, checkDate: '2026-12-23', result: 'achieved', actorRole: 'parent', actorName: '아빠' });
    assert.equal(w3.check_date, '2026-12-23');

    // Monthly target_count = 3
    const mo3 = praiseMod.createPraiseItem(
      { child_id: jiwoo.id, title: '도서관 가기', cycle: 'monthly', target_count: 3, bonus_amount: 1500, start_date: '2026-12-01' },
      '아빠'
    );
    assert.equal(mo3.target_count, 3);
    praiseMod.upsertPraiseCheck({ childId: jiwoo.id, itemId: mo3.id, checkDate: '2026-12-02', result: 'achieved', actorRole: 'parent', actorName: '아빠' });
    praiseMod.upsertPraiseCheck({ childId: jiwoo.id, itemId: mo3.id, checkDate: '2026-12-10', result: 'achieved', actorRole: 'parent', actorName: '아빠' });
    praiseMod.upsertPraiseCheck({ childId: jiwoo.id, itemId: mo3.id, checkDate: '2026-12-18', result: 'achieved', actorRole: 'parent', actorName: '아빠' });
    assert.throws(
      () => praiseMod.upsertPraiseCheck({ childId: jiwoo.id, itemId: mo3.id, checkDate: '2026-12-25', result: 'achieved', actorRole: 'parent', actorName: '아빠' }),
      (err) => err.status === 409 && err.message.includes('3회')
    );

    // Child item request with target_count = 2 -> approved into praise_items.target_count = 2
    const req = await praiseMod.createItemRequest({
      child: jiwoo,
      body: { title: '영어책 읽기', cycle: 'weekly', target_count: 2, bonus_amount: 500 },
    });
    assert.equal(req.proposed_target_count, 2);
    const { item: approvedItem } = await praiseMod.reviewItemRequest({
      requestId: req.id,
      decision: 'approve',
      actorName: '엄마',
    });
    assert.equal(approvedItem.cycle, 'weekly');
    assert.equal(approvedItem.target_count, 2);

    // Excel export/import round-trip preserves target_count = 2 / 3
    const buf = await excelMod.exportPraiseItemsXlsx();
    const preview = await excelMod.parseAndPreviewPraiseXlsx(buf);
    const wkRow = preview.rows.find((r) => r.payload.title === '줄넘기 연습');
    const moRow = preview.rows.find((r) => r.payload.title === '도서관 가기');
    assert.equal(wkRow?.payload.target_count, 2);
    assert.equal(moRow?.payload.target_count, 3);
    assert.equal(preview.summary.error_count, 0);
  });

  test('regular allowance scheduler auto-approves checks, creates settlement request, and parent can settle anytime', async () => {
    const preUnsettled = dbMod.db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN result = 'achieved' THEN snapshot_bonus_amount ELSE -snapshot_penalty_amount END), 0) AS s
         FROM praise_checks
         WHERE child_id = ? AND money_status = 'unsettled' AND confirm_status IN ('auto_approved', 'approved')`
      )
      .get(junwoo.id).s;

    // 1. Add a confirm-required check for junwoo on Tuesday morning (outside child settlement window!)
    const item = praiseMod.createPraiseItem(
      {
        child_id: junwoo.id,
        title: '자동정산 테스트 항목',
        cycle: 'daily',
        bonus_amount: 1000,
        start_date: '2026-12-01',
        requires_parent_confirm: true,
      },
      '아빠'
    );
    const ck = praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: item.id,
      checkDate: '2026-12-29',
      result: 'achieved',
      actorRole: 'child',
      actorName: junwoo.name,
    });
    assert.equal(ck.confirm_status, 'pending');

    // 2. Schedule a weekly rule firing Tuesday 09:00 KST -> run at Tuesday 10:00 KST
    const tueRule = praiseMod.createAllowanceRule(
      {
        child_id: junwoo.id,
        title: '화요 테스트 용돈',
        amount: 3000,
        cycle: 'weekly',
        pay_day: 2, // Tuesday
        pay_time_hhmm: '09:00',
        start_date: '2026-12-01',
      },
      '아빠'
    );
    const tue10 = Date.parse('2026-12-29T10:00:00+09:00');
    const gen = await praiseMod.runRegularAllowanceScheduler(tue10);
    assert.ok(gen.some((e) => e.linked_rule_id === tueRule.id));

    // Pending check must now be auto-approved & rolled into a requested money_settlement
    const ckAfter = dbMod.db.prepare('SELECT confirm_status, money_status FROM praise_checks WHERE id = ?').get(ck.id);
    assert.equal(ckAfter.confirm_status, 'approved');
    assert.equal(ckAfter.money_status, 'requested');

    const inbox = praiseMod.getParentPraiseInbox();
    assert.ok(inbox.summary.regular_allowances >= 1);
    assert.ok(inbox.pending_regular_entries.some((e) => e.linked_rule_id === tueRule.id));
    const autoSettle = inbox.money_settlements.find((s) => s.child_id === junwoo.id && s.source_device === 'scheduler');
    assert.ok(autoSettle);
    assert.equal(autoSettle.net_amount, Number(preUnsettled || 0) + 1000);
    assert.ok(autoSettle.pending_regular_amount >= 3000);

    // 3. Parent approves settlement + settles pending regular allowance in one call (on Tuesday!)
    const revRes = await api(`/api/parent/praise/settlements/${autoSettle.id}/review`, {
      method: 'POST',
      cookie: parentCookie,
      body: { decision: 'approve', settle_pending_regular: true },
    });
    assert.equal(revRes.status, 200);
    assert.ok(revRes.json.settled_regular_count >= 1);

    // 4. Parent anytime manual settle-now on a weekday (Wednesday) with a new pending check
    const ck2 = praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: item.id,
      checkDate: '2026-12-30',
      result: 'achieved',
      actorRole: 'child',
      actorName: junwoo.name,
    });
    assert.equal(ck2.confirm_status, 'pending');
    const execRes = await api('/api/parent/praise/settlements/execute', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: junwoo.id, settle_now: true },
    });
    assert.equal(execRes.status, 200);
    assert.equal(execRes.json.approved_count, 1);
    assert.equal(execRes.json.settled_settlements.length, 1);
    assert.equal(execRes.json.settled_settlements[0].net_amount, 1000);
  });

  test('supports settlement undo (reverting checks + linked regular entry), standalone regular unsettle, ledger delete cascade, and missed weekly pay-day catch-up', async () => {
    // 1. Missed weekly pay-day catch-up + unified 0-item auto-settlement request (0 praise checks!)
    const catchRule = praiseMod.createAllowanceRule(
      {
        child_id: jiwoo.id,
        title: '지우 월요 용돈',
        amount: 3000,
        cycle: 'weekly',
        pay_day: 1, // Monday
        pay_time_hhmm: '09:00',
        start_date: '2026-12-29', // Created Tuesday, Monday already passed this week!
      },
      '아빠'
    );
    const tue11 = Date.parse('2026-12-29T11:00:00+09:00');
    const preUnsettledJiwoo = dbMod.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM praise_checks
         WHERE child_id = ? AND money_status = 'unsettled' AND confirm_status IN ('auto_approved', 'approved')`
      )
      .get(jiwoo.id).cnt;
    // Only test standalone 0-item path if no stray unsettled checks exist
    const genCatch = await praiseMod.runRegularAllowanceScheduler(tue11);
    const createdReg = genCatch.find((e) => e.linked_rule_id === catchRule.id);
    assert.ok(createdReg, 'Missed Monday allowance should catch up on Tuesday');
    assert.equal(createdReg.amount, 3000);
    assert.equal(createdReg.settlement_status, 'pending');

    const inboxBefore = praiseMod.getParentPraiseInbox();
    const jiwooSettle = inboxBefore.money_settlements.find((s) => s.child_id === jiwoo.id && s.source_device === 'scheduler');
    assert.ok(jiwooSettle, 'Unified auto-settlement request must be created even for standalone regular allowance');
    if (preUnsettledJiwoo === 0) {
      assert.equal(jiwooSettle.item_count, 0);
      assert.equal(jiwooSettle.net_amount, 0);
    }
    assert.ok(jiwooSettle.pending_regular_amount >= 3000);

    // 2. Approve unified settlement including regular allowance
    const approveRes = await api(`/api/parent/praise/settlements/${jiwooSettle.id}/review`, {
      method: 'POST',
      cookie: parentCookie,
      body: { decision: 'approve', settle_pending_regular: true },
    });
    assert.equal(approveRes.status, 200);
    assert.ok(approveRes.json.settled_regular_count >= 1);
    const afterSettleReg = dbMod.db.prepare('SELECT settlement_status FROM allowance_entries WHERE id = ?').get(createdReg.id);
    assert.equal(afterSettleReg.settlement_status, 'settled');

    // 3. Undo the completed settlement -> restores both linked regular entry and any praise checks!
    const undoRes = await api(`/api/parent/praise/settlements/${jiwooSettle.id}/undo`, {
      method: 'POST',
      cookie: parentCookie,
      body: { reason: '테스트 되돌리기' },
    });
    assert.equal(undoRes.status, 200);
    assert.equal(undoRes.json.settlement.status, 'cancelled');
    assert.ok(undoRes.json.reverted_regular_count >= 1);
    const afterUndoReg = dbMod.db.prepare('SELECT settlement_status FROM allowance_entries WHERE id = ?').get(createdReg.id);
    assert.equal(afterUndoReg.settlement_status, 'pending');

    // 4. Direct regular settle -> unsettle cycle
    const sRes = await api(`/api/parent/allowance/entries/${createdReg.id}/settle`, { method: 'POST', cookie: parentCookie, body: {} });
    assert.equal(sRes.status, 200);
    assert.equal(sRes.json.entry.settlement_status, 'settled');
    const uRes = await api(`/api/parent/allowance/entries/${createdReg.id}/unsettle`, { method: 'POST', cookie: parentCookie, body: {} });
    assert.equal(uRes.status, 200);
    assert.equal(uRes.json.entry.settlement_status, 'pending');

    // 5. Deleting a settlement-linked praise allowance entry reverts the settlement & unlocks checks
    const pItem = praiseMod.createPraiseItem(
      { child_id: junwoo.id, title: '삭제연동 테스트', cycle: 'daily', bonus_amount: 700, start_date: '2026-12-01' },
      '아빠'
    );
    const pChk = praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: pItem.id,
      checkDate: '2026-12-29',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });
    const exRes = await api('/api/parent/praise/settlements/execute', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: junwoo.id, settle_now: true },
    });
    assert.equal(exRes.status, 200);
    const linkedSid = exRes.json.settled_settlements[0].id;
    const entryId = exRes.json.settled_settlements[0].linked_allowance_entry_id;
    assert.ok(entryId);
    const delRes = await api(`/api/parent/allowance/entries/${entryId}`, { method: 'DELETE', cookie: parentCookie });
    assert.equal(delRes.status, 200);
    const chkUnlocked = dbMod.db.prepare('SELECT money_status, money_settlement_id FROM praise_checks WHERE id = ?').get(pChk.id);
    assert.equal(chkUnlocked.money_status, 'unsettled');
    assert.equal(chkUnlocked.money_settlement_id, null);
    const sidRow = dbMod.db.prepare('SELECT status FROM money_settlements WHERE id = ?').get(linkedSid);
    assert.equal(sidRow.status, 'cancelled');
  });

  test('promotes untouched existing current-week pending regular allowance on boot without resurrecting cancelled settlements', async () => {
    const tue09 = Date.parse('2026-12-29T09:00:00+09:00');
    const tue22 = Date.parse('2026-12-29T22:30:00+09:00');
    const legacyRule = praiseMod.createAllowanceRule(
      {
        child_id: jiwoo.id,
        title: '기존 v1.8 정기 용돈',
        amount: 3000,
        cycle: 'weekly',
        pay_day: 2,
        pay_time_hhmm: '09:00',
        start_date: '2026-12-01',
      },
      '아빠'
    );
    // Clear prior test state for jiwoo to simulate pre-v1.9 untouched pending regular row
    dbMod.db.prepare('UPDATE allowance_rules SET is_active = 0 WHERE child_id = ?').run(jiwoo.id);
    dbMod.db.prepare('DELETE FROM money_settlements WHERE child_id = ?').run(jiwoo.id);
    dbMod.db.prepare("DELETE FROM allowance_entries WHERE child_id = ? AND entry_type = 'regular'").run(jiwoo.id);
    dbMod.db
      .prepare(
        `INSERT INTO allowance_entries
         (child_id, entry_type, category, title, source_person, amount, entry_date,
          settlement_status, linked_rule_id, linked_key, memo,
          created_by_role, created_by_name, created_at, updated_at)
         VALUES (?, 'regular', '정기용돈', '기존 용돈', '스케줄러 자동', 3000, '2026-12-29',
                 'pending', ?, 'w:2026-12-28', 'v1.8 생성분', 'system', '스케줄러', ?, ?)`
      )
      .run(jiwoo.id, legacyRule.id, tue09, tue09);

    // Default 10s tick must NOT promote existing entries
    await praiseMod.runRegularAllowanceScheduler(tue22);
    const openBeforeBoot = dbMod.db
      .prepare("SELECT * FROM money_settlements WHERE child_id = ? AND status = 'requested'")
      .all(jiwoo.id);
    assert.equal(openBeforeBoot.length, 0);

    // Boot call promotes untouched current-week pending regular allowance into unified auto-settlement request
    await praiseMod.runRegularAllowanceScheduler(tue22, null, { promoteExistingPending: true });
    const openAfterBoot = dbMod.db
      .prepare("SELECT * FROM money_settlements WHERE child_id = ? AND status = 'requested'")
      .all(jiwoo.id);
    assert.equal(openAfterBoot.length, 1);
    assert.equal(openAfterBoot[0].source_device, 'scheduler');

    // Approve + undo -> subsequent reboot must NOT resurrect the cancelled settlement!
    await praiseMod.reviewMoneySettlement({
      settlementId: openAfterBoot[0].id,
      decision: 'approve',
      settlePendingRegular: true,
      actorName: '아빠',
      nowMs: tue22 + 1000,
    });
    praiseMod.undoMoneySettlement({
      settlementId: openAfterBoot[0].id,
      actorName: '아빠',
      reason: '재부팅 복원 방지 테스트',
      nowMs: tue22 + 2000,
    });

    await praiseMod.runRegularAllowanceScheduler(tue22 + 5000, null, { promoteExistingPending: true });
    const openAfterReboot = dbMod.db
      .prepare("SELECT * FROM money_settlements WHERE child_id = ? AND status = 'requested'")
      .all(jiwoo.id);
    assert.equal(openAfterReboot.length, 0);
  });
});

describe('Toss multi-account, unified money+time settlement, weekly auto-request scheduler, and QR generator', () => {
  test('supports multiple child bank accounts (Youth Card + Kids Account) with default switching and validation', async () => {
    const c1 = await api('/api/parent/praise/bank-accounts', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        child_id: jiwoo.id,
        account_type: 'youth_card',
        label: '유스카드',
        bank_name: '하나은행',
        account_number: '123-456789-01234',
      },
    });
    assert.equal(c1.status, 201);
    assert.equal(c1.json.account.is_default, true);
    assert.equal(c1.json.account.label, '유스카드');

    const c2 = await api('/api/parent/praise/bank-accounts', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        child_id: jiwoo.id,
        account_type: 'kids_account',
        label: '아이통장',
        bank_name: '토스뱅크',
        account_number: '1000-1234-5678',
        is_default: true,
      },
    });
    assert.equal(c2.status, 201);
    assert.equal(c2.json.account.is_default, true);

    const listRes = await api(`/api/parent/praise/bank-accounts?child_id=${jiwoo.id}`, {
      cookie: parentCookie,
    });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.accounts.length, 2);
    assert.equal(listRes.json.accounts[0].id, c2.json.account.id);
    assert.equal(listRes.json.accounts[0].is_default, true);
    assert.equal(listRes.json.accounts[1].is_default, false);

    // Invalid short account number rejected
    const badRes = await api('/api/parent/praise/bank-accounts', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        child_id: jiwoo.id,
        account_type: 'other',
        bank_name: '신한은행',
        account_number: '123',
      },
    });
    assert.equal(badRes.status, 400);

    // Delete default promotes remaining account to default
    const delRes = await api(`/api/parent/praise/bank-accounts/${c2.json.account.id}`, {
      method: 'DELETE',
      cookie: parentCookie,
    });
    assert.equal(delRes.status, 200);
    const afterDel = listRes.json.accounts.length;
    assert.equal(afterDel, 2);
    const remRes = await api(`/api/parent/praise/bank-accounts?child_id=${jiwoo.id}`, {
      cookie: parentCookie,
    });
    assert.equal(remRes.json.accounts.length, 1);
    assert.equal(remRes.json.accounts[0].id, c1.json.account.id);
    assert.equal(remRes.json.accounts[0].is_default, true);

    // Inbox & allowance responses include bank_accounts
    const inboxRes = await api('/api/parent/praise/inbox', { cookie: parentCookie });
    assert.equal(inboxRes.status, 200);
    assert.ok(inboxRes.json.bank_accounts.some((a) => a.id === c1.json.account.id));
  });

  test('unified settlement applies money and deducts/adds praise-penalty time in game/media ledger, and undo reverts both', async () => {
    // Clear prior unsettled checks for junwoo to keep balance assertion exact
    dbMod.db.prepare('DELETE FROM praise_checks WHERE child_id = ?').run(junwoo.id);
    dbMod.db.prepare('DELETE FROM money_settlements WHERE child_id = ?').run(junwoo.id);
    dbMod.db.prepare('DELETE FROM time_requests WHERE child_id = ?').run(junwoo.id);
    dbMod.db.prepare("DELETE FROM allowance_entries WHERE child_id = ? AND entry_type = 'regular' AND settlement_status = 'pending'").run(junwoo.id);

    const itemMoneyTime = praiseMod.createPraiseItem(
      {
        child_id: junwoo.id,
        title: '숙제 완료 (금액+시간)',
        cycle: 'daily',
        bonus_amount: 1000,
        penalty_amount: 500,
        bonus_minutes: 10,
        penalty_minutes: 30,
        requires_parent_confirm: true,
        start_date: '2026-12-01',
      },
      '아빠'
    );

    const nowMs = Date.now();
    const curWeek = timeMod.getWeekStart(nowMs);
    const balBefore = dbMod.computeWeekBalance(junwoo.id, curWeek, nowMs).totalAllowedMinutes;

    // 1 achieved (+1000w, +10m) and 1 missed (-500w, -30m) => net +500w, -20m
    praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: itemMoneyTime.id,
      checkDate: '2026-12-28',
      result: 'achieved',
      actorRole: 'child',
      actorName: junwoo.name,
    });
    praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: itemMoneyTime.id,
      checkDate: '2026-12-29',
      result: 'missed',
      actorRole: 'child',
      actorName: junwoo.name,
    });

    const inboxPreview = praiseMod.getParentPraiseInbox();
    const cand = inboxPreview.manual_settle_candidates.find((c) => c.child_id === junwoo.id);
    assert.ok(cand);
    assert.equal(cand.pending_check_money_net, 500);
    assert.equal(cand.pending_check_time_net, -20);

    // Execute unified settlement (money + time applied to current week)
    const execRes = await api('/api/parent/praise/settlements/execute', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        child_id: junwoo.id,
        settle_now: true,
        include_time: true,
        time_target_week: 'current',
      },
    });
    assert.equal(execRes.status, 200);
    assert.equal(execRes.json.settled_settlements.length, 1);
    assert.equal(execRes.json.settled_settlements[0].net_amount, 500);
    assert.equal(execRes.json.settled_time_requests.length, 1);
    assert.equal(execRes.json.applied_time_minutes, -20);

    const balAfter = dbMod.computeWeekBalance(junwoo.id, curWeek, nowMs).totalAllowedMinutes;
    assert.equal(balAfter, balBefore - 20, 'Penalty net -20m must be deducted from game/media weekly balance');

    // Undo settlement must revert both money and linked time adjustment!
    const sid = execRes.json.settled_settlements[0].id;
    const undoRes = await api(`/api/parent/praise/settlements/${sid}/undo`, {
      method: 'POST',
      cookie: parentCookie,
      body: { reason: '통합 정산 되돌리기 테스트' },
    });
    assert.equal(undoRes.status, 200);
    assert.equal(undoRes.json.reverted_time_count, 1);
    assert.equal(undoRes.json.reverted_time_minutes, -20);

    const balRestored = dbMod.computeWeekBalance(junwoo.id, curWeek, nowMs).totalAllowedMinutes;
    assert.equal(balRestored, balBefore, 'Undo must restore deducted game/media minutes');

    // Standalone time-only item settlement & undo
    const timeOnlyItem = praiseMod.createPraiseItem(
      {
        child_id: junwoo.id,
        title: '지각 벌칙 (시간 전용)',
        cycle: 'daily',
        bonus_amount: 0,
        penalty_amount: 0,
        bonus_minutes: 0,
        penalty_minutes: 15,
        start_date: '2026-12-01',
      },
      '아빠'
    );
    dbMod.db.prepare('DELETE FROM praise_checks WHERE child_id = ?').run(junwoo.id);
    praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: timeOnlyItem.id,
      checkDate: '2026-12-29',
      result: 'missed',
      actorRole: 'parent',
      actorName: '아빠',
    });
    const execTimeOnly = await api('/api/parent/praise/settlements/execute', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: junwoo.id, settle_now: true, include_time: true, time_target_week: 'current' },
    });
    assert.equal(execTimeOnly.status, 200);
    assert.equal(execTimeOnly.json.applied_time_minutes, -15);
    assert.equal(dbMod.computeWeekBalance(junwoo.id, curWeek, nowMs).totalAllowedMinutes, balBefore - 15);

    const tid = execTimeOnly.json.settled_time_requests[0].id;
    const undoTimeRes = await api(`/api/parent/praise/time-requests/${tid}/undo`, {
      method: 'POST',
      cookie: parentCookie,
      body: { reason: '단독 시간 반영 취소' },
    });
    assert.equal(undoTimeRes.status, 200);
    assert.equal(dbMod.computeWeekBalance(junwoo.id, curWeek, nowMs).totalAllowedMinutes, balBefore);
  });

  test('weekly auto-settlement scheduler triggers at configured day/time (default Sun 17:00 KST) and skips already-settled children', async () => {
    // Reset test data cleanly for both children
    dbMod.db.prepare('DELETE FROM praise_checks').run();
    dbMod.db.prepare('DELETE FROM money_settlements').run();
    dbMod.db.prepare('DELETE FROM time_requests').run();
    dbMod.db.prepare("DELETE FROM allowance_entries WHERE entry_type = 'regular' AND settlement_status = 'pending'").run();
    dbMod.db.prepare("UPDATE settings SET praise_auto_settle_enabled = 1, praise_auto_settle_day = 0, praise_auto_settle_time_hhmm = '17:00', praise_auto_settle_last_week = '' WHERE id = 1").run();

    const bothItem = praiseMod.createPraiseItem(
      {
        child_id: null,
        title: '자동정산 테스트 항목',
        cycle: 'daily',
        bonus_amount: 1000,
        penalty_amount: 0,
        bonus_minutes: 0,
        penalty_minutes: 20,
        requires_parent_confirm: true,
        start_date: '2026-12-01',
      },
      '아빠'
    );

    // Jiwoo has unsettled money + penalty time; Junwoo has nothing (already settled)
    praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: bothItem.id,
      checkDate: '2027-01-02',
      result: 'achieved',
      actorRole: 'child',
      actorName: jiwoo.name,
    });
    praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: bothItem.id,
      checkDate: '2027-01-03',
      result: 'missed',
      actorRole: 'child',
      actorName: jiwoo.name,
    });

    // Sunday 2027-01-03 16:59 KST -> NOT due yet
    const sun1659 = Date.parse('2027-01-03T16:59:00+09:00');
    const rBefore = await praiseMod.runWeeklyAutoSettlementScheduler(sun1659);
    assert.equal(rBefore.triggered, false);
    assert.equal(rBefore.reason, 'not_due');

    // Sunday 2027-01-03 17:00 KST -> triggers for Jiwoo only!
    const sun1700 = Date.parse('2027-01-03T17:00:00+09:00');
    const rDue = await praiseMod.runWeeklyAutoSettlementScheduler(sun1700);
    assert.equal(rDue.triggered, true);
    assert.equal(rDue.results.length, 1);
    assert.equal(rDue.results[0].child_id, jiwoo.id);
    assert.ok(rDue.results[0].settlement_id);
    assert.ok(rDue.results[0].time_request_id);

    // Running again at 17:05 -> already_ran (idempotent)
    const sun1705 = Date.parse('2027-01-03T17:05:00+09:00');
    const rDup = await praiseMod.runWeeklyAutoSettlementScheduler(sun1705);
    assert.equal(rDup.triggered, false);
    assert.equal(rDup.reason, 'already_ran');

    // Configurable schedule via API (PUT /api/parent/praise/auto-settle-settings)
    const updRes = await api('/api/parent/praise/auto-settle-settings', {
      method: 'PUT',
      cookie: parentCookie,
      body: {
        praise_auto_settle_enabled: true,
        praise_auto_settle_day: 6, // Saturday
        praise_auto_settle_time_hhmm: '18:30',
      },
    });
    assert.equal(updRes.status, 200);
    assert.equal(updRes.json.auto_settle_settings.praise_auto_settle_day, 6);
    assert.equal(updRes.json.auto_settle_settings.praise_auto_settle_time_hhmm, '18:30');

    // Overview reflects updated auto-settle settings
    const ovRes = await api('/api/parent/overview', { cookie: parentCookie });
    assert.equal(ovRes.status, 200);
    assert.equal(ovRes.json.settings.praise_auto_settle_day, 6);
    assert.equal(ovRes.json.settings.praise_auto_settle_time_hhmm, '18:30');

    // Restore default Sun 17:00
    await api('/api/parent/praise/auto-settle-settings', {
      method: 'PUT',
      cookie: parentCookie,
      body: { praise_auto_settle_enabled: true, praise_auto_settle_day: 0, praise_auto_settle_time_hhmm: '17:00' },
    });
  });

  test('builds valid Toss deep link URLs, encodes ISO QR SVG, and serves new frontend modules', async () => {
    const tossMod = await import('../src/utils/tossTransfer.js');
    const qrMod = await import('../src/utils/qrSvg.js');

    const url1 = tossMod.buildTossSendUrl({
      bankName: '토스뱅크',
      accountNumber: '1000-1234-5678',
      amount: 15000,
    });
    assert.ok(url1.startsWith('supertoss://send?'));
    assert.ok(url1.includes('accountNo=100012345678'));
    assert.ok(url1.includes('amount=15000'));
    assert.equal(decodeURIComponent(new URL(url1).searchParams.get('bank')), '토스뱅크');

    const url2 = tossMod.buildTossSendUrl({
      bankName: 'KB국민은행',
      accountNumber: '123456-01-789012',
      amount: 5000,
    });
    assert.equal(new URL(url2).searchParams.get('bank'), '국민은행');
    assert.equal(tossMod.buildTossSendUrl({ bankName: '토스뱅크', accountNumber: '100012345678', amount: 0 }), '');

    const matrix = qrMod.encodeQrMatrix(url1);
    assert.ok(matrix);
    assert.ok(matrix.size >= 21);
    // Verify top-left finder pattern center (3,3) is dark and separator (7,7) is light
    assert.equal(matrix.modules[3][3], 1);
    assert.equal(matrix.modules[0][0], 1);
    assert.equal(matrix.modules[1][1], 0);
    assert.equal(matrix.modules[7][7], 0);
    // Verify dark module at (size - 8, 8)
    assert.equal(matrix.modules[matrix.size - 8][8], 1);

    const svg = qrMod.renderQrSvg(url1, { pixelSize: 168 });
    assert.ok(svg.startsWith('<svg '));
    assert.ok(svg.includes('<path d="M'));

    const resToss = await fetch(`${baseUrl}/src/utils/tossTransfer.js`);
    assert.equal(resToss.status, 200);
    const resQr = await fetch(`${baseUrl}/src/utils/qrSvg.js`);
    assert.equal(resQr.status, 200);
  });

  test('parentPraiseView renders settle_modal, account_form, and auto_settle_modal without ReferenceError', async () => {
    // Provide minimal browser globals for importing UI controller module in Node
    const prevStorage = globalThis.localStorage;
    const prevNav = globalThis.navigator;
    if (!globalThis.localStorage) {
      globalThis.localStorage = { getItem: () => null, setItem: () => {} };
    }
    try {
      const { createParentPraiseController } = await import('../src/views/parentPraiseView.js');
      let renderCount = 0;
      const ctrl = createParentPraiseController({
        getChildren: () => [{ id: jiwoo.id, name: jiwoo.name }],
        getRender: () => () => {
          renderCount += 1;
          // Invoke renderModal on every render, mirroring parentView.js
          ctrl.renderModal();
        },
        onReloadOverview: async () => {},
      });

      ctrl.state.inbox = {
        summary: { item_requests: 0, check_confirms: 0, money_settlements: 0, regular_allowances: 0, time_requests: 0, total: 0 },
        item_requests: [],
        check_confirms: [],
        money_settlements: [
          {
            id: 99,
            child_id: jiwoo.id,
            child_name: jiwoo.name,
            period_week_start: '2026-12-28',
            total_bonus_amount: 1000,
            total_penalty_amount: 0,
            net_amount: 1000,
            item_count: 1,
            pending_regular_amount: 3000,
            unapplied_time_count: 1,
            unapplied_bonus_minutes: 0,
            unapplied_penalty_minutes: 20,
            unapplied_net_minutes: -20,
            requested_time_count: 0,
            requested_time_bonus_minutes: 0,
            requested_time_penalty_minutes: 0,
            requested_time_net_minutes: 0,
          },
        ],
        pending_regular_entries: [
          { id: 77, child_id: jiwoo.id, child_name: jiwoo.name, title: '주간 용돈', amount: 3000, entry_date: '2026-12-28' },
        ],
        time_requests: [],
        manual_settle_candidates: [
          {
            child_id: jiwoo.id,
            child_name: jiwoo.name,
            pending_check_count: 1,
            pending_check_money_net: 500,
            pending_check_time_count: 1,
            pending_check_bonus_minutes: 0,
            pending_check_penalty_minutes: 15,
            unsettled_check_count: 1,
            unsettled_net_amount: 1000,
            requested_settlement_count: 0,
            requested_settlement_net: 0,
            pending_regular_amount: 3000,
            unapplied_time_count: 0,
            unapplied_bonus_minutes: 0,
            unapplied_penalty_minutes: 0,
            requested_time_count: 0,
            requested_time_bonus_minutes: 0,
            requested_time_penalty_minutes: 0,
          },
        ],
        recent_settled_settlements: [],
        recent_settled_regular_entries: [],
        recent_settled_time_requests: [],
      };
      ctrl.state.bankAccounts = [
        {
          id: 1,
          child_id: jiwoo.id,
          child_name: jiwoo.name,
          label: '유스카드',
          bank_name: '하나은행',
          account_number: '123-456789-01234',
          account_type: 'youth_card',
          is_default: true,
        },
        {
          id: 2,
          child_id: jiwoo.id,
          child_name: jiwoo.name,
          label: '아이통장',
          bank_name: '토스뱅크',
          account_number: '1000-1234-5678',
          account_type: 'kids_account',
          is_default: false,
        },
      ];

      // 1. Manual settle button click -> renderModal must render Toss link, QR SVG, and time options
      await ctrl.handleClick({ dataset: { action: 'pp-open-settle-modal', mode: 'manual', childId: String(jiwoo.id) } }, {});
      const manualHtml = ctrl.renderModal();
      assert.ok(manualHtml.includes('supertoss://send?'));
      assert.ok(manualHtml.includes('<svg '));
      assert.ok(manualHtml.includes('이번 주 반영'));
      assert.ok(manualHtml.includes('유스카드'));
      assert.ok(manualHtml.includes('아이통장'));

      // 2. Settlement card button click -> renderModal works
      await ctrl.handleClick({ dataset: { action: 'pp-open-settle-modal', mode: 'settlement', id: '99' } }, {});
      const settleHtml = ctrl.renderModal();
      assert.ok(settleHtml.includes('4,000원'));

      // 3. Regular entry button click -> renderModal works
      await ctrl.handleClick({ dataset: { action: 'pp-open-settle-modal', mode: 'regular_entry', id: '77' } }, {});
      const regHtml = ctrl.renderModal();
      assert.ok(regHtml.includes('3,000원'));

      // 4. Account add modal -> renderModal works
      await ctrl.handleClick({ dataset: { action: 'pp-open-account', childId: String(jiwoo.id), fromSettle: '1' } }, {});
      const accHtml = ctrl.renderModal();
      assert.ok(accHtml.includes('자녀 송금 계좌 추가'));

      // 5. Auto-settle schedule modal -> renderModal works
      await ctrl.handleClick({ dataset: { action: 'pp-open-auto-settle' } }, {});
      const autoHtml = ctrl.renderModal();
      assert.ok(autoHtml.includes('주간 자동 정산 요청 시각 설정'));

      assert.equal(renderCount, 5);
    } finally {
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
      if (prevNav === undefined && globalThis.navigator !== undefined) {
        // leave navigator untouched
      }
    }
  });

  test('supports partial item-selection settlement (splitting requested settlements, selective regular/time, and isolated undo)', async () => {
    // Clean state for junwoo
    dbMod.db.prepare('DELETE FROM praise_checks WHERE child_id = ?').run(junwoo.id);
    dbMod.db.prepare('DELETE FROM money_settlements WHERE child_id = ?').run(junwoo.id);
    dbMod.db.prepare('DELETE FROM time_requests WHERE child_id = ?').run(junwoo.id);
    dbMod.db.prepare("DELETE FROM allowance_entries WHERE child_id = ? AND entry_type = 'regular' AND settlement_status = 'pending'").run(junwoo.id);

    const item1k = praiseMod.createPraiseItem(
      {
        child_id: junwoo.id,
        title: '부분정산 항목',
        cycle: 'daily',
        bonus_amount: 1000,
        penalty_amount: 0,
        bonus_minutes: 10,
        penalty_minutes: 0,
        start_date: '2026-12-01',
      },
      '아빠'
    );

    const c1 = praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: item1k.id,
      checkDate: '2026-12-27',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });
    const c2 = praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: item1k.id,
      checkDate: '2026-12-28',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });
    const c3 = praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: item1k.id,
      checkDate: '2026-12-29',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });

    // Put all 3 checks (3,000 won) into a single requested settlement (simulating scheduler auto-request)
    const reqRes = await api('/api/parent/praise/settlements/execute', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: junwoo.id, settle_now: false },
    });
    assert.equal(reqRes.status, 200);
    const openSid = reqRes.json.settlement.id;
    assert.equal(reqRes.json.settlement.net_amount, 3000);
    assert.equal(reqRes.json.settlement.item_count, 3);

    // Inbox exposes selectable item lists
    const inbox1 = await api('/api/parent/praise/inbox', { cookie: parentCookie });
    const cand1 = inbox1.json.manual_settle_candidates.find((c) => c.child_id === junwoo.id);
    assert.equal(cand1.money_check_items.length, 3);
    assert.equal(cand1.time_check_items.length, 3);

    const nowMs = Date.now();
    const curWeek = timeMod.getWeekStart(nowMs);
    const balBefore = dbMod.computeWeekBalance(junwoo.id, curWeek, nowMs).totalAllowedMinutes;

    // Settle ONLY c1 and c2 (2,000 won) and time for c1 only (+10 min)
    const partialRes = await api('/api/parent/praise/settlements/execute', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        child_id: junwoo.id,
        settle_now: true,
        include_time: true,
        time_target_week: 'current',
        selected_money_check_ids: [c1.id, c2.id],
        selected_regular_ids: [],
        selected_time_check_ids: [c1.id],
      },
    });
    assert.equal(partialRes.status, 200);
    assert.equal(partialRes.json.partial, true);
    assert.equal(partialRes.json.settlement.net_amount, 2000);
    assert.equal(partialRes.json.settlement.item_count, 2);
    assert.equal(partialRes.json.applied_time_minutes, 10);

    // Remaining open requested settlement must now hold ONLY c3 (1,000 won)
    const openAfter = dbMod.db.prepare('SELECT * FROM money_settlements WHERE id = ?').get(openSid);
    assert.equal(openAfter.status, 'requested');
    assert.equal(openAfter.item_count, 1);
    assert.equal(openAfter.net_amount, 1000);

    const c3After = dbMod.db.prepare('SELECT money_status, money_settlement_id, time_status FROM praise_checks WHERE id = ?').get(c3.id);
    assert.equal(c3After.money_status, 'requested');
    assert.equal(c3After.money_settlement_id, openSid);
    assert.equal(c3After.time_status, 'requested');

    assert.equal(dbMod.computeWeekBalance(junwoo.id, curWeek, nowMs).totalAllowedMinutes, balBefore + 10);

    // Undo the partial settlement -> reverts c1 & c2 money + c1 time, leaves c3 intact in openSid!
    const undoRes = await api(`/api/parent/praise/settlements/${partialRes.json.settlement.id}/undo`, {
      method: 'POST',
      cookie: parentCookie,
      body: { reason: '부분 정산 취소 테스트' },
    });
    assert.equal(undoRes.status, 200);
    assert.equal(undoRes.json.reverted_check_count, 2);
    assert.equal(undoRes.json.reverted_time_count, 1);
    assert.equal(dbMod.computeWeekBalance(junwoo.id, curWeek, nowMs).totalAllowedMinutes, balBefore);
    const c3Still = dbMod.db.prepare('SELECT money_status, money_settlement_id FROM praise_checks WHERE id = ?').get(c3.id);
    assert.equal(c3Still.money_status, 'requested');
    assert.equal(c3Still.money_settlement_id, openSid);

    // Reject empty selection
    const emptyRes = await api('/api/parent/praise/settlements/execute', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        child_id: junwoo.id,
        settle_now: true,
        include_time: false,
        selected_money_check_ids: [],
        selected_regular_ids: [],
        selected_time_check_ids: [],
      },
    });
    assert.equal(emptyRes.status, 400);

    // UI checkbox live recalculation test
    const prevStorage = globalThis.localStorage;
    if (!globalThis.localStorage) {
      globalThis.localStorage = { getItem: () => null, setItem: () => {} };
    }
    try {
      const { createParentPraiseController } = await import('../src/views/parentPraiseView.js');
      const ctrl = createParentPraiseController({
        getChildren: () => [{ id: junwoo.id, name: junwoo.name }],
        getRender: () => () => {},
        onReloadOverview: async () => {},
      });
      ctrl.state.inbox = inbox1.json;
      ctrl.state.bankAccounts = [
        {
          id: 10,
          child_id: junwoo.id,
          child_name: junwoo.name,
          label: '아이통장',
          bank_name: '토스뱅크',
          account_number: '1000-1234-5678',
          account_type: 'kids_account',
          is_default: true,
        },
      ];
      await ctrl.handleClick({ dataset: { action: 'pp-open-settle-modal', mode: 'manual', childId: String(junwoo.id) } }, {});
      let html = ctrl.renderModal();
      assert.ok(html.includes('amount=3000'));
      assert.ok(html.includes('3,000원'));

      // Uncheck c3 -> total and Toss deep link must immediately drop to 2,000원
      ctrl.handleInput({ target: { dataset: { ppSelMoney: String(c3.id) }, checked: false } });
      html = ctrl.renderModal();
      assert.ok(html.includes('amount=2000'));
      assert.ok(html.includes('선택 항목 송금 금액'));
      assert.ok(html.includes('미정산으로 남습니다'));
      assert.ok(html.includes('선택 항목 일부 정산 확정'));

      // From partial (2/3 selected), toggle button reads '전체 선택' -> selects all 3 -> second click deselects all (0)
      assert.ok(html.includes('전체 선택'));
      await ctrl.handleClick({ dataset: { action: 'pp-settle-toggle-all-money' } }, {});
      assert.equal(ctrl.state.settleModalDraft.selectedMoneyCheckIds.length, 3);
      await ctrl.handleClick({ dataset: { action: 'pp-settle-toggle-all-money' } }, {});
      assert.equal(ctrl.state.settleModalDraft.selectedMoneyCheckIds.length, 0);
      await ctrl.handleClick({ dataset: { action: 'pp-settle-toggle-all-time' } }, {});
      assert.equal(ctrl.state.settleModalDraft.selectedTimeCheckIds.length, 0);
      html = ctrl.renderModal();
      assert.ok(html.includes('항목을 선택해 주세요'));
    } finally {
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
    }
  });

  test('parent direct check and cancel notify child and other parent while excluding the acting parent', async () => {
    const http = await import('node:http');

    // 1) Web Push subscription targeting excludes the acting parent
    dbMod.db.prepare('DELETE FROM push_subscriptions').run();
    const now = Date.now();
    dbMod.db
      .prepare(
        `INSERT INTO push_subscriptions (role, child_id, tablet_id, actor_name, actor_label, endpoint, p256dh, auth, user_agent, created_at, last_used_at)
         VALUES ('parent', NULL, NULL, ?, ?, ?, 'p256', 'auth', 'test', ?, ?)`
      )
      .run('아빠', '아빠 iPhone', 'https://push.example/dad-1', now, now);
    dbMod.db
      .prepare(
        `INSERT INTO push_subscriptions (role, child_id, tablet_id, actor_name, actor_label, endpoint, p256dh, auth, user_agent, created_at, last_used_at)
         VALUES ('parent', NULL, NULL, ?, ?, ?, 'p256', 'auth', 'test', ?, ?)`
      )
      .run('엄마', '엄마 iPhone', 'https://push.example/mom-1', now, now);

    const excludingDad = dbMod.getTargetPushSubscriptionsForParentAlert(null, '아빠');
    assert.deepEqual(
      excludingDad.map((s) => s.actor_name),
      ['엄마']
    );
    const excludingMom = dbMod.getTargetPushSubscriptionsForParentAlert(null, '엄마');
    assert.deepEqual(
      excludingMom.map((s) => s.actor_name),
      ['아빠']
    );
    const allParents = dbMod.getTargetPushSubscriptionsForParentAlert(null, null);
    assert.equal(allParents.length, 2);
    dbMod.db.prepare('DELETE FROM push_subscriptions').run();

    // 2) End-to-end HA webhook fanout + notification logs for 아빠 vs 엄마 direct checks & cancel
    const hookHits = [];
    const hookServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          body = null;
        }
        hookHits.push({ path: req.url, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });

    await new Promise((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const hookBase = `http://127.0.0.1:${hookServer.address().port}`;

    const prevSettings = dbMod.getSettings();
    const prevParents = dbMod.getAllParentMembers();
    const prevJunwoo = dbMod.getChildById(junwoo.id);

    try {
      dbMod.db
        .prepare('UPDATE settings SET ha_webhook_enabled = 1, ha_webhook_url = ?, ha_webhook_url_parent = ? WHERE id = 1')
        .run(`${hookBase}/global`, '');
      dbMod.db
        .prepare("UPDATE parent_members SET ha_notify_enabled = 1, ha_sound_enabled = 1, ha_webhook_url = ? WHERE actor_key = 'dad'")
        .run(`${hookBase}/dad`);
      dbMod.db
        .prepare("UPDATE parent_members SET ha_notify_enabled = 1, ha_sound_enabled = 1, ha_webhook_url = ? WHERE actor_key = 'mom'")
        .run(`${hookBase}/mom`);
      dbMod.db
        .prepare('UPDATE children SET ha_notify_enabled = 1, ha_sound_enabled = 1, ha_webhook_url = ? WHERE id = ?')
        .run(`${hookBase}/junwoo`, junwoo.id);

      const item = praiseMod.createPraiseItem(
        {
          child_id: junwoo.id,
          title: '직접체크 알림 테스트 항목',
          bonus_amount: 1000,
          penalty_amount: 500,
          bonus_minutes: 10,
          penalty_minutes: 5,
          cycle: 'daily',
          start_date: '2026-12-01',
        },
        '아빠'
      );

      // Login as 엄마 too
      const momLoginRes = await fetch(`${baseUrl}/api/parent/auth/login-pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: '1234', actor_name: '엄마' }),
      });
      assert.equal(momLoginRes.status, 200);
      const momCookie = momLoginRes.headers.get('set-cookie').split(';')[0];

      // A) 아빠 presses achieved direct check -> 엄마 + 준우 notified, 아빠 excluded!
      hookHits.length = 0;
      const dadAchieved = await api('/api/parent/praise/checks', {
        method: 'POST',
        cookie: parentCookie, // 아빠
        body: { child_id: junwoo.id, item_id: item.id, check_date: '2026-12-27', result: 'achieved' },
      });
      assert.equal(dadAchieved.status, 201);
      assert.ok(hookHits.some((h) => h.path === '/mom'), '엄마 webhook must fire when 아빠 checks');
      assert.ok(hookHits.some((h) => h.path === '/junwoo'), '자녀 webhook must fire when 아빠 checks');
      assert.ok(!hookHits.some((h) => h.path === '/dad'), '아빠 webhook must NOT fire when 아빠 checks');
      const momHit = hookHits.find((h) => h.path === '/mom');
      assert.equal(momHit.body.event, 'praise_parent_check_achieved');
      assert.equal(momHit.body.notify_dad, false);
      assert.equal(momHit.body.sound_dad, false);
      assert.equal(momHit.body.notify_mom, true);
      assert.equal(momHit.body.notify_child, true);
      assert.ok(momHit.body.title.includes('달성 체크 (아빠)'));
      assert.ok(momHit.body.message.includes('+1,000원'));
      assert.ok(momHit.body.message.includes('+10분'));

      // B) 아빠 cancels the check -> 엄마 + 준우 notified of cancellation, 아빠 excluded!
      hookHits.length = 0;
      const dadCancel = await api(`/api/parent/praise/checks/${dadAchieved.json.check.id}`, {
        method: 'DELETE',
        cookie: parentCookie,
      });
      assert.equal(dadCancel.status, 200);
      assert.ok(hookHits.some((h) => h.path === '/mom'));
      assert.ok(hookHits.some((h) => h.path === '/junwoo'));
      assert.ok(!hookHits.some((h) => h.path === '/dad'));
      const momCancelHit = hookHits.find((h) => h.path === '/mom');
      assert.equal(momCancelHit.body.event, 'praise_parent_check_cancelled');
      assert.ok(momCancelHit.body.title.includes('체크 취소 (아빠)'));

      // C) 엄마 presses missed direct check -> 아빠 + 준우 notified, 엄마 excluded!
      hookHits.length = 0;
      const momMissed = await api('/api/parent/praise/checks', {
        method: 'POST',
        cookie: momCookie, // 엄마
        body: { child_id: junwoo.id, item_id: item.id, check_date: '2026-12-28', result: 'missed' },
      });
      assert.equal(momMissed.status, 201);
      assert.ok(hookHits.some((h) => h.path === '/dad'), '아빠 webhook must fire when 엄마 checks');
      assert.ok(hookHits.some((h) => h.path === '/junwoo'), '자녀 webhook must fire when 엄마 checks');
      assert.ok(!hookHits.some((h) => h.path === '/mom'), '엄마 webhook must NOT fire when 엄마 checks');
      const dadHit = hookHits.find((h) => h.path === '/dad');
      assert.equal(dadHit.body.event, 'praise_parent_check_missed');
      assert.equal(dadHit.body.notify_mom, false);
      assert.equal(dadHit.body.sound_mom, false);
      assert.equal(dadHit.body.notify_dad, true);
      assert.equal(dadHit.body.notify_child, true);
      assert.ok(dadHit.body.title.includes('미달성 체크 (엄마)'));
      assert.ok(dadHit.body.message.includes('-500원'));
      assert.ok(dadHit.body.message.includes('-5분'));

      // Check notifications_log contains all 3 events
      const logs = dbMod.db
        .prepare('SELECT event_type, title FROM notifications_log WHERE child_id = ? ORDER BY id DESC LIMIT 5')
        .all(junwoo.id);
      const types = logs.map((l) => l.event_type);
      assert.ok(types.includes('praise_parent_check_achieved'));
      assert.ok(types.includes('praise_parent_check_cancelled'));
      assert.ok(types.includes('praise_parent_check_missed'));
    } finally {
      dbMod.db
        .prepare('UPDATE settings SET ha_webhook_enabled = ?, ha_webhook_url = ?, ha_webhook_url_parent = ? WHERE id = 1')
        .run(prevSettings.ha_webhook_enabled, prevSettings.ha_webhook_url || '', prevSettings.ha_webhook_url_parent || '');
      for (const p of prevParents) {
        dbMod.db
          .prepare('UPDATE parent_members SET ha_notify_enabled = ?, ha_sound_enabled = ?, ha_webhook_url = ? WHERE id = ?')
          .run(p.ha_notify_enabled, p.ha_sound_enabled, p.ha_webhook_url || '', p.id);
      }
      dbMod.db
        .prepare('UPDATE children SET ha_notify_enabled = ?, ha_sound_enabled = ?, ha_webhook_url = ? WHERE id = ?')
        .run(prevJunwoo.ha_notify_enabled, prevJunwoo.ha_sound_enabled, prevJunwoo.ha_webhook_url || '', prevJunwoo.id);
      hookServer.closeAllConnections?.();
      await new Promise((resolve) => hookServer.close(resolve));
    }
  });
});



