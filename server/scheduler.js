import {
  db,
  getAllChildren,
  getSettings,
  ensureWeekLedger,
  computeWeekBalance,
  computeChildSnapshot,
} from './db.js';
import {
  getWeekStart,
  getNextWeekStart,
  getWeekUtcRange,
  getKstParts,
  formatWeekRangeKo,
  isSundayAfter20Kst,
  formatDurationKo,
  formatMinutesKo,
  OVERTIME_GRACE_SECONDS,
  computeOvertimeSeconds,
} from './time.js';
import { dispatchEventAlerts } from './push.js';
import { speechOvertimeRepeat, speechTimeUp, speechWarning } from './speech.js';
import {
  runRegularAllowanceScheduler,
  runWeeklyAutoSettlementScheduler,
  runPraisePendingReminderIfNeeded,
  runSettlementWindowOpenNotifier,
  runPraiseItemReminders,
} from './praise.js';

let tickInFlight = false;

export async function runWeeklyRolloverIfNeeded(nowMs = Date.now(), broadcast = null) {
  const currentWeekStart = getWeekStart(nowMs);
  const unclosed = db
    .prepare(
      `SELECT wl.*, c.name AS child_name, c.access_token AS child_token
       FROM weekly_ledgers wl
       JOIN children c ON c.id = wl.child_id
       WHERE wl.week_start < ? AND wl.closed_at IS NULL
       ORDER BY wl.week_start ASC, wl.child_id ASC`
    )
    .all(currentWeekStart);

  if (unclosed.length === 0) return [];

  const summaryLines = [];

  for (const ledger of unclosed) {
    const prevWeekStart = ledger.week_start;
    const { endMs: weekEndMs } = getWeekUtcRange(prevWeekStart);

    // Force-close any running session left open across Sunday midnight at exact 23:59:59/00:00 boundary
    const openSessions = db
      .prepare("SELECT * FROM sessions WHERE child_id = ? AND week_start = ? AND status = 'running'")
      .all(ledger.child_id, prevWeekStart);

    for (const s of openSessions) {
      const durationSeconds = Math.max(0, Math.floor((weekEndMs - s.started_at) / 1000));
      const finalDetail = s.planned_detail
        ? `${s.planned_detail} (주간 마감 자동 종료)`
        : '(주간 마감 자동 종료)';
      db.prepare(
        `UPDATE sessions
         SET ended_at = ?, duration_seconds = ?, status = 'force_ended', ended_by = 'system_week_reset',
             final_category = COALESCE(final_category, category),
             final_detail = COALESCE(final_detail, ?)
         WHERE id = ?`
      ).run(weekEndMs, durationSeconds, finalDetail, s.id);
    }

    const balance = computeWeekBalance(ledger.child_id, prevWeekStart, weekEndMs);
    const finalRemainingMinutes = Math.round(balance.remainingSeconds / 60);

    db.prepare(
      `UPDATE weekly_ledgers
       SET closed_at = ?, final_remaining_minutes = ?
       WHERE id = ?`
    ).run(nowMs, finalRemainingMinutes, ledger.id);

    const nextWeekStart = getNextWeekStart(prevWeekStart);
    const nextLedger = ensureWeekLedger(ledger.child_id, nextWeekStart, nowMs);

    const shouldApplyCarryover = ledger.carryover_choice_next_week === 'apply' && finalRemainingMinutes !== 0;

    if (shouldApplyCarryover && nextLedger) {
      const existingCarryoverAdj = db
        .prepare("SELECT id FROM adjustments WHERE child_id = ? AND week_start = ? AND kind = 'carryover'")
        .get(ledger.child_id, nextWeekStart);

      if (!existingCarryoverAdj) {
        db.prepare(
          `UPDATE weekly_ledgers
           SET carryover_minutes = ?, carryover_source_week = ?
           WHERE id = ?`
        ).run(finalRemainingMinutes, prevWeekStart, nextLedger.id);

        const weekLabel = formatWeekRangeKo(prevWeekStart);
        const reason =
          finalRemainingMinutes > 0
            ? `지난주(${weekLabel}) 잔여 시간 이월`
            : `지난주(${weekLabel}) 초과 시간 차감 이월`;

        db.prepare(
          `INSERT INTO adjustments (child_id, week_start, delta_minutes, reason, kind, created_by, created_at)
           VALUES (?, ?, ?, ?, 'carryover', ?, ?)`
        ).run(
          ledger.child_id,
          nextWeekStart,
          finalRemainingMinutes,
          reason,
          ledger.carryover_decided_by || '부모',
          weekEndMs
        );
      }
    }

    if (nextWeekStart === currentWeekStart) {
      const carryNote = shouldApplyCarryover
        ? ` (${finalRemainingMinutes > 0 ? `+${finalRemainingMinutes}분` : `${finalRemainingMinutes}분`} 이월)`
        : ' (이월 없음)';
      const snap = computeChildSnapshot(ledger.child_id, nowMs);
      summaryLines.push(`${ledger.child_name}: ${snap.week.total_allowed_minutes}분${carryNote}`);
    }
  }

  if (summaryLines.length > 0) {
    await dispatchEventAlerts({
      childId: null,
      eventType: 'weekly_reset',
      title: '새 주간 약속 수첩이 시작되었어요',
      body: summaryLines.join(' · '),
      targetParents: true,
      targetChild: false,
      tag: `weekly-reset-${currentWeekStart}`,
      parentUrl: '/parent?mode=timer&tab=overview',
      webhookPayload: { week_start: currentWeekStart, summary: summaryLines },
    });
  }

  if (broadcast) broadcast(null);
  return summaryLines;
}

export async function checkRunningSessions(nowMs = Date.now(), broadcast = null) {
  const settings = getSettings();
  const intervalMinutes = Math.max(1, Number(settings?.overtime_interval_minutes || 5));

  const running = db
    .prepare(
      `SELECT s.*, c.name AS child_name, c.access_token AS child_token
       FROM sessions s
       JOIN children c ON c.id = s.child_id
       WHERE s.status = 'running'`
    )
    .all();

  if (running.length === 0) return;

  let anyUpdated = false;

  for (const s of running) {
    const elapsedSeconds = Math.max(0, Math.floor((nowMs - s.started_at) / 1000));
    const plannedSeconds = s.planned_minutes * 60;
    const remainingPlannedSeconds = plannedSeconds - elapsedSeconds;
    const rawOverSeconds = Math.max(0, elapsedSeconds - plannedSeconds);
    const overtimeSeconds = computeOvertimeSeconds(elapsedSeconds, s.planned_minutes);
    const catLabel = s.category === 'game' ? '게임' : '미디어';
    const endKst = getKstParts(s.planned_end_at);
    const sentKst = getKstParts(nowMs);

    const snap = computeChildSnapshot(s.child_id, nowMs);
    const weeklyRemainingMin = snap ? snap.week.remaining_minutes_rounded : 0;

    // 1. Check end time & overtime repeat buckets first so catch-up doesn't fire stale pre-warnings
    if (remainingPlannedSeconds <= 0) {
      const bucket = overtimeSeconds > 0 ? Math.floor(overtimeSeconds / (intervalMinutes * 60)) : 0;

      if (!s.notified_due) {
        const newBucket = Math.max(s.last_overtime_bucket || 0, bucket);
        db.prepare(
          `UPDATE sessions
           SET notified_warn_10 = 1, notified_warn_5 = 1, notified_due = 1, last_overtime_bucket = ?
           WHERE id = ?`
        ).run(newBucket, s.id);
        anyUpdated = true;

        const inGrace = rawOverSeconds <= OVERTIME_GRACE_SECONDS;
        const dueTitle = inGrace
          ? `⏰ ${s.child_name} · 사용 종료 시간 (${endKst.hhmm})`
          : `⚠️ ${s.child_name} · 시간 종료 경고 (${endKst.hhmm})`;
        const dueBody = inGrace
          ? `${catLabel}(${s.planned_minutes}분) 예정 시간이 끝났습니다. 1분 이내에 종료하면 정상 종료로 처리됩니다.`
          : `${catLabel}(${s.planned_minutes}분) 예정 시간이 지났습니다. (초과 ${formatDurationKo(overtimeSeconds)}) 지금 사용을 종료하세요.`;
        await dispatchEventAlerts({
          childId: s.child_id,
          childName: s.child_name,
          childToken: s.child_token,
          startedTabletId: s.started_tablet_id || null,
          eventType: 'overtime_reached',
          title: dueTitle,
          body: dueBody,
          speech: speechTimeUp({ childName: s.child_name, catLabel, inGrace, overtimeSeconds }),
          targetParents: true,
          targetChild: true,
          tag: `session-overtime-${s.id}`,
          parentUrl: '/parent?mode=timer&tab=overview',
          childQuery: 'mode=timer',
          webhookPayload: {
            category: s.category,
            planned_minutes: s.planned_minutes,
            planned_end_time_kst: endKst.hhmm,
            sent_time_kst: sentKst.hhmm,
            elapsed_seconds: elapsedSeconds,
            overtime_seconds: overtimeSeconds,
            in_grace_period: inGrace,
            grace_seconds: OVERTIME_GRACE_SECONDS,
            weekly_remaining_minutes: weeklyRemainingMin,
            started_device: s.started_device_label || undefined,
          },
        });
      } else if (overtimeSeconds > 0 && bucket >= 1 && bucket > (s.last_overtime_bucket || 0)) {
        db.prepare('UPDATE sessions SET last_overtime_bucket = ? WHERE id = ?').run(bucket, s.id);
        anyUpdated = true;

        const overMinutes = Math.floor(overtimeSeconds / 60);
        const totalMinutes = Math.floor(elapsedSeconds / 60);
        await dispatchEventAlerts({
          childId: s.child_id,
          childName: s.child_name,
          childToken: s.child_token,
          startedTabletId: s.started_tablet_id || null,
          eventType: 'overtime_repeat',
          title: `🚨 ${s.child_name} · 초과 ${overMinutes}분 (${endKst.hhmm} 종료)`,
          body: `예정 시간(${s.planned_minutes}분, ${endKst.hhmm} 종료)보다 ${formatMinutesKo(overMinutes)} 초과했습니다. 총 ${totalMinutes}분 경과.`,
          speech: speechOvertimeRepeat({ childName: s.child_name, catLabel, overMinutes }),
          targetParents: true,
          targetChild: true,
          tag: `session-overtime-${s.id}`,
          parentUrl: '/parent?mode=timer&tab=overview',
          childQuery: 'mode=timer',
          webhookPayload: {
            category: s.category,
            planned_minutes: s.planned_minutes,
            planned_end_time_kst: endKst.hhmm,
            sent_time_kst: sentKst.hhmm,
            elapsed_seconds: elapsedSeconds,
            overtime_seconds: overtimeSeconds,
            overtime_minutes: overMinutes,
            weekly_remaining_minutes: weeklyRemainingMin,
            started_device: s.started_device_label || undefined,
          },
        });
      }
      continue;
    }

    // 2. Check 5-minute warning
    if (remainingPlannedSeconds <= 300 && s.planned_minutes > 5 && !s.notified_warn_5) {
      db.prepare('UPDATE sessions SET notified_warn_10 = 1, notified_warn_5 = 1 WHERE id = ?').run(s.id);
      anyUpdated = true;

      const leftMin = Math.max(1, Math.ceil(remainingPlannedSeconds / 60));
      await dispatchEventAlerts({
        childId: s.child_id,
        childName: s.child_name,
        childToken: s.child_token,
        startedTabletId: s.started_tablet_id || null,
        eventType: 'warning_5m',
        title: `⏰ ${s.child_name} · 약 ${leftMin}분 전 (${endKst.hhmm} 종료)`,
        body: `${catLabel}(${s.planned_minutes}분) 종료 약 ${leftMin}분 전입니다. ${endKst.hhmm}에 종료 예정이니 마무리하세요.`,
        speech: speechWarning({ childName: s.child_name, catLabel, leftMinutes: leftMin, endHhmm: endKst.hhmm, final: true }),
        targetParents: true,
        targetChild: true,
        tag: `session-warn5-${s.id}`,
        parentUrl: '/parent?mode=timer&tab=overview',
        childQuery: 'mode=timer',
        webhookPayload: {
          category: s.category,
          planned_minutes: s.planned_minutes,
          planned_end_time_kst: endKst.hhmm,
          sent_time_kst: sentKst.hhmm,
          remaining_planned_seconds: remainingPlannedSeconds,
          weekly_remaining_minutes: weeklyRemainingMin,
          started_device: s.started_device_label || undefined,
        },
      });
      continue;
    }

    // 3. Check 10-minute warning
    if (remainingPlannedSeconds <= 600 && s.planned_minutes > 10 && !s.notified_warn_10) {
      db.prepare('UPDATE sessions SET notified_warn_10 = 1 WHERE id = ?').run(s.id);
      anyUpdated = true;

      const leftMin = Math.max(1, Math.ceil(remainingPlannedSeconds / 60));
      await dispatchEventAlerts({
        childId: s.child_id,
        childName: s.child_name,
        childToken: s.child_token,
        startedTabletId: s.started_tablet_id || null,
        eventType: 'warning_10m',
        title: `🔔 ${s.child_name} · 약 ${leftMin}분 전 (${endKst.hhmm} 종료)`,
        body: `${catLabel}(${s.planned_minutes}분) 종료 약 ${leftMin}분 전입니다. ${endKst.hhmm}에 종료 예정입니다.`,
        speech: speechWarning({ childName: s.child_name, catLabel, leftMinutes: leftMin, endHhmm: endKst.hhmm }),
        targetParents: true,
        targetChild: true,
        tag: `session-warn10-${s.id}`,
        parentUrl: '/parent?mode=timer&tab=overview',
        childQuery: 'mode=timer',
        webhookPayload: {
          category: s.category,
          planned_minutes: s.planned_minutes,
          planned_end_time_kst: endKst.hhmm,
          sent_time_kst: sentKst.hhmm,
          remaining_planned_seconds: remainingPlannedSeconds,
          weekly_remaining_minutes: weeklyRemainingMin,
          started_device: s.started_device_label || undefined,
        },
      });
    }
  }

  if (anyUpdated && broadcast) {
    broadcast(null);
  }
}

export async function checkSunday20CarryoverNotice(nowMs = Date.now(), broadcast = null) {
  if (!isSundayAfter20Kst(nowMs)) return;

  const currentWeek = getWeekStart(nowMs);
  const children = getAllChildren();
  const lines = [];

  for (const child of children) {
    const ledger = ensureWeekLedger(child.id, currentWeek, nowMs);
    if (!ledger || ledger.sunday_8pm_notified_at) continue;

    const balance = computeWeekBalance(child.id, currentWeek, nowMs);
    const projectedMin = Math.round(balance.remainingSeconds / 60);

    db.prepare('UPDATE weekly_ledgers SET sunday_8pm_notified_at = ? WHERE id = ?').run(nowMs, ledger.id);

    if (projectedMin !== 0) {
      lines.push(
        `${child.name}: ${projectedMin > 0 ? `+${projectedMin}분 남음` : `${projectedMin}분 초과`}`
      );
    }
  }

  if (lines.length > 0) {
    await dispatchEventAlerts({
      childId: null,
      eventType: 'sunday_carryover_prompt',
      title: '📅 이번 주 이월 여부를 선택해 주세요',
      body: `${lines.join(' / ')} — 자정(00:00) 리셋 전까지 부모 앱에서 선택할 수 있어요.`,
      targetParents: true,
      targetChild: false,
      tag: `sunday-carryover-${currentWeek}`,
      parentUrl: '/parent?mode=timer&tab=overview',
      webhookPayload: { week_start: currentWeek, summary: lines },
    });
    if (broadcast) broadcast(null);
  }
}

export async function runSchedulerTick(nowMs = Date.now(), broadcast = null, opts = {}) {
  if (tickInFlight) return;
  tickInFlight = true;
  try {
    await runWeeklyRolloverIfNeeded(nowMs, broadcast);
    await checkRunningSessions(nowMs, broadcast);
    await checkSunday20CarryoverNotice(nowMs, broadcast);
    await runRegularAllowanceScheduler(nowMs, broadcast, {
      promoteExistingPending: Boolean(opts.promoteExistingPending),
    });
    await runSettlementWindowOpenNotifier(nowMs);
    await runPraiseItemReminders(nowMs);
    await runWeeklyAutoSettlementScheduler(nowMs, broadcast);
    await runPraisePendingReminderIfNeeded(nowMs);
  } catch (err) {
    console.error('[Scheduler Error]', err);
  } finally {
    tickInFlight = false;
  }
}

export function startScheduler(broadcast) {
  runSchedulerTick(Date.now(), broadcast, { promoteExistingPending: true });
  const timer = setInterval(() => {
    runSchedulerTick(Date.now(), broadcast);
  }, 10_000);
  timer.unref?.();
  return timer;
}
