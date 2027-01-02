import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ktm-praise-test-'));
process.env.DATA_DIR = tmpDir;
process.env.NODE_ENV = 'test';
process.env.DEFAULT_PARENT_PIN = '1234';
// 기존 회귀 테스트는 날짜를 고정해 평일 잠금을 검증하므로 법정 공휴일 자동 인식은 기본 OFF (전용 테스트에서만 ON)
process.env.KTM_AUTO_PUBLIC_HOLIDAYS = '0';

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
  test('enforces parent approval + Fri 17:00 window, then applies approved praise bonus minutes to chosen week', async () => {
    // Check from suite 1 (jiwoo's '학교 숙제 완료' on 2026-12-27) starts pending until parent approves
    const pendingChk = dbMod.db
      .prepare("SELECT * FROM praise_checks WHERE child_id = ? AND check_date = '2026-12-27' ORDER BY id DESC LIMIT 1")
      .get(jiwoo.id);
    assert.equal(pendingChk.confirm_status, 'pending');

    // Weekday time request must be rejected with 403 even after approval
    await api(`/api/parent/praise/checks/${pendingChk.id}/review`, {
      method: 'POST',
      cookie: parentCookie,
      body: { decision: 'approve' },
    });

    const thu12 = Date.parse('2026-12-24T12:00:00+09:00');
    await assert.rejects(
      () => praiseMod.createTimeRequest({ child: jiwoo, targetWeek: 'next', nowMs: thu12 }),
      (err) => err.status === 403
    );

    const fri18 = Date.parse('2026-12-25T18:00:00+09:00');
    const nextWeekStart = timeMod.getNextWeekStart(timeMod.getWeekStart(fri18));
    const timeReq = await praiseMod.createTimeRequest({
      child: jiwoo,
      targetWeek: 'next',
      nowMs: fri18,
    });
    assert.equal(timeReq.target_week_start, nextWeekStart);
    assert.equal(timeReq.net_minutes, 15);

    const approve = await api(`/api/parent/praise/time-requests/${timeReq.id}/review`, {
      method: 'POST',
      cookie: parentCookie,
      body: { decision: 'approve' },
    });
    assert.equal(approve.status, 200);
    assert.ok(approve.json.adjustment_id);

    const bal = dbMod.computeWeekBalance(jiwoo.id, nextWeekStart, fri18);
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
    const penChk = praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: penItem.id,
      checkDate: '2026-12-25',
      result: 'missed',
      actorRole: 'child',
      actorName: junwoo.name,
      nowMs: fri18,
    });
    assert.equal(penChk.confirm_status, 'pending');
    await praiseMod.reviewPraiseCheck({ checkId: penChk.id, decision: 'approve', actorName: '아빠', nowMs: fri18 });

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

  test('regular allowance scheduler creates pending entry without force-approving child checks, while parent can still settle anytime', async () => {
    const preUnsettled = dbMod.db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN result = 'achieved' THEN snapshot_bonus_amount ELSE -snapshot_penalty_amount END), 0) AS s
         FROM praise_checks
         WHERE child_id = ? AND money_status = 'unsettled' AND confirm_status IN ('auto_approved', 'approved')`
      )
      .get(junwoo.id).s;

    // 1. Add a child check for junwoo on Tuesday morning -> must stay pending until parent reviews or manually settles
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

    // Pending child check must NOT be prematurely auto-approved by Tuesday regular allowance scheduler
    const ckAfter = dbMod.db.prepare('SELECT confirm_status, money_status FROM praise_checks WHERE id = ?').get(ck.id);
    assert.equal(ckAfter.confirm_status, 'pending');
    assert.equal(ckAfter.money_status, 'unsettled');

    const inbox = praiseMod.getParentPraiseInbox();
    assert.ok(inbox.summary.regular_allowances >= 1);
    assert.ok(inbox.pending_regular_entries.some((e) => e.linked_rule_id === tueRule.id));

    // 3. Parent manually executes unified settlement anytime on Tuesday -> auto-approves ck and settles both praise + regular allowance
    const execTueRes = await api('/api/parent/praise/settlements/execute', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: junwoo.id, settle_now: true },
    });
    assert.equal(execTueRes.status, 200);
    assert.ok(execTueRes.json.approved_count >= 1);
    assert.ok(execTueRes.json.settled_regular_count >= 1);
    assert.equal(execTueRes.json.settled_settlements.length, 1);
    assert.equal(execTueRes.json.settled_settlements[0].net_amount, Number(preUnsettled || 0) + 1000);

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
    // 1. Missed weekly pay-day catch-up + Sunday closing auto-settlement request for standalone regular allowance (0 praise checks!)
    dbMod.db.prepare("UPDATE settings SET praise_auto_settle_enabled = 1, praise_cycle_end_day = 0, praise_auto_settle_day = 0, praise_auto_settle_time_hhmm = '17:00', praise_auto_settle_last_week = '' WHERE id = 1").run();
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
    const genCatch = await praiseMod.runRegularAllowanceScheduler(tue11);
    const createdReg = genCatch.find((e) => e.linked_rule_id === catchRule.id);
    assert.ok(createdReg, 'Missed Monday allowance should catch up on Tuesday');
    assert.equal(createdReg.amount, 3000);
    assert.equal(createdReg.settlement_status, 'pending');

    // Closing-day auto-settlement scheduler (Sunday 17:00) creates the unified auto-settlement request even for standalone regular allowance
    const sun17 = Date.parse('2027-01-03T17:00:00+09:00');
    await praiseMod.runWeeklyAutoSettlementScheduler(sun17);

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

  test('keeps untouched weekday pending regular allowance untouched until closing-day auto-settlement without resurrecting cancelled settlements', async () => {
    const tue09 = Date.parse('2026-12-29T09:00:00+09:00');
    const tue22 = Date.parse('2026-12-29T22:30:00+09:00');
    const sun17 = Date.parse('2027-01-03T17:00:00+09:00');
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
    dbMod.db.prepare('UPDATE allowance_rules SET is_active = 0 WHERE child_id = ?').run(jiwoo.id);
    dbMod.db.prepare('DELETE FROM money_settlements WHERE child_id = ?').run(jiwoo.id);
    dbMod.db.prepare("DELETE FROM allowance_entries WHERE child_id = ? AND entry_type = 'regular'").run(jiwoo.id);
    dbMod.db.prepare("UPDATE settings SET praise_auto_settle_enabled = 1, praise_cycle_end_day = 0, praise_auto_settle_day = 0, praise_auto_settle_time_hhmm = '17:00', praise_auto_settle_last_week = '' WHERE id = 1").run();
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

    // Neither regular tick nor boot creates premature weekday settlements
    await praiseMod.runRegularAllowanceScheduler(tue22);
    await praiseMod.runRegularAllowanceScheduler(tue22, null, { promoteExistingPending: true });
    const openWeekday = dbMod.db
      .prepare("SELECT * FROM money_settlements WHERE child_id = ? AND status = 'requested'")
      .all(jiwoo.id);
    assert.equal(openWeekday.length, 0);

    // Closing-day auto-settlement requests it once at Sun 17:00
    await praiseMod.runWeeklyAutoSettlementScheduler(sun17);
    const openAtClose = dbMod.db
      .prepare("SELECT * FROM money_settlements WHERE child_id = ? AND status = 'requested'")
      .all(jiwoo.id);
    assert.equal(openAtClose.length, 1);
    assert.equal(openAtClose[0].source_device, 'scheduler');

    // Approve + undo -> subsequent scheduler runs must NOT resurrect the cancelled settlement in the same week
    await praiseMod.reviewMoneySettlement({
      settlementId: openAtClose[0].id,
      decision: 'approve',
      settlePendingRegular: true,
      actorName: '아빠',
      nowMs: sun17 + 1000,
    });
    praiseMod.undoMoneySettlement({
      settlementId: openAtClose[0].id,
      actorName: '아빠',
      reason: '재부팅 복원 방지 테스트',
      nowMs: sun17 + 2000,
    });

    await praiseMod.runWeeklyAutoSettlementScheduler(sun17 + 5000);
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

  test('weekly auto-settlement scheduler triggers at configured day/time (default Sun 17:00 KST), preserves unapproved checks, and skips already-settled children', async () => {
    // Reset test data cleanly for both children
    dbMod.db.prepare('DELETE FROM praise_checks').run();
    dbMod.db.prepare('DELETE FROM money_settlements').run();
    dbMod.db.prepare('DELETE FROM time_requests').run();
    dbMod.db.prepare("DELETE FROM allowance_entries WHERE entry_type = 'regular' AND settlement_status = 'pending'").run();
    dbMod.db.prepare("UPDATE settings SET praise_auto_settle_enabled = 1, praise_cycle_end_day = 0, praise_auto_settle_day = 0, praise_settle_open_day = 5, praise_settle_open_time_hhmm = '17:00', praise_auto_settle_time_hhmm = '17:00', praise_auto_settle_last_week = '' WHERE id = 1").run();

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

    // Jiwoo has 2 approved checks (unsettled money + penalty time) + 1 unconfirmed pending check; Junwoo has nothing
    const cAch = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: bothItem.id,
      checkDate: '2027-01-01',
      result: 'achieved',
      actorRole: 'child',
      actorName: jiwoo.name,
    });
    const cMiss = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: bothItem.id,
      checkDate: '2027-01-02',
      result: 'missed',
      actorRole: 'child',
      actorName: jiwoo.name,
    });
    const cUnconfirmed = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: bothItem.id,
      checkDate: '2027-01-03',
      result: 'achieved',
      actorRole: 'child',
      actorName: jiwoo.name,
    });
    await praiseMod.reviewPraiseCheck({ checkId: cAch.id, decision: 'approve', actorName: '아빠' });
    await praiseMod.reviewPraiseCheck({ checkId: cMiss.id, decision: 'approve', actorName: '아빠' });

    // Sunday 2027-01-03 16:59 KST -> NOT due yet
    const sun1659 = Date.parse('2027-01-03T16:59:00+09:00');
    const rBefore = await praiseMod.runWeeklyAutoSettlementScheduler(sun1659);
    assert.equal(rBefore.triggered, false);
    assert.equal(rBefore.reason, 'not_due');

    // Sunday 2027-01-03 17:00 KST -> triggers for Jiwoo's approved checks only!
    const sun1700 = Date.parse('2027-01-03T17:00:00+09:00');
    const rDue = await praiseMod.runWeeklyAutoSettlementScheduler(sun1700);
    assert.equal(rDue.triggered, true);
    assert.equal(rDue.results.length, 1);
    assert.equal(rDue.results[0].child_id, jiwoo.id);
    assert.ok(rDue.results[0].settlement_id);
    assert.ok(rDue.results[0].time_request_id);

    // Unconfirmed child check must NOT be force-approved by background scheduler!
    const unconfirmedAfter = dbMod.db.prepare('SELECT confirm_status, money_status FROM praise_checks WHERE id = ?').get(cUnconfirmed.id);
    assert.equal(unconfirmedAfter.confirm_status, 'pending');
    assert.equal(unconfirmedAfter.money_status, 'unsettled');

    // Auto-created time request targets NEXT game week ('2027-01-04') so Sunday evening minutes don't vanish at midnight
    const autoTimeReq = dbMod.db.prepare('SELECT target_week_start FROM time_requests WHERE id = ?').get(rDue.results[0].time_request_id);
    assert.equal(autoTimeReq.target_week_start, '2027-01-04');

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
    assert.equal(updRes.json.auto_settle_settings.praise_cycle_end_day, 6);
    assert.equal(updRes.json.auto_settle_settings.praise_auto_settle_time_hhmm, '18:30');

    // Overview reflects updated auto-settle settings
    const ovRes = await api('/api/parent/overview', { cookie: parentCookie });
    assert.equal(ovRes.status, 200);
    assert.equal(ovRes.json.settings.praise_auto_settle_day, 6);
    assert.equal(ovRes.json.settings.praise_cycle_end_day, 6);
    assert.equal(ovRes.json.settings.praise_auto_settle_time_hhmm, '18:30');

    // Restore default Sun 17:00 (open Fri 17:00)
    await api('/api/parent/praise/auto-settle-settings', {
      method: 'PUT',
      cookie: parentCookie,
      body: {
        praise_auto_settle_enabled: true,
        praise_cycle_end_day: 0,
        praise_settle_open_day: 5,
        praise_settle_open_time_hhmm: '17:00',
        praise_auto_settle_time_hhmm: '17:00',
      },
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

  test('child checks always wait for parent approval and unified child settlement request button/API stay locked until open window', async () => {
    const item = praiseMod.createPraiseItem(
      {
        child_id: junwoo.id,
        title: '10분 보너스 칭찬',
        bonus_amount: 1000,
        bonus_minutes: 10,
        cycle: 'daily',
        start_date: '2026-12-01',
        requires_parent_confirm: false, // Even if false, child check must wait for parent approval
      },
      '아빠'
    );

    const beforePending = praiseMod.buildChildPraiseState(junwoo.id, '2026-12-29', Date.parse('2026-12-29T10:00:00+09:00')).summary
      .pending_confirm_count;

    // 1) Child checks achieved -> must be 'pending' and notify parents
    const childCheckRes = await api(`/api/child/${junwoo.access_token}/praise/checks`, {
      method: 'POST',
      body: { item_id: item.id, check_date: '2026-12-29', result: 'achieved' },
    });
    assert.equal(childCheckRes.status, 201);
    assert.equal(childCheckRes.json.check.confirm_status, 'pending');
    assert.equal(childCheckRes.json.state.summary.pending_confirm_count, beforePending + 1);

    // Check notifications_log recorded praise_check_submitted
    const subLog = dbMod.db
      .prepare("SELECT * FROM notifications_log WHERE child_id = ? AND event_type = 'praise_check_submitted' ORDER BY id DESC LIMIT 1")
      .get(junwoo.id);
    assert.ok(subLog);
    assert.ok(subLog.title.includes('10분 보너스 칭찬'));

    const prevUnapplied = praiseMod.buildChildPraiseState(junwoo.id, '2026-12-29', Date.parse('2026-12-29T10:00:00+09:00')).summary
      .unapplied_net_minutes;

    const prevStorage = globalThis.localStorage;
    const store = new Map();
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    try {
      const { createChildPraiseController } = await import('../src/views/childPraiseView.js');
      const ctrl = createChildPraiseController({
        getToken: () => junwoo.access_token,
        getChildInfo: () => junwoo,
        getRender: () => () => {},
        showToast: () => {},
      });

      // While pending parent confirmation, child checklist button must show '확인 대기 중' with is-pending-confirm
      const tuePendingState = praiseMod.buildChildPraiseState(junwoo.id, '2026-12-29', Date.parse('2026-12-29T11:00:00+09:00'));
      ctrl.state.selectedDate = '2026-12-29';
      ctrl.state.data = tuePendingState;
      ctrl.state.loadedForKey = `${junwoo.id}:2026-12-29`;
      const pendingHtml = ctrl.renderPanel();
      assert.ok(pendingHtml.includes('확인 대기 중'), 'child check button must display 확인 대기 중 before parent approval');
      assert.ok(pendingHtml.includes('is-pending-confirm'));

      // 2) Parent approves the check
      const revRes = await api(`/api/parent/praise/checks/${childCheckRes.json.check.id}/review`, {
        method: 'POST',
        cookie: parentCookie,
        body: { decision: 'approve' },
      });
      assert.equal(revRes.status, 200);
      assert.equal(revRes.json.check.confirm_status, 'approved');

      // 3) On Wednesday (weekday), API rejects both time request and unified request with 403 and UI disables unified request button
      const wedMs = Date.parse('2026-12-30T15:00:00+09:00');
      const wedState = praiseMod.buildChildPraiseState(junwoo.id, '2026-12-30', wedMs);
      assert.equal(wedState.summary.unapplied_net_minutes, prevUnapplied + 10);
      assert.equal(wedState.settlement_window.allowed, false);
      await assert.rejects(
        () => praiseMod.createTimeRequest({ child: junwoo, targetWeek: 'current', nowMs: wedMs }),
        (err) => err.status === 403
      );
      await assert.rejects(
        () => praiseMod.createUnifiedChildSettlementRequest({ child: junwoo, targetWeek: 'current', nowMs: wedMs }),
        (err) => err.status === 403
      );

      ctrl.state.selectedDate = '2026-12-30';
      ctrl.state.data = wedState;
      ctrl.state.loadedForKey = `${junwoo.id}:2026-12-30`;
      const wedHtml = ctrl.renderPanel();
      assert.ok(wedHtml.includes('data-action="cp-open-settle-req" disabled'), 'unified settlement request button must be disabled on weekday');
      assert.ok(!wedHtml.includes('cp-open-time-req'), 'legacy cramped 3-button layout must be consolidated');

      // 4) On Friday 17:30, UI enables unified request button and opens unified money+time request modal
      const friMs = Date.parse('2027-01-01T17:30:00+09:00');
      const friState = praiseMod.buildChildPraiseState(junwoo.id, '2027-01-01', friMs);
      assert.equal(friState.settlement_window.allowed, true);
      ctrl.state.selectedDate = '2027-01-01';
      ctrl.state.data = friState;
      ctrl.state.loadedForKey = `${junwoo.id}:2027-01-01`;
      const friHtml = ctrl.renderPanel();
      assert.ok(friHtml.includes('data-action="cp-open-settle-req" '), 'unified settlement request button must be enabled on Fri 17:00+');
      assert.ok(!friHtml.includes('data-action="cp-open-settle-req" disabled'));

      await ctrl.handleClick({ dataset: { action: 'cp-open-settle-req' } });
      const modalHtml = ctrl.renderModal();
      assert.ok(modalHtml.includes('data-action="cp-submit-settle-req"'));
      assert.ok(modalHtml.includes('시간을 반영할 주차 선택'));
      assert.ok(modalHtml.includes('data-action="cp-time-week" data-val="current"'));
      assert.ok(modalHtml.includes('data-action="cp-time-week" data-val="next"'));
    } finally {
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
    }
  });

  test('supports 7-day configurable Monday closing cycle (Tue~Mon praise week, rotated calendar, weekly quota, holiday early-open, and Mon 17:00 auto-settle) while keeping Mon~Sun game timer intact', async () => {
    const wcalMod = await import('../src/views/weeklyCalendar.js');
    dbMod.db.prepare('DELETE FROM praise_checks').run();
    dbMod.db.prepare('DELETE FROM money_settlements').run();
    dbMod.db.prepare('DELETE FROM time_requests').run();
    dbMod.db.prepare('DELETE FROM holidays').run();
    dbMod.db.prepare("DELETE FROM allowance_entries WHERE entry_type = 'regular' AND settlement_status = 'pending'").run();

    try {
      // Configure Monday (1) closing -> praise week runs Tue(2) ~ Mon(1), open Sat(6) 15:00, auto-request Mon(1) 17:00
      const cfgRes = await api('/api/parent/praise/auto-settle-settings', {
        method: 'PUT',
        cookie: parentCookie,
        body: {
          praise_cycle_end_day: 1, // Monday closing
          praise_settle_open_day: 6, // Saturday
          praise_settle_open_time_hhmm: '15:00',
          praise_settle_holiday_early_open: true,
          praise_auto_settle_enabled: true,
          praise_auto_settle_time_hhmm: '17:00',
        },
      });
      assert.equal(cfgRes.status, 200);
      assert.equal(cfgRes.json.auto_settle_settings.praise_cycle_end_day, 1);
      assert.equal(cfgRes.json.auto_settle_settings.praise_week_start_day, 2); // Tuesday

      // Rotated weekly calendar columns must start on Tuesday ('화') and end on Monday ('월')
      assert.deepEqual(wcalMod.getRotatedDowShort(2), ['화', '수', '목', '금', '토', '일', '월']);
      assert.equal(wcalMod.getWeekStartYmd('2027-01-04', 2), '2026-12-29'); // Mon Jan 4 belongs to Tue Dec 29 praise week!

      // Game timer snapshot on Monday Jan 4 must stay Mon~Sun ('2027-01-04'), while praise_week_start is '2026-12-29' (Tue~Mon)
      const monNoonMs = Date.parse('2027-01-04T12:00:00+09:00');
      const snap = dbMod.computeChildSnapshot(jiwoo.id, monNoonMs);
      assert.equal(snap.week.week_start, '2027-01-04');
      assert.equal(snap.week.praise_week_start, '2026-12-29');
      assert.equal(snap.week.praise_week_end, '2027-01-04');

      // Weekly target_count=2 item shares quota across Tue Dec 29 ~ Mon Jan 4 (Sunday Jan 3 + Monday Jan 4 = 2/2!)
      const wkItem = praiseMod.createPraiseItem(
        {
          child_id: jiwoo.id,
          title: '화~월 주2회 독서',
          cycle: 'weekly',
          target_count: 2,
          bonus_amount: 1500,
          bonus_minutes: 15,
          start_date: '2026-12-01',
        },
        '아빠'
      );
      praiseMod.upsertPraiseCheck({
        childId: jiwoo.id,
        itemId: wkItem.id,
        checkDate: '2026-12-30', // Wednesday
        result: 'achieved',
        actorRole: 'parent',
        actorName: '아빠',
      });
      praiseMod.upsertPraiseCheck({
        childId: jiwoo.id,
        itemId: wkItem.id,
        checkDate: '2027-01-04', // Monday (last day of Tue~Mon praise week!)
        result: 'achieved',
        actorRole: 'parent',
        actorName: '아빠',
      });
      // Attempting a 3rd check in the same Tue~Mon week (on Sunday Jan 3) must hit the 2/2 weekly quota!
      assert.throws(
        () =>
          praiseMod.upsertPraiseCheck({
            childId: jiwoo.id,
            itemId: wkItem.id,
            checkDate: '2027-01-03',
            result: 'achieved',
            actorRole: 'parent',
            actorName: '아빠',
          }),
        (err) => err.status === 409
      );

      // Settlement window: Friday Jan 1 18:00 is CLOSED (since open day is Saturday 15:00), unless Friday is a registered holiday!
      const fri18Ms = Date.parse('2027-01-01T18:00:00+09:00');
      assert.equal(praiseMod.buildChildPraiseState(jiwoo.id, '2027-01-01', fri18Ms).settlement_window.allowed, false);

      // Register Jan 1 as a holiday for Jiwoo -> holiday early-open opens the window immediately!
      dbMod.db
        .prepare(
          'INSERT INTO holidays (child_id, week_start, holiday_date, title, bonus_minutes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run(jiwoo.id, '2026-12-28', '2027-01-01', '신정 휴일', 60, '아빠', fri18Ms);
      const friHolidayWin = praiseMod.buildChildPraiseState(jiwoo.id, '2027-01-01', fri18Ms).settlement_window;
      assert.equal(friHolidayWin.allowed, true);
      assert.equal(friHolidayWin.is_holiday_early_open, true);

      // Saturday Jan 2 15:30 is normally open; Sunday Jan 3 17:00 does NOT trigger auto-settlement (closing day is Monday!)
      const sun17Ms = Date.parse('2027-01-03T17:00:00+09:00');
      const rSun = await praiseMod.runWeeklyAutoSettlementScheduler(sun17Ms);
      assert.equal(rSun.triggered, false);

      // Monday Jan 4 17:00 (closing day!) triggers auto-settlement for Tue Dec 29 ~ Mon Jan 4 praise week
      dbMod.db.prepare("UPDATE settings SET praise_auto_settle_last_week = '' WHERE id = 1").run();
      const mon17Ms = Date.parse('2027-01-04T17:00:00+09:00');
      const rMon = await praiseMod.runWeeklyAutoSettlementScheduler(mon17Ms);
      assert.equal(rMon.triggered, true);
      assert.equal(rMon.week_start, '2026-12-29');
      const jRes = rMon.results.find((r) => r.child_id === jiwoo.id);
      assert.ok(jRes?.settlement_id);
      assert.ok(jRes?.time_request_id);
    } finally {
      dbMod.db.prepare('DELETE FROM holidays').run();
      await api('/api/parent/praise/auto-settle-settings', {
        method: 'PUT',
        cookie: parentCookie,
        body: {
          praise_cycle_end_day: 0,
          praise_settle_open_day: 5,
          praise_settle_open_time_hhmm: '17:00',
          praise_settle_holiday_early_open: true,
          praise_auto_settle_enabled: true,
          praise_auto_settle_time_hhmm: '17:00',
        },
      });
    }
  });

  test('supports unified child settlement request, Saturday merge into open request, and re-request after partial settlement', async () => {
    dbMod.db.prepare('DELETE FROM praise_checks WHERE child_id = ?').run(junwoo.id);
    dbMod.db.prepare('DELETE FROM money_settlements WHERE child_id = ?').run(junwoo.id);
    dbMod.db.prepare('DELETE FROM time_requests WHERE child_id = ?').run(junwoo.id);

    const item = praiseMod.createPraiseItem(
      {
        child_id: junwoo.id,
        title: '통합요청·병합 테스트',
        cycle: 'daily',
        bonus_amount: 1000,
        bonus_minutes: 10,
        start_date: '2026-12-01',
      },
      '아빠'
    );

    const cThu = praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: item.id,
      checkDate: '2026-12-31',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });
    const cFri = praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: item.id,
      checkDate: '2027-01-01',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });

    // 1) Friday 18:00 unified request creates 1 money_settlement (2,000원) + 1 time_request (+20분)
    const fri18Ms = Date.parse('2027-01-01T18:00:00+09:00');
    const req1 = await praiseMod.createUnifiedChildSettlementRequest({
      child: junwoo,
      targetWeek: 'current',
      sourceDevice: 'child_ui',
      nowMs: fri18Ms,
    });
    assert.equal(req1.settlement.net_amount, 2000);
    assert.equal(req1.settlement.item_count, 2);
    assert.equal(req1.time_request.net_minutes, 20);

    // 2) New check approved on Saturday -> re-request merges into the SAME open settlement & time_request IDs!
    praiseMod.upsertPraiseCheck({
      childId: junwoo.id,
      itemId: item.id,
      checkDate: '2027-01-02',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });
    const sat12Ms = Date.parse('2027-01-02T12:00:00+09:00');
    const satStateBeforeMerge = praiseMod.buildChildPraiseState(junwoo.id, '2027-01-02', sat12Ms);
    assert.equal(satStateBeforeMerge.settlement_window.can_request, true);
    assert.equal(satStateBeforeMerge.settlement_window.already_requested_this_week, false);

    const req2 = await praiseMod.createUnifiedChildSettlementRequest({
      child: junwoo,
      targetWeek: 'current',
      sourceDevice: 'child_ui',
      nowMs: sat12Ms,
    });
    assert.equal(req2.settlement.id, req1.settlement.id, 'must merge into existing open money_settlement');
    assert.equal(req2.settlement.net_amount, 3000);
    assert.equal(req2.settlement.item_count, 3);
    assert.equal(req2.time_request.id, req1.time_request.id, 'must merge into existing open time_request');
    assert.equal(req2.time_request.net_minutes, 30);

    // 3) Parent partially settles ONLY cThu (1,000원 / +10분) -> remaining 2 items stay unsettled or can be re-requested without 1/week lock!
    const partialRes = await api('/api/parent/praise/settlements/execute', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        child_id: junwoo.id,
        settle_now: true,
        selected_money_check_ids: [cThu.id],
        selected_time_check_ids: [cThu.id],
        time_apply_mode: 'current',
      },
    });
    assert.equal(partialRes.status, 200);
    // Cancel remaining split open request to simulate child later re-requesting remaining items on Sunday
    const remOpen = dbMod.db
      .prepare("SELECT id FROM money_settlements WHERE child_id = ? AND status = 'requested'")
      .all(junwoo.id);
    for (const s of remOpen) {
      await praiseMod.reviewMoneySettlement({
        settlementId: s.id,
        decision: 'reject',
        rejectionReason: '일요일에 다시 요청',
        actorName: '아빠',
      });
    }
    const remTime = dbMod.db
      .prepare("SELECT id FROM time_requests WHERE child_id = ? AND status = 'requested'")
      .all(junwoo.id);
    for (const t of remTime) {
      await praiseMod.reviewTimeRequest({
        timeRequestId: t.id,
        decision: 'reject',
        rejectionReason: '일요일에 다시 요청',
        actorName: '아빠',
      });
    }

    const sun14Ms = Date.parse('2027-01-03T14:00:00+09:00');
    const sunWin = praiseMod.buildChildPraiseState(junwoo.id, '2027-01-03', sun14Ms).settlement_window;
    assert.equal(sunWin.can_request, true, 'partial settlement earlier in the week must not lock Sunday re-request');
    const req3 = await praiseMod.createUnifiedChildSettlementRequest({
      child: junwoo,
      targetWeek: 'next',
      sourceDevice: 'child_ui',
      nowMs: sun14Ms,
    });
    assert.equal(req3.settlement.net_amount, 2000);
    assert.equal(req3.time_request.net_minutes, 20);
    assert.ok(cFri.id);
  });

  test('supports one-click batch check approval with quota guard and clamps past-week time requests on Monday morning approval', async () => {
    dbMod.db.prepare('DELETE FROM praise_checks WHERE child_id = ?').run(jiwoo.id);
    dbMod.db.prepare('DELETE FROM time_requests WHERE child_id = ?').run(jiwoo.id);

    const quotaItem = praiseMod.createPraiseItem(
      {
        child_id: jiwoo.id,
        title: '일괄승인 주1회 항목',
        cycle: 'weekly',
        target_count: 1,
        bonus_amount: 500,
        bonus_minutes: 25,
        start_date: '2026-12-01',
      },
      '아빠'
    );

    // Insert 2 pending checks for a weekly target_count=1 item in the same week -> batch review approves 1 and skips 1
    const ckA = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: quotaItem.id,
      checkDate: '2026-12-29',
      result: 'achieved',
      actorRole: 'child',
      actorName: jiwoo.name,
    });
    // Temporarily raise target_count to 2 to simulate concurrent pending submissions, then set back to 1 before batch approval
    dbMod.db.prepare('UPDATE praise_items SET target_count = 2 WHERE id = ?').run(quotaItem.id);
    const ckB = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: quotaItem.id,
      checkDate: '2026-12-30',
      result: 'achieved',
      actorRole: 'child',
      actorName: jiwoo.name,
    });
    dbMod.db.prepare('UPDATE praise_items SET target_count = 1 WHERE id = ?').run(quotaItem.id);

    const batchRes = await api('/api/parent/praise/checks/batch-review', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: jiwoo.id },
    });
    assert.equal(batchRes.status, 200);
    assert.equal(batchRes.json.approved_count, 1);
    assert.equal(batchRes.json.skipped_quota_count, 1);
    assert.equal(dbMod.db.prepare('SELECT confirm_status FROM praise_checks WHERE id = ?').get(ckA.id).confirm_status, 'approved');
    assert.equal(dbMod.db.prepare('SELECT confirm_status FROM praise_checks WHERE id = ?').get(ckB.id).confirm_status, 'pending');

    // Sunday evening child requests 'current' game week ('2026-12-28'), but parent approves on Monday morning ('2027-01-04') after rollover!
    const sun18Ms = Date.parse('2027-01-03T18:00:00+09:00');
    const tReq = await praiseMod.createTimeRequest({
      child: jiwoo,
      targetWeek: 'current',
      sourceDevice: 'child_ui',
      nowMs: sun18Ms,
    });
    assert.equal(tReq.target_week_start, '2026-12-28');

    const mon09Ms = Date.parse('2027-01-04T09:00:00+09:00');
    // Ensure new Monday weekly ledger exists (simulating Monday 00:00 rollover)
    dbMod.computeChildSnapshot(jiwoo.id, mon09Ms);
    const beforeMonAllowed = dbMod.computeWeekBalance(jiwoo.id, '2027-01-04', mon09Ms).totalAllowedMinutes;

    const approvedReq = await praiseMod.reviewTimeRequest({
      timeRequestId: tReq.id,
      decision: 'approve',
      actorName: '아빠',
      nowMs: mon09Ms,
    });
    assert.equal(approvedReq.time_request.target_week_start, '2027-01-04', 'must clamp closed past week to current open Monday ledger');
    const afterMonAllowed = dbMod.computeWeekBalance(jiwoo.id, '2027-01-04', mon09Ms).totalAllowedMinutes;
    assert.equal(afterMonAllowed, beforeMonAllowed + 25);
  });

  test('parentPraiseView renders batch-approve bar, 1-week vs 6-week calendar summary, and responsive mobile cards for allowance and audit', async () => {
    const prevStorage = globalThis.localStorage;
    const store = new Map();
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    try {
      const { createParentPraiseController } = await import('../src/views/parentPraiseView.js');
      const ctrl = createParentPraiseController({
        getChildren: () => [jiwoo, junwoo],
        getOverviewSettings: () => ({
          praise_cycle_end_day: 1,
          praise_week_start_day: 2,
          praise_settle_open_day: 6,
          praise_settle_open_time_hhmm: '15:00',
          praise_auto_settle_enabled: true,
          praise_auto_settle_time_hhmm: '17:00',
        }),
        getRender: () => () => {},
        onReloadOverview: async () => {},
      });
      ctrl.state.initialized = true;

      // 1) Inbox batch-approve bar + unified settlement hub
      ctrl.state.subTab = 'inbox';
      ctrl.state.inboxPanelMode = 'review';
      ctrl.state.inbox = {
        summary: { check_confirms: 2, item_requests: 0, money_settlements: 1, time_requests: 0, regular_allowances: 0, total: 3 },
        check_confirms: [
          { id: 501, child_id: jiwoo.id, child_name: jiwoo.name, check_date: '2026-12-30', result: 'achieved', snapshot_title: '독서', snapshot_bonus_amount: 500, snapshot_bonus_minutes: 0 },
          { id: 502, child_id: junwoo.id, child_name: junwoo.name, check_date: '2026-12-30', result: 'achieved', snapshot_title: '방정리', snapshot_bonus_amount: 500, snapshot_bonus_minutes: 10 },
        ],
        item_requests: [],
        money_settlements: [{ id: 601, child_id: jiwoo.id, child_name: jiwoo.name, net_amount: 1500, item_count: 2 }],
        time_requests: [],
        pending_regular_entries: [],
        manual_settle_candidates: [
          {
            child_id: jiwoo.id,
            child_name: jiwoo.name,
            pending_check_count: 1,
            pending_check_money_net: 500,
            unsettled_check_count: 0,
            unsettled_net_amount: 0,
            requested_settlement_count: 1,
            requested_settlement_net: 1500,
            pending_regular_amount: 0,
          },
        ],
      };
      const inboxHtml = ctrl.renderPanel();
      assert.ok(inboxHtml.includes('pp-batch-approve-checks'));
      assert.ok(inboxHtml.includes('전체 2건 한 번에 승인'));
      assert.ok(inboxHtml.includes('통합 정산 허브'));
      assert.ok(inboxHtml.includes('요청 도착'));
      assert.ok(inboxHtml.includes('화~월 · 오픈 토 15:00'));

      // 2) History calendar: 1-week collapsed shows '주간 합계', 6-week expanded shows '월 전체'
      ctrl.state.subTab = 'history';
      ctrl.state.historyViewMode = 'calendar';
      ctrl.state.calendarAllSummaryRows = [
        { id: 1, child_id: jiwoo.id, check_date: '2026-12-30', result: 'achieved', confirm_status: 'approved', snapshot_bonus_amount: 1000, snapshot_bonus_minutes: 0 },
        { id: 2, child_id: jiwoo.id, check_date: '2026-12-10', result: 'achieved', confirm_status: 'approved', snapshot_bonus_amount: 2000, snapshot_bonus_minutes: 0 },
      ];
      const collapsedHistHtml = ctrl.renderPanel();
      assert.ok(collapsedHistHtml.includes('주간 합계'), 'collapsed 1-week calendar must display weekly summary');
      await ctrl.handleClick({ dataset: { action: 'pp-wcal-toggle' } }, {});
      const expandedHistHtml = ctrl.renderPanel();
      assert.ok(expandedHistHtml.includes('월 전체'), 'expanded 6-week calendar must display monthly summary');

      // 3) Allowance & Audit mobile cards
      ctrl.state.subTab = 'allowance';
      ctrl.state.allowance = {
        balances: [{ child_id: jiwoo.id, child_name: jiwoo.name, balance: 5000 }],
        rules: [],
        entries: [
          { id: 701, child_id: jiwoo.id, child_name: jiwoo.name, entry_date: '2026-12-30', entry_type: 'gift', title: '새해 용돈', amount: 5000, settlement_status: 'settled', source_person: '할머니' },
        ],
        totals: { irregular: 5000, praise_bonus: 0, expense: 0 },
      };
      const allowHtml = ctrl.renderPanel();
      assert.ok(allowHtml.includes('records-table-mobile'));
      assert.ok(allowHtml.includes('praise-mobile-card'));

      ctrl.state.subTab = 'audit';
      ctrl.state.auditLogs = [
        { id: 801, created_at: Date.now(), requested_by_name: jiwoo.name, actor_name: '아빠', source: 'web_ui', entity_type: 'praise_check', action: 'approve', before_json: '{}', after_json: '{}' },
      ];
      const auditHtml = ctrl.renderPanel();
      assert.ok(auditHtml.includes('records-table-mobile'));
      assert.ok(auditHtml.includes('praise-mobile-card'));
    } finally {
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
    }
  });

  test('notifies child phone and tablet once per praise cycle when the settlement request window opens', async () => {
    const cfgRes = await api('/api/parent/praise/auto-settle-settings', {
      method: 'PUT',
      cookie: parentCookie,
      body: {
        praise_cycle_end_day: 0,
        praise_settle_open_day: 5,
        praise_settle_open_time_hhmm: '17:00',
        praise_settle_holiday_early_open: true,
        praise_auto_settle_enabled: true,
        praise_auto_settle_time_hhmm: '17:00',
      },
    });
    assert.equal(cfgRes.status, 200);
    dbMod.db.prepare('DELETE FROM holidays').run();
    dbMod.db.prepare('DELETE FROM praise_window_notices').run();
    dbMod.db.prepare("UPDATE settings SET praise_auto_settle_last_week = '' WHERE id = 1").run();

    const item = praiseMod.createPraiseItem(
      {
        child_id: jiwoo.id,
        title: '정산 오픈 알림 테스트',
        cycle: 'daily',
        target_count: 1,
        bonus_amount: 700,
        bonus_minutes: 7,
        start_date: '2027-02-01',
      },
      '아빠'
    );
    praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: item.id,
      checkDate: '2027-02-03',
      result: 'achieved',
      actorRole: 'parent',
      actorName: '아빠',
    });

    const logCount = () =>
      Number(
        dbMod.db
          .prepare("SELECT COUNT(*) AS c FROM notifications_log WHERE child_id = ? AND event_type = 'praise_settle_window_open'")
          .get(jiwoo.id).c
      );
    const sentFor = (r) => r.sent.filter((x) => x.child_id === jiwoo.id);
    const before = logCount();

    // Before open (Thu evening, Fri 16:59): nothing
    assert.equal(sentFor(await praiseMod.runSettlementWindowOpenNotifier(Date.parse('2027-02-04T20:00:00+09:00'))).length, 0);
    assert.equal(sentFor(await praiseMod.runSettlementWindowOpenNotifier(Date.parse('2027-02-05T16:59:00+09:00'))).length, 0);

    // Fri 17:00: exactly one alert for this praise week
    const r1 = sentFor(await praiseMod.runSettlementWindowOpenNotifier(Date.parse('2027-02-05T17:00:00+09:00')));
    assert.equal(r1.length, 1);
    assert.equal(r1[0].week_start, '2027-02-01');
    assert.equal(logCount(), before + 1);
    const logRow = dbMod.db
      .prepare("SELECT title, body FROM notifications_log WHERE child_id = ? AND event_type = 'praise_settle_window_open' ORDER BY id DESC LIMIT 1")
      .get(jiwoo.id);
    assert.ok(logRow.title.includes('정산 요청 시간'));
    assert.ok(logRow.body.includes('일요일 17:00 자동 정산 전까지'));

    // Later ticks in the same week: no duplicates
    assert.equal(sentFor(await praiseMod.runSettlementWindowOpenNotifier(Date.parse('2027-02-05T17:05:00+09:00'))).length, 0);
    assert.equal(sentFor(await praiseMod.runSettlementWindowOpenNotifier(Date.parse('2027-02-06T10:00:00+09:00'))).length, 0);
    assert.equal(logCount(), before + 1);

    // Next praise week opens again -> one more alert
    const r2 = sentFor(await praiseMod.runSettlementWindowOpenNotifier(Date.parse('2027-02-12T17:00:10+09:00')));
    assert.equal(r2.length, 1);
    assert.equal(r2[0].week_start, '2027-02-08');

    // Push targeting for child alerts covers child phone + tablet subscriptions, never parent subscriptions
    const subs = dbMod.getTargetPushSubscriptionsForChildAlert(jiwoo.id, null, { ignoreAppNotifyGate: true });
    assert.ok(subs.every((s) => s.role === 'child' || s.role === 'tablet'));

    dbMod.db.prepare('DELETE FROM praise_checks WHERE item_id = ?').run(item.id);
    dbMod.db.prepare('DELETE FROM praise_items WHERE id = ?').run(item.id);
  });

  test('validates per-item reminder fields and enforces child override permissions', async () => {
    // Missing time when remind_enabled=1 -> 400
    const badNoTime = await api('/api/parent/praise/items', {
      method: 'POST',
      cookie: parentCookie,
      body: { title: '알림시간누락', bonus_amount: 500, remind_enabled: true, remind_time_hhmm: '' },
    });
    assert.equal(badNoTime.status, 400);

    // Invalid HH:MM -> 400
    const badTime = await api('/api/parent/praise/items', {
      method: 'POST',
      cookie: parentCookie,
      body: { title: '잘못된시각', bonus_amount: 500, remind_enabled: true, remind_time_hhmm: '25:00' },
    });
    assert.equal(badTime.status, 400);

    // Empty days -> 400
    const badDays = await api('/api/parent/praise/items', {
      method: 'POST',
      cookie: parentCookie,
      body: { title: '요일누락', bonus_amount: 500, remind_enabled: true, remind_time_hhmm: '19:00', remind_days: '' },
    });
    assert.equal(badDays.status, 400);

    // Invalid target -> 400
    const badTarget = await api('/api/parent/praise/items', {
      method: 'POST',
      cookie: parentCookie,
      body: { title: '잘못된대상', bonus_amount: 500, remind_enabled: true, remind_time_hhmm: '19:00', remind_target: 'grandpa' },
    });
    assert.equal(badTarget.status, 400);

    // Valid shared item without category (optional backward compat)
    const sharedRes = await api('/api/parent/praise/items', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        child_id: null,
        title: '공통 알림 테스트',
        bonus_amount: 500,
        remind_enabled: true,
        remind_time_hhmm: '20:30',
        remind_days: '5,1,3,1',
        remind_target: 'child',
      },
    });
    assert.equal(sharedRes.status, 201);
    const sharedItem = sharedRes.json.item;
    assert.equal(sharedItem.remind_days, '1,3,5');
    assert.equal(sharedItem.remind_target, 'child');

    // Parent-only item
    const parentOnlyRes = await api('/api/parent/praise/items', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        child_id: jiwoo.id,
        title: '부모전용 알림 테스트',
        bonus_amount: 500,
        remind_enabled: true,
        remind_time_hhmm: '21:00',
        remind_target: 'parent',
      },
    });
    assert.equal(parentOnlyRes.status, 201);
    const parentOnlyItem = parentOnlyRes.json.item;

    // Junwoo-only item
    const junwooOnlyRes = await api('/api/parent/praise/items', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        child_id: junwoo.id,
        title: '준우전용 알림 테스트',
        bonus_amount: 500,
        remind_enabled: true,
        remind_time_hhmm: '19:00',
        remind_target: 'child',
      },
    });
    assert.equal(junwooOnlyRes.status, 201);
    const junwooOnlyItem = junwooOnlyRes.json.item;

    // Jiwoo overrides shared item -> Junwoo unaffected
    const ovRes = await api(`/api/child/${jiwoo.access_token}/praise/items/${sharedItem.id}/reminder`, {
      method: 'PUT',
      body: { remind_enabled: true, remind_time_hhmm: '21:15' },
    });
    assert.equal(ovRes.status, 200);
    assert.equal(ovRes.json.reminder.remind_time_hhmm, '21:15');
    assert.equal(ovRes.json.reminder.has_remind_override, true);

    const junwooState = await api(`/api/child/${junwoo.access_token}/praise/state`);
    const junwooShared = junwooState.json.items.find((x) => x.id === sharedItem.id);
    assert.equal(junwooShared.remind_time_hhmm, '20:30');
    assert.equal(junwooShared.has_remind_override, false);

    // Parent GET includes child_reminders
    const parentItemsRes = await api('/api/parent/praise/items', { cookie: parentCookie });
    const parentShared = parentItemsRes.json.items.find((x) => x.id === sharedItem.id);
    assert.equal(parentShared.remind_enabled, true);
    assert.equal(parentShared.child_reminders.length, 1);
    assert.equal(parentShared.child_reminders[0].child_id, jiwoo.id);
    assert.equal(parentShared.child_reminders[0].remind_time_hhmm, '21:15');

    // Jiwoo cannot edit parent-only item or Junwoo's item -> 403
    const blockParentOnly = await api(`/api/child/${jiwoo.access_token}/praise/items/${parentOnlyItem.id}/reminder`, {
      method: 'PUT',
      body: { remind_enabled: false },
    });
    assert.equal(blockParentOnly.status, 403);

    const blockOtherChild = await api(`/api/child/${jiwoo.access_token}/praise/items/${junwooOnlyItem.id}/reminder`, {
      method: 'PUT',
      body: { remind_enabled: false },
    });
    assert.equal(blockOtherChild.status, 403);

    // Reset Jiwoo override -> back to parent default
    const resetRes = await api(`/api/child/${jiwoo.access_token}/praise/items/${sharedItem.id}/reminder`, {
      method: 'DELETE',
    });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.reminder.remind_time_hhmm, '20:30');
    assert.equal(resetRes.json.reminder.has_remind_override, false);

    dbMod.db.prepare('DELETE FROM praise_items WHERE id IN (?, ?, ?)').run(sharedItem.id, parentOnlyItem.id, junwooOnlyItem.id);
  });

  test('runs per-item reminder scheduler with day filter, 15m window, dedup, and goal skip', async () => {
    dbMod.db.prepare('DELETE FROM praise_item_reminder_logs').run();

    // Daily weekday item (Mon-Fri 19:00) for Jiwoo
    const dailyItem = praiseMod.createPraiseItem(
      {
        child_id: jiwoo.id,
        title: '평일 저녁 알림',
        cycle: 'daily',
        bonus_amount: 500,
        start_date: '2027-03-01',
        remind_enabled: true,
        remind_time_hhmm: '19:00',
        remind_days: '1,2,3,4,5',
        remind_target: 'child',
      },
      '아빠'
    );

    // Weekly target=2 item (everyday 18:00) for Jiwoo
    const weeklyItem = praiseMod.createPraiseItem(
      {
        child_id: jiwoo.id,
        title: '주2회 운동 알림',
        cycle: 'weekly',
        target_count: 2,
        bonus_amount: 1000,
        start_date: '2027-03-01',
        remind_enabled: true,
        remind_time_hhmm: '18:00',
        remind_days: '0,1,2,3,4,5,6',
        remind_target: 'both',
      },
      '아빠'
    );

    // 2027-03-01 is Monday
    // Before 19:00 -> skipped
    assert.equal(
      (await praiseMod.runPraiseItemReminders(Date.parse('2027-03-01T18:59:00+09:00'))).sent.filter((x) => x.item_id === dailyItem.id).length,
      0
    );
    // Weekend (2027-03-06 Saturday) -> skipped by weekday filter
    assert.equal(
      (await praiseMod.runPraiseItemReminders(Date.parse('2027-03-06T19:00:00+09:00'))).sent.filter((x) => x.item_id === dailyItem.id).length,
      0
    );
    // After 15m window (19:15) -> skipped
    assert.equal(
      (await praiseMod.runPraiseItemReminders(Date.parse('2027-03-01T19:15:00+09:00'))).sent.filter((x) => x.item_id === dailyItem.id).length,
      0
    );

    // Inside catch-up window (Mon 19:04) -> sent once
    const s1 = (await praiseMod.runPraiseItemReminders(Date.parse('2027-03-01T19:04:00+09:00'))).sent.filter((x) => x.item_id === dailyItem.id);
    assert.equal(s1.length, 1);
    assert.equal(s1[0].remind_target, 'child');
    // Second tick same day/time -> deduped
    const s2 = (await praiseMod.runPraiseItemReminders(Date.parse('2027-03-01T19:05:00+09:00'))).sent.filter((x) => x.item_id === dailyItem.id);
    assert.equal(s2.length, 0);

    // Changing time to 20:30 allows re-firing at 20:30
    praiseMod.upsertChildItemReminder({
      child: jiwoo,
      itemId: dailyItem.id,
      body: { remind_enabled: true, remind_time_hhmm: '20:30' },
    });
    const s3 = (await praiseMod.runPraiseItemReminders(Date.parse('2027-03-01T20:30:00+09:00'))).sent.filter((x) => x.item_id === dailyItem.id);
    assert.equal(s3.length, 1);

    // On Tuesday, if already checked -> skip
    const tueCk = praiseMod.upsertPraiseCheck({
      childId: jiwoo.id,
      itemId: dailyItem.id,
      checkDate: '2027-03-02',
      result: 'achieved',
      actorRole: 'child',
      actorName: jiwoo.name,
    });
    assert.equal(
      (await praiseMod.runPraiseItemReminders(Date.parse('2027-03-02T20:30:00+09:00'))).sent.filter((x) => x.item_id === dailyItem.id).length,
      0
    );
    // If rejected -> remind again
    dbMod.db.prepare("UPDATE praise_checks SET confirm_status = 'rejected' WHERE id = ?").run(tueCk.id);
    assert.equal(
      (await praiseMod.runPraiseItemReminders(Date.parse('2027-03-02T20:31:00+09:00'))).sent.filter((x) => x.item_id === dailyItem.id).length,
      1
    );

    // Weekly target=2 met on Mon+Tue -> Wed skipped
    praiseMod.upsertPraiseCheck({ childId: jiwoo.id, itemId: weeklyItem.id, checkDate: '2027-03-01', result: 'achieved', actorRole: 'parent', actorName: '아빠' });
    praiseMod.upsertPraiseCheck({ childId: jiwoo.id, itemId: weeklyItem.id, checkDate: '2027-03-02', result: 'achieved', actorRole: 'parent', actorName: '아빠' });
    assert.equal(
      (await praiseMod.runPraiseItemReminders(Date.parse('2027-03-03T18:00:00+09:00'))).sent.filter((x) => x.item_id === weeklyItem.id).length,
      0
    );

    dbMod.db.prepare('DELETE FROM praise_checks WHERE item_id IN (?, ?)').run(dailyItem.id, weeklyItem.id);
    dbMod.db.prepare('DELETE FROM praise_items WHERE id IN (?, ?)').run(dailyItem.id, weeklyItem.id);
  });

  test('renders exact settlement window range, hides category UI, and shows compact bell icon and child edit button', async () => {
    const win = praiseMod.getSettlementWindowStatus(jiwoo.id, Date.parse('2027-02-03T12:00:00+09:00'));
    assert.ok(win.window_range_label.includes('2/5(금) 17:00'));
    assert.ok(win.window_range_label.includes('2/7(일) 17:00'));
    assert.ok(win.label.includes('2/5(금) 17:00 ~ 2/7(일) 17:00'));

    const { createParentPraiseController } = await import('../src/views/parentPraiseView.js');
    const { createChildPraiseController } = await import('../src/views/childPraiseView.js');

    const prevStorage = globalThis.localStorage;
    const mem = new Map();
    globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
    try {
      const pCtrl = createParentPraiseController({ getChildren: () => [jiwoo, junwoo], getRender: () => () => {} });
      pCtrl.state.initialized = true;
      pCtrl.state.subTab = 'items';
      pCtrl.state.items = [
        { id: 901, child_id: null, child_name: null, title: '양치 알림 항목', category: '생활', description: '', cycle: 'daily', target_count: 1, bonus_amount: 500, bonus_minutes: 0, penalty_amount: 0, penalty_minutes: 0, start_date: '2027-01-01', end_date: null, is_active: true, remind_enabled: true, remind_time_hhmm: '20:30', remind_days: '0,1,2,3,4,5,6', remind_target: 'child', child_reminders: [] },
      ];
      const listHtml = pCtrl.renderPanel();
      assert.ok(listHtml.includes('praise-item-remind-dot'));
      assert.ok(!listHtml.includes('분류 / 항목명'));

      pCtrl.state.itemDraft = { id: 901, child_id: 'all', title: '양치 알림 항목', description: '', category: '생활', bonus_amount: 500, bonus_minutes: 0, penalty_amount: 0, penalty_minutes: 0, cycle: 'daily', target_count: 1, start_date: '2027-01-01', end_date: '', requires_parent_confirm: true, remind_enabled: true, remind_time_hhmm: '20:30', remind_days: [1, 2, 3, 4, 5], remind_target: 'both' };
      pCtrl.state.modal = { type: 'item' };
      const modalHtml = pCtrl.renderModal();
      assert.ok(!modalHtml.includes('pp-item-cat'));
      assert.ok(modalHtml.includes('praise-remind-box'));
      assert.ok(modalHtml.includes('pp-toggle-item-remind'));

      const cCtrl = createChildPraiseController({ getApiBase: () => `/api/child/${jiwoo.access_token}`, getChildInfo: () => jiwoo, getRender: () => () => {} });
      cCtrl.state.loadedForKey = `${jiwoo.id}:${cCtrl.state.selectedDate}`;
      cCtrl.state.section = 'checklist';
      cCtrl.state.data = praiseMod.buildChildPraiseState(jiwoo.id, '2027-02-03', Date.parse('2027-02-03T12:00:00+09:00'));
      cCtrl.state.data.items = [
        { id: 901, child_id: null, title: '양치 알림 항목', cycle: 'daily', target_count: 1, bonus_amount: 500, bonus_minutes: 0, penalty_amount: 0, penalty_minutes: 0, default_remind_enabled: true, default_remind_time_hhmm: '20:30', remind_enabled: true, remind_time_hhmm: '21:00', remind_days: '0,1,2,3,4,5,6', remind_target: 'child', has_remind_override: true, today_check: null },
        { id: 902, child_id: jiwoo.id, title: '부모전용 체크', cycle: 'daily', target_count: 1, bonus_amount: 500, bonus_minutes: 0, penalty_amount: 0, penalty_minutes: 0, default_remind_enabled: true, default_remind_time_hhmm: '21:00', remind_enabled: true, remind_time_hhmm: '21:00', remind_days: '0,1,2,3,4,5,6', remind_target: 'parent', has_remind_override: false, today_check: null },
      ];
      const childHtml = cCtrl.renderPanel();
      assert.ok(childHtml.includes('2/5(금) 17:00 ~ 2/7(일) 17:00'));
      assert.ok(childHtml.includes('praise-child-remind-btn is-override'));
      assert.ok(childHtml.includes('praise-child-remind-readonly'));

      await cCtrl.handleClick({ dataset: { action: 'cp-open-remind', itemId: '901' } }, {});
      const childModalHtml = cCtrl.renderModal();
      assert.ok(childModalHtml.includes('내 알림 설정'));
      assert.ok(childModalHtml.includes('cp-save-remind'));
      assert.ok(childModalHtml.includes('cp-reset-remind'));
    } finally {
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
    }
  });
});
