import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  getKstParts,
  getWeekStart,
  getWeekStartForDay,
  getWeekEndDateStr,
  getPrevWeekStart,
  formatWeekRangeKo,
  formatWeekRangeForDayKo,
  isWeekendKst,
  isSundayAfter20Kst,
  OVERTIME_GRACE_SECONDS,
  computeOvertimeSeconds,
} from './time.js';
import { getKrPublicHoliday, listKrPublicHolidaysInRange } from './krHolidays.js';

export const DATA_DIR = process.env.DATA_DIR || path.resolve(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

export const DB_PATH = path.join(DATA_DIR, 'app.db');
export const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');

export function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPinHash(pin, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hashHex] = stored.split(':');
  const derived = crypto.scryptSync(String(pin), salt, 32);
  const storedBuf = Buffer.from(hashHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

export function generateAccessToken() {
  return crypto.randomBytes(8).toString('base64url');
}

export function isValidHttpUrl(value) {
  const raw = String(value || '').trim();
  if (!raw || /\s/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      parent_pin_hash TEXT NOT NULL,
      pin_is_default INTEGER NOT NULL DEFAULT 1,
      overtime_interval_minutes INTEGER NOT NULL DEFAULT 5,
      button_theme TEXT NOT NULL DEFAULT 'cobalt',
      ha_webhook_url TEXT NOT NULL DEFAULT '',
      ha_webhook_url_parent TEXT NOT NULL DEFAULT '',
      ha_webhook_enabled INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS children (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      access_token TEXT NOT NULL UNIQUE,
      default_weekly_minutes INTEGER NOT NULL DEFAULT 240,
      weekday_allowed INTEGER NOT NULL DEFAULT 0,
      avatar_color TEXT NOT NULL DEFAULT '#2563EB',
      ha_webhook_url TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS weekly_ledgers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      week_start TEXT NOT NULL,
      base_minutes INTEGER NOT NULL,
      carryover_minutes INTEGER NOT NULL DEFAULT 0,
      carryover_source_week TEXT,
      carryover_choice_next_week TEXT NOT NULL DEFAULT 'pending',
      carryover_decided_by TEXT,
      carryover_decided_at INTEGER,
      sunday_8pm_notified_at INTEGER,
      closed_at INTEGER,
      final_remaining_minutes INTEGER,
      created_at INTEGER NOT NULL,
      UNIQUE(child_id, week_start)
    );

    CREATE TABLE IF NOT EXISTS holidays (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      week_start TEXT NOT NULL,
      holiday_date TEXT NOT NULL,
      title TEXT NOT NULL,
      bonus_minutes INTEGER NOT NULL,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      week_start TEXT NOT NULL,
      delta_minutes INTEGER NOT NULL,
      reason TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'manual',
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      week_start TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('media', 'game')),
      planned_minutes INTEGER NOT NULL,
      planned_detail TEXT NOT NULL DEFAULT '',
      final_category TEXT CHECK (final_category IN ('media', 'game')),
      final_detail TEXT,
      started_at INTEGER NOT NULL,
      planned_end_at INTEGER NOT NULL,
      ended_at INTEGER,
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'force_ended')),
      ended_by TEXT,
      notified_start INTEGER NOT NULL DEFAULT 0,
      notified_warn_10 INTEGER NOT NULL DEFAULT 0,
      notified_warn_5 INTEGER NOT NULL DEFAULT 0,
      notified_due INTEGER NOT NULL DEFAULT 0,
      last_overtime_bucket INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS tablets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      device_type TEXT NOT NULL DEFAULT 'tablet' CHECK (device_type IN ('ipad', 'android', 'tablet')),
      access_token TEXT NOT NULL UNIQUE,
      default_child_id INTEGER REFERENCES children(id) ON DELETE SET NULL,
      allow_switch INTEGER NOT NULL DEFAULT 0,
      app_notify_enabled INTEGER NOT NULL DEFAULT 1,
      ha_notify_enabled INTEGER NOT NULL DEFAULT 1,
      ha_sound_enabled INTEGER NOT NULL DEFAULT 1,
      ha_webhook_url TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS parent_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_key TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL UNIQUE,
      notify_enabled INTEGER NOT NULL DEFAULT 1,
      sound_enabled INTEGER NOT NULL DEFAULT 1,
      app_notify_enabled INTEGER NOT NULL DEFAULT 1,
      ha_notify_enabled INTEGER NOT NULL DEFAULT 1,
      ha_sound_enabled INTEGER NOT NULL DEFAULT 1,
      ha_webhook_url TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      role TEXT NOT NULL CHECK (role IN ('parent', 'child', 'tablet')),
      child_id INTEGER REFERENCES children(id) ON DELETE CASCADE,
      tablet_id INTEGER REFERENCES tablets(id) ON DELETE CASCADE,
      actor_name TEXT NOT NULL DEFAULT '',
      actor_label TEXT NOT NULL DEFAULT '',
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      user_agent TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS webauthn_credentials (
      id TEXT PRIMARY KEY,
      actor_name TEXT NOT NULL,
      device_label TEXT NOT NULL DEFAULT '',
      public_key TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notifications_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_id INTEGER REFERENCES children(id) ON DELETE SET NULL,
      event_type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS praise_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_id INTEGER REFERENCES children(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '생활',
      bonus_amount INTEGER NOT NULL DEFAULT 500 CHECK (bonus_amount >= 0),
      penalty_amount INTEGER NOT NULL DEFAULT 0 CHECK (penalty_amount >= 0),
      bonus_minutes INTEGER NOT NULL DEFAULT 0 CHECK (bonus_minutes >= 0),
      penalty_minutes INTEGER NOT NULL DEFAULT 0 CHECK (penalty_minutes >= 0),
      cycle TEXT NOT NULL DEFAULT 'daily' CHECK (cycle IN ('daily', 'weekly', 'monthly', 'once')),
      target_count INTEGER NOT NULL DEFAULT 1 CHECK (target_count >= 1),
      start_date TEXT NOT NULL,
      end_date TEXT,
      requires_parent_confirm INTEGER NOT NULL DEFAULT 1,
      remind_enabled INTEGER NOT NULL DEFAULT 0,
      remind_time_hhmm TEXT NOT NULL DEFAULT '',
      remind_days TEXT NOT NULL DEFAULT '0,1,2,3,4,5,6',
      remind_target TEXT NOT NULL DEFAULT 'child' CHECK (remind_target IN ('child', 'parent', 'both')),
      is_active INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT '',
      updated_by TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      archived_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS praise_item_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '생활',
      proposed_bonus_amount INTEGER NOT NULL DEFAULT 500 CHECK (proposed_bonus_amount >= 0),
      proposed_penalty_amount INTEGER NOT NULL DEFAULT 0 CHECK (proposed_penalty_amount >= 0),
      proposed_bonus_minutes INTEGER NOT NULL DEFAULT 0 CHECK (proposed_bonus_minutes >= 0),
      proposed_penalty_minutes INTEGER NOT NULL DEFAULT 0 CHECK (proposed_penalty_minutes >= 0),
      proposed_cycle TEXT NOT NULL DEFAULT 'daily' CHECK (proposed_cycle IN ('daily', 'weekly', 'monthly', 'once')),
      proposed_target_count INTEGER NOT NULL DEFAULT 1 CHECK (proposed_target_count >= 1),
      proposed_start_date TEXT,
      proposed_end_date TEXT,
      child_note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
      rejection_reason TEXT NOT NULL DEFAULT '',
      approved_item_id INTEGER REFERENCES praise_items(id) ON DELETE SET NULL,
      reviewed_by TEXT NOT NULL DEFAULT '',
      reviewed_at INTEGER,
      source_device TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS money_settlements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      period_week_start TEXT NOT NULL,
      total_bonus_amount INTEGER NOT NULL DEFAULT 0,
      total_penalty_amount INTEGER NOT NULL DEFAULT 0,
      net_amount INTEGER NOT NULL DEFAULT 0,
      deducted_from_regular INTEGER NOT NULL DEFAULT 0,
      item_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected', 'cancelled')),
      requested_by TEXT NOT NULL DEFAULT '',
      requested_at INTEGER NOT NULL,
      reviewed_by TEXT NOT NULL DEFAULT '',
      reviewed_at INTEGER,
      rejection_reason TEXT NOT NULL DEFAULT '',
      linked_allowance_entry_id INTEGER,
      source_device TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS time_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      target_week_start TEXT NOT NULL,
      total_bonus_minutes INTEGER NOT NULL DEFAULT 0,
      total_penalty_minutes INTEGER NOT NULL DEFAULT 0,
      net_minutes INTEGER NOT NULL DEFAULT 0,
      item_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected', 'cancelled')),
      requested_by TEXT NOT NULL DEFAULT '',
      requested_at INTEGER NOT NULL,
      reviewed_by TEXT NOT NULL DEFAULT '',
      reviewed_at INTEGER,
      rejection_reason TEXT NOT NULL DEFAULT '',
      linked_adjustment_id INTEGER REFERENCES adjustments(id) ON DELETE SET NULL,
      source_device TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS praise_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER REFERENCES praise_items(id) ON DELETE SET NULL,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      check_date TEXT NOT NULL,
      period_type TEXT NOT NULL CHECK (period_type IN ('daily', 'weekly', 'monthly', 'once')),
      period_key TEXT NOT NULL,
      week_start TEXT NOT NULL,
      result TEXT NOT NULL CHECK (result IN ('achieved', 'missed')),
      snapshot_title TEXT NOT NULL,
      snapshot_category TEXT NOT NULL DEFAULT '생활',
      snapshot_bonus_amount INTEGER NOT NULL DEFAULT 0,
      snapshot_penalty_amount INTEGER NOT NULL DEFAULT 0,
      snapshot_bonus_minutes INTEGER NOT NULL DEFAULT 0,
      snapshot_penalty_minutes INTEGER NOT NULL DEFAULT 0,
      confirm_status TEXT NOT NULL DEFAULT 'auto_approved' CHECK (confirm_status IN ('auto_approved', 'pending', 'approved', 'rejected')),
      confirmed_by TEXT NOT NULL DEFAULT '',
      confirmed_at INTEGER,
      confirm_note TEXT NOT NULL DEFAULT '',
      money_status TEXT NOT NULL DEFAULT 'none' CHECK (money_status IN ('none', 'unsettled', 'requested', 'settled', 'rejected')),
      money_settlement_id INTEGER REFERENCES money_settlements(id) ON DELETE SET NULL,
      time_status TEXT NOT NULL DEFAULT 'none' CHECK (time_status IN ('none', 'unapplied', 'requested', 'applied', 'rejected')),
      time_request_id INTEGER REFERENCES time_requests(id) ON DELETE SET NULL,
      note TEXT NOT NULL DEFAULT '',
      created_by_role TEXT NOT NULL DEFAULT 'child',
      created_by_name TEXT NOT NULL DEFAULT '',
      source_device TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(item_id, child_id, check_date)
    );

    CREATE TABLE IF NOT EXISTS allowance_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      amount INTEGER NOT NULL CHECK (amount > 0),
      cycle TEXT NOT NULL DEFAULT 'weekly' CHECK (cycle IN ('weekly', 'monthly')),
      pay_day INTEGER NOT NULL DEFAULT 0,
      pay_time_hhmm TEXT NOT NULL DEFAULT '09:00',
      start_date TEXT NOT NULL,
      end_date TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      last_generated_key TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      updated_by TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS allowance_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      entry_type TEXT NOT NULL CHECK (entry_type IN ('regular', 'praise_bonus', 'gift', 'other', 'penalty', 'expense')),
      category TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      source_person TEXT NOT NULL DEFAULT '',
      amount INTEGER NOT NULL,
      entry_date TEXT NOT NULL,
      settlement_status TEXT NOT NULL DEFAULT 'settled' CHECK (settlement_status IN ('pending', 'settled')),
      settled_at INTEGER,
      settled_by TEXT NOT NULL DEFAULT '',
      linked_rule_id INTEGER REFERENCES allowance_rules(id) ON DELETE SET NULL,
      linked_key TEXT,
      linked_settlement_id INTEGER REFERENCES money_settlements(id) ON DELETE SET NULL,
      memo TEXT NOT NULL DEFAULT '',
      created_by_role TEXT NOT NULL DEFAULT 'parent',
      created_by_name TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS praise_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id INTEGER,
      child_id INTEGER REFERENCES children(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      requested_by_role TEXT NOT NULL DEFAULT '',
      requested_by_name TEXT NOT NULL DEFAULT '',
      actor_role TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'web_ui',
      before_json TEXT,
      after_json TEXT,
      diff_json TEXT,
      reason TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS child_bank_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      label TEXT NOT NULL DEFAULT '',
      bank_name TEXT NOT NULL,
      account_number TEXT NOT NULL,
      account_type TEXT NOT NULL DEFAULT 'youth_card' CHECK (account_type IN ('youth_card', 'kids_account', 'other')),
      is_default INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- 정산 요청 창 오픈 알림: 자녀별·칭찬 주기별 1회 발송 기록
    CREATE TABLE IF NOT EXISTS praise_window_notices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      week_start TEXT NOT NULL,
      notified_at INTEGER NOT NULL,
      UNIQUE(child_id, week_start)
    );

    -- 칭찬 항목별 자녀 개별 알림 설정 (공통 항목에서 자녀별 독립 오버라이드)
    CREATE TABLE IF NOT EXISTS praise_item_child_reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL REFERENCES praise_items(id) ON DELETE CASCADE,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      remind_enabled INTEGER,
      remind_time_hhmm TEXT,
      updated_by_role TEXT NOT NULL DEFAULT 'child',
      updated_by_name TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL,
      UNIQUE(item_id, child_id)
    );

    -- 칭찬 항목별 알림 발송 중복 방지 기록 (항목 × 자녀 × 날짜 × 시각당 1회)
    CREATE TABLE IF NOT EXISTS praise_item_reminder_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL REFERENCES praise_items(id) ON DELETE CASCADE,
      child_id INTEGER NOT NULL REFERENCES children(id) ON DELETE CASCADE,
      remind_date TEXT NOT NULL,
      remind_time_hhmm TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      UNIQUE(item_id, child_id, remind_date, remind_time_hhmm)
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_child_week ON sessions(child_id, week_start);
    CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
    CREATE INDEX IF NOT EXISTS idx_holidays_child_date ON holidays(child_id, holiday_date);
    CREATE INDEX IF NOT EXISTS idx_adjustments_child_week ON adjustments(child_id, week_start);
    CREATE INDEX IF NOT EXISTS idx_notif_created ON notifications_log(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_praise_items_active ON praise_items(is_active, child_id, cycle);
    CREATE INDEX IF NOT EXISTS idx_praise_item_child_reminders_child ON praise_item_child_reminders(child_id);
    CREATE INDEX IF NOT EXISTS idx_praise_item_reminder_logs_date ON praise_item_reminder_logs(remind_date, item_id);
    CREATE INDEX IF NOT EXISTS idx_praise_checks_child_date ON praise_checks(child_id, check_date DESC);
    CREATE INDEX IF NOT EXISTS idx_praise_checks_settlement ON praise_checks(money_settlement_id);
    CREATE INDEX IF NOT EXISTS idx_praise_checks_timereq ON praise_checks(time_request_id);
    CREATE INDEX IF NOT EXISTS idx_praise_item_req_status ON praise_item_requests(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_money_settlements_child_week ON money_settlements(child_id, period_week_start);
    CREATE INDEX IF NOT EXISTS idx_time_requests_child_status ON time_requests(child_id, status);
    CREATE INDEX IF NOT EXISTS idx_allowance_entries_child_date ON allowance_entries(child_id, entry_date DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_allowance_rule_key ON allowance_entries(linked_rule_id, linked_key) WHERE linked_rule_id IS NOT NULL AND linked_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_praise_audit_created ON praise_audit_logs(created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS idx_child_bank_accounts_child ON child_bank_accounts(child_id, is_default DESC, sort_order ASC, id ASC);
  `);

  const settingCols = db.prepare('PRAGMA table_info(settings)').all();
  if (!settingCols.some((c) => c.name === 'button_theme')) {
    db.exec("ALTER TABLE settings ADD COLUMN button_theme TEXT NOT NULL DEFAULT 'cobalt'");
  }
  if (!settingCols.some((c) => c.name === 'ha_webhook_url_parent')) {
    db.exec("ALTER TABLE settings ADD COLUMN ha_webhook_url_parent TEXT NOT NULL DEFAULT ''");
  }
  if (!settingCols.some((c) => c.name === 'praise_remind_enabled')) {
    db.exec('ALTER TABLE settings ADD COLUMN praise_remind_enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!settingCols.some((c) => c.name === 'praise_remind_interval_minutes')) {
    db.exec('ALTER TABLE settings ADD COLUMN praise_remind_interval_minutes INTEGER NOT NULL DEFAULT 120');
  }
  if (!settingCols.some((c) => c.name === 'praise_remind_quiet_start')) {
    db.exec("ALTER TABLE settings ADD COLUMN praise_remind_quiet_start TEXT NOT NULL DEFAULT '22:00'");
  }
  if (!settingCols.some((c) => c.name === 'praise_remind_quiet_end')) {
    db.exec("ALTER TABLE settings ADD COLUMN praise_remind_quiet_end TEXT NOT NULL DEFAULT '08:00'");
  }
  if (!settingCols.some((c) => c.name === 'praise_remind_last_sent_at')) {
    db.exec('ALTER TABLE settings ADD COLUMN praise_remind_last_sent_at INTEGER NOT NULL DEFAULT 0');
  }
  if (!settingCols.some((c) => c.name === 'praise_auto_settle_enabled')) {
    db.exec('ALTER TABLE settings ADD COLUMN praise_auto_settle_enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!settingCols.some((c) => c.name === 'praise_auto_settle_day')) {
    db.exec('ALTER TABLE settings ADD COLUMN praise_auto_settle_day INTEGER NOT NULL DEFAULT 0');
  }
  if (!settingCols.some((c) => c.name === 'praise_auto_settle_time_hhmm')) {
    db.exec("ALTER TABLE settings ADD COLUMN praise_auto_settle_time_hhmm TEXT NOT NULL DEFAULT '17:00'");
  }
  if (!settingCols.some((c) => c.name === 'praise_auto_settle_last_week')) {
    db.exec("ALTER TABLE settings ADD COLUMN praise_auto_settle_last_week TEXT NOT NULL DEFAULT ''");
  }
  if (!settingCols.some((c) => c.name === 'praise_cycle_end_day')) {
    db.exec('ALTER TABLE settings ADD COLUMN praise_cycle_end_day INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE settings SET praise_cycle_end_day = COALESCE(praise_auto_settle_day, 0)');
  }
  if (!settingCols.some((c) => c.name === 'praise_settle_open_day')) {
    db.exec('ALTER TABLE settings ADD COLUMN praise_settle_open_day INTEGER NOT NULL DEFAULT 5');
  }
  if (!settingCols.some((c) => c.name === 'praise_settle_open_time_hhmm')) {
    db.exec("ALTER TABLE settings ADD COLUMN praise_settle_open_time_hhmm TEXT NOT NULL DEFAULT '17:00'");
  }
  if (!settingCols.some((c) => c.name === 'praise_settle_holiday_early_open')) {
    db.exec('ALTER TABLE settings ADD COLUMN praise_settle_holiday_early_open INTEGER NOT NULL DEFAULT 1');
  }

  const adjCols = db.prepare('PRAGMA table_info(adjustments)').all();
  if (!adjCols.some((c) => c.name === 'source_type')) {
    db.exec("ALTER TABLE adjustments ADD COLUMN source_type TEXT NOT NULL DEFAULT ''");
  }
  if (!adjCols.some((c) => c.name === 'source_id')) {
    db.exec('ALTER TABLE adjustments ADD COLUMN source_id INTEGER');
  }

  const childCols = db.prepare('PRAGMA table_info(children)').all();
  if (!childCols.some((c) => c.name === 'ha_webhook_url')) {
    db.exec("ALTER TABLE children ADD COLUMN ha_webhook_url TEXT NOT NULL DEFAULT ''");
  }
  if (!childCols.some((c) => c.name === 'notify_enabled')) {
    db.exec('ALTER TABLE children ADD COLUMN notify_enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!childCols.some((c) => c.name === 'sound_enabled')) {
    db.exec('ALTER TABLE children ADD COLUMN sound_enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!childCols.some((c) => c.name === 'app_notify_enabled')) {
    db.exec('ALTER TABLE children ADD COLUMN app_notify_enabled INTEGER NOT NULL DEFAULT 1');
    db.exec('UPDATE children SET app_notify_enabled = notify_enabled');
  }
  if (!childCols.some((c) => c.name === 'ha_notify_enabled')) {
    db.exec('ALTER TABLE children ADD COLUMN ha_notify_enabled INTEGER NOT NULL DEFAULT 1');
    db.exec('UPDATE children SET ha_notify_enabled = notify_enabled');
  }
  if (!childCols.some((c) => c.name === 'ha_sound_enabled')) {
    db.exec('ALTER TABLE children ADD COLUMN ha_sound_enabled INTEGER NOT NULL DEFAULT 1');
    db.exec('UPDATE children SET ha_sound_enabled = sound_enabled');
  }

  const parentCols = db.prepare('PRAGMA table_info(parent_members)').all();
  if (!parentCols.some((c) => c.name === 'app_notify_enabled')) {
    db.exec('ALTER TABLE parent_members ADD COLUMN app_notify_enabled INTEGER NOT NULL DEFAULT 1');
    db.exec('UPDATE parent_members SET app_notify_enabled = notify_enabled');
  }
  if (!parentCols.some((c) => c.name === 'ha_notify_enabled')) {
    db.exec('ALTER TABLE parent_members ADD COLUMN ha_notify_enabled INTEGER NOT NULL DEFAULT 1');
    db.exec('UPDATE parent_members SET ha_notify_enabled = notify_enabled');
  }
  if (!parentCols.some((c) => c.name === 'ha_sound_enabled')) {
    db.exec('ALTER TABLE parent_members ADD COLUMN ha_sound_enabled INTEGER NOT NULL DEFAULT 1');
    db.exec('UPDATE parent_members SET ha_sound_enabled = sound_enabled');
  }

  const tabletCols = db.prepare('PRAGMA table_info(tablets)').all();
  if (!tabletCols.some((c) => c.name === 'app_notify_enabled')) {
    db.exec('ALTER TABLE tablets ADD COLUMN app_notify_enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!tabletCols.some((c) => c.name === 'ha_notify_enabled')) {
    db.exec('ALTER TABLE tablets ADD COLUMN ha_notify_enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!tabletCols.some((c) => c.name === 'ha_sound_enabled')) {
    db.exec('ALTER TABLE tablets ADD COLUMN ha_sound_enabled INTEGER NOT NULL DEFAULT 1');
  }
  if (!tabletCols.some((c) => c.name === 'ha_webhook_url')) {
    db.exec("ALTER TABLE tablets ADD COLUMN ha_webhook_url TEXT NOT NULL DEFAULT ''");
  }

  const sessionCols = db.prepare('PRAGMA table_info(sessions)').all();
  if (!sessionCols.some((c) => c.name === 'started_tablet_id')) {
    db.exec('ALTER TABLE sessions ADD COLUMN started_tablet_id INTEGER REFERENCES tablets(id) ON DELETE SET NULL');
  }
  if (!sessionCols.some((c) => c.name === 'started_device_label')) {
    db.exec("ALTER TABLE sessions ADD COLUMN started_device_label TEXT NOT NULL DEFAULT ''");
  }
  if (!sessionCols.some((c) => c.name === 'ended_device_label')) {
    db.exec("ALTER TABLE sessions ADD COLUMN ended_device_label TEXT NOT NULL DEFAULT ''");
  }

  const pushTableMeta = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'push_subscriptions'")
    .get();
  const pushCols = db.prepare('PRAGMA table_info(push_subscriptions)').all();
  const hasTabletId = pushCols.some((c) => c.name === 'tablet_id');
  const hasActorName = pushCols.some((c) => c.name === 'actor_name');
  if (!hasTabletId || !pushTableMeta?.sql?.includes("'tablet'")) {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('BEGIN;');
    try {
      const actorNameExpr = hasActorName ? 'actor_name' : "''";
      db.exec(`
        CREATE TABLE push_subscriptions_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          role TEXT NOT NULL CHECK (role IN ('parent', 'child', 'tablet')),
          child_id INTEGER REFERENCES children(id) ON DELETE CASCADE,
          tablet_id INTEGER REFERENCES tablets(id) ON DELETE CASCADE,
          actor_name TEXT NOT NULL DEFAULT '',
          actor_label TEXT NOT NULL DEFAULT '',
          endpoint TEXT NOT NULL UNIQUE,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          user_agent TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          last_used_at INTEGER NOT NULL
        );
        INSERT INTO push_subscriptions_new (id, role, child_id, tablet_id, actor_name, actor_label, endpoint, p256dh, auth, user_agent, created_at, last_used_at)
        SELECT id, role, child_id, NULL, ${actorNameExpr}, actor_label, endpoint, p256dh, auth, user_agent, created_at, last_used_at FROM push_subscriptions;
        DROP TABLE push_subscriptions;
        ALTER TABLE push_subscriptions_new RENAME TO push_subscriptions;
      `);
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  } else if (!hasActorName) {
    db.exec("ALTER TABLE push_subscriptions ADD COLUMN actor_name TEXT NOT NULL DEFAULT ''");
  }

  // Backfill parent actor_name from actor_label for existing subscriptions
  db.exec(`
    UPDATE push_subscriptions
    SET actor_name = CASE
      WHEN actor_label LIKE '%엄마%' THEN '엄마'
      WHEN actor_label LIKE '%아빠%' THEN '아빠'
      ELSE ''
    END
    WHERE role = 'parent' AND actor_name = ''
  `);

  const praiseItemCols = db.prepare('PRAGMA table_info(praise_items)').all();
  if (!praiseItemCols.some((c) => c.name === 'target_count')) {
    db.exec('ALTER TABLE praise_items ADD COLUMN target_count INTEGER NOT NULL DEFAULT 1');
  }
  if (!praiseItemCols.some((c) => c.name === 'remind_enabled')) {
    db.exec('ALTER TABLE praise_items ADD COLUMN remind_enabled INTEGER NOT NULL DEFAULT 0');
  }
  if (!praiseItemCols.some((c) => c.name === 'remind_time_hhmm')) {
    db.exec("ALTER TABLE praise_items ADD COLUMN remind_time_hhmm TEXT NOT NULL DEFAULT ''");
  }
  if (!praiseItemCols.some((c) => c.name === 'remind_days')) {
    db.exec("ALTER TABLE praise_items ADD COLUMN remind_days TEXT NOT NULL DEFAULT '0,1,2,3,4,5,6'");
  }
  if (!praiseItemCols.some((c) => c.name === 'remind_target')) {
    db.exec("ALTER TABLE praise_items ADD COLUMN remind_target TEXT NOT NULL DEFAULT 'child'");
  }
  const praiseReqCols = db.prepare('PRAGMA table_info(praise_item_requests)').all();
  if (!praiseReqCols.some((c) => c.name === 'proposed_target_count')) {
    db.exec('ALTER TABLE praise_item_requests ADD COLUMN proposed_target_count INTEGER NOT NULL DEFAULT 1');
  }

  const now = Date.now();
  const settingsRow = db.prepare('SELECT id FROM settings WHERE id = 1').get();
  if (!settingsRow) {
    const initialPin = process.env.DEFAULT_PARENT_PIN || '1234';
    db.prepare(
      `INSERT INTO settings (id, parent_pin_hash, pin_is_default, overtime_interval_minutes, button_theme, ha_webhook_url, ha_webhook_url_parent, ha_webhook_enabled, updated_at)
       VALUES (1, ?, 1, 5, 'cobalt', '', '', 0, ?)`
    ).run(hashPin(initialPin), now);
  }

  const parentCount = db.prepare('SELECT COUNT(*) AS cnt FROM parent_members').get().cnt;
  if (parentCount === 0) {
    const insertParent = db.prepare(
      `INSERT INTO parent_members (actor_key, name, notify_enabled, sound_enabled, app_notify_enabled, ha_notify_enabled, ha_sound_enabled, ha_webhook_url, sort_order, updated_at)
       VALUES (?, ?, 1, 1, 1, 1, 1, '', ?, ?)`
    );
    insertParent.run('dad', '아빠', 1, now);
    insertParent.run('mom', '엄마', 2, now);
  }

  const childCount = db.prepare('SELECT COUNT(*) AS cnt FROM children').get().cnt;
  if (childCount === 0) {
    const insertChild = db.prepare(
      `INSERT INTO children (name, access_token, default_weekly_minutes, weekday_allowed, avatar_color, sort_order, created_at)
       VALUES (?, ?, ?, 0, ?, ?, ?)`
    );
    insertChild.run('정지우', generateAccessToken(), 240, '#2563EB', 1, now);
    insertChild.run('정준우', generateAccessToken(), 240, '#0D9488', 2, now);
  }

  const tabletCount = db.prepare('SELECT COUNT(*) AS cnt FROM tablets').get().cnt;
  if (tabletCount === 0) {
    const allKids = db.prepare('SELECT * FROM children ORDER BY sort_order ASC, id ASC').all();
    const jiwoo = allKids.find((c) => c.name.includes('지우')) || allKids[0] || null;
    const junwoo = allKids.find((c) => c.name.includes('준우')) || allKids[1] || allKids[0] || null;
    const insertTablet = db.prepare(
      `INSERT INTO tablets (name, device_type, access_token, default_child_id, allow_switch, app_notify_enabled, ha_notify_enabled, ha_sound_enabled, ha_webhook_url, sort_order, created_at)
       VALUES (?, ?, ?, ?, 0, 1, 1, 1, '', ?, ?)`
    );
    insertTablet.run('아이패드', 'ipad', generateAccessToken(), junwoo?.id ?? null, 1, now);
    insertTablet.run('안드로이드 패드', 'android', generateAccessToken(), jiwoo?.id ?? null, 2, now);
  }

  const currentWeek = getWeekStart(now);
  const children = db.prepare('SELECT id FROM children ORDER BY sort_order, id').all();
  for (const ch of children) {
    ensureWeekLedger(ch.id, currentWeek, now);
  }
}

export function getSettings() {
  return db.prepare('SELECT * FROM settings WHERE id = 1').get();
}

export function ensureWeekLedger(childId, weekStart, nowMs = Date.now()) {
  const existing = db
    .prepare('SELECT * FROM weekly_ledgers WHERE child_id = ? AND week_start = ?')
    .get(childId, weekStart);
  if (existing) return existing;

  const child = db.prepare('SELECT * FROM children WHERE id = ?').get(childId);
  if (!child) return null;

  db.prepare(
    `INSERT INTO weekly_ledgers (child_id, week_start, base_minutes, carryover_minutes, created_at)
     VALUES (?, ?, ?, 0, ?)`
  ).run(childId, weekStart, child.default_weekly_minutes, nowMs);

  return db
    .prepare('SELECT * FROM weekly_ledgers WHERE child_id = ? AND week_start = ?')
    .get(childId, weekStart);
}

export function computeWeekBalance(childId, weekStart, nowMs = Date.now()) {
  const ledger = ensureWeekLedger(childId, weekStart, nowMs);
  if (!ledger) return null;

  const holidaySum =
    db
      .prepare('SELECT COALESCE(SUM(bonus_minutes), 0) AS total FROM holidays WHERE child_id = ? AND week_start = ?')
      .get(childId, weekStart).total || 0;

  const manualOnlySum =
    db
      .prepare(
        "SELECT COALESCE(SUM(delta_minutes), 0) AS total FROM adjustments WHERE child_id = ? AND week_start = ? AND kind = 'manual'"
      )
      .get(childId, weekStart).total || 0;

  const praiseAdjSum =
    db
      .prepare(
        "SELECT COALESCE(SUM(delta_minutes), 0) AS total FROM adjustments WHERE child_id = ? AND week_start = ? AND kind = 'praise'"
      )
      .get(childId, weekStart).total || 0;

  const manualAdjSum = manualOnlySum + praiseAdjSum;

  const completedUsedSeconds =
    db
      .prepare(
        "SELECT COALESCE(SUM(duration_seconds), 0) AS total FROM sessions WHERE child_id = ? AND week_start = ? AND status != 'running'"
      )
      .get(childId, weekStart).total || 0;

  const activeSession = db
    .prepare("SELECT * FROM sessions WHERE child_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1")
    .get(childId);

  let activeElapsedSeconds = 0;
  if (activeSession && activeSession.week_start === weekStart) {
    activeElapsedSeconds = Math.max(0, Math.floor((nowMs - activeSession.started_at) / 1000));
  }

  const totalAllowedMinutes = ledger.base_minutes + ledger.carryover_minutes + holidaySum + manualAdjSum;
  const totalAllowedSeconds = totalAllowedMinutes * 60;
  const totalUsedSeconds = completedUsedSeconds + activeElapsedSeconds;
  const remainingSeconds = totalAllowedSeconds - totalUsedSeconds;

  return {
    ledger,
    holidaySum,
    manualAdjSum,
    manualOnlySum,
    praiseAdjSum,
    totalAllowedMinutes,
    totalAllowedSeconds,
    completedUsedSeconds,
    activeElapsedSeconds,
    totalUsedSeconds,
    remainingSeconds,
    activeSession,
  };
}

export function computeChildSnapshot(childId, nowMs = Date.now()) {
  const child = db.prepare('SELECT * FROM children WHERE id = ?').get(childId);
  if (!child) return null;

  const settings = getSettings();
  const weekStart = getWeekStart(nowMs);
  const weekEnd = getWeekEndDateStr(weekStart);
  const kstNow = getKstParts(nowMs);
  const balance = computeWeekBalance(childId, weekStart, nowMs);

  const holidays = db
    .prepare('SELECT * FROM holidays WHERE child_id = ? AND week_start = ? ORDER BY holiday_date ASC, id ASC')
    .all(childId, weekStart);

  const todayHolidays = holidays.filter((h) => h.holiday_date === kstNow.dateStr);

  const adjustments = db
    .prepare('SELECT * FROM adjustments WHERE child_id = ? AND week_start = ? ORDER BY created_at DESC, id DESC')
    .all(childId, weekStart);

  const sessions = db
    .prepare('SELECT * FROM sessions WHERE child_id = ? AND week_start = ? ORDER BY started_at DESC, id DESC')
    .all(childId, weekStart);

  const isWeekend = isWeekendKst(nowMs);
  // 법정 공휴일은 부모님 등록 없이도 자동으로 '쉬는 날'(사용 가능)로 인정 — 추가 시간은 없음
  const publicHolidayToday = getKrPublicHoliday(kstNow.dateStr);
  const weekPublicHolidays = listKrPublicHolidaysInRange(weekStart, weekEnd);
  const isHolidayToday = todayHolidays.length > 0 || Boolean(publicHolidayToday);
  const todayHolidayTitle = todayHolidays[0]?.title || publicHolidayToday || null;
  const hasWeekdayOverride = Boolean(child.weekday_allowed);
  const dayEligible = isWeekend || isHolidayToday || hasWeekdayOverride;
  const hasRemainingTime = balance.remainingSeconds >= 60;

  let blockReason = null;
  if (!dayEligible) {
    blockReason = '평일에는 사용할 수 없어요 (주말 · 공휴일에만 시작 가능)';
  } else if (balance.remainingSeconds <= 0 && !balance.activeSession) {
    blockReason = '이번 주 남은 사용 시간이 없어요';
  } else if (balance.remainingSeconds < 60 && !balance.activeSession) {
    blockReason = `남은 시간이 1분 미만(${balance.remainingSeconds}초)이라 새 타이머를 시작할 수 없어요`;
  }

  let activeSessionDto = null;
  if (balance.activeSession) {
    const s = balance.activeSession;
    const elapsedSeconds = Math.max(0, Math.floor((nowMs - s.started_at) / 1000));
    const plannedSeconds = s.planned_minutes * 60;
    const remainingPlannedSeconds = plannedSeconds - elapsedSeconds;
    const rawOverSeconds = Math.max(0, elapsedSeconds - plannedSeconds);
    const overtimeSeconds = computeOvertimeSeconds(elapsedSeconds, s.planned_minutes);
    const isOvertime = overtimeSeconds > 0;
    const isGracePeriod = remainingPlannedSeconds <= 0 && !isOvertime;
    const graceRemainingSeconds = isGracePeriod ? Math.max(0, OVERTIME_GRACE_SECONDS - rawOverSeconds) : 0;

    let alertPhase = 'normal';
    if (isOvertime) {
      alertPhase = 'overtime';
    } else if (isGracePeriod) {
      alertPhase = 'grace';
    } else if (remainingPlannedSeconds <= 300) {
      alertPhase = 'warn_5';
    } else if (remainingPlannedSeconds <= 600 && s.planned_minutes > 10) {
      alertPhase = 'warn_10';
    }

    activeSessionDto = {
      id: s.id,
      category: s.category,
      planned_minutes: s.planned_minutes,
      planned_detail: s.planned_detail,
      started_at: s.started_at,
      planned_end_at: s.planned_end_at,
      started_tablet_id: s.started_tablet_id || null,
      started_device_label: s.started_device_label || '',
      elapsed_seconds: elapsedSeconds,
      remaining_planned_seconds: remainingPlannedSeconds,
      overtime_seconds: overtimeSeconds,
      overtime_grace_seconds: OVERTIME_GRACE_SECONDS,
      is_grace_period: isGracePeriod,
      grace_remaining_seconds: graceRemainingSeconds,
      is_overtime: isOvertime,
      alert_phase: alertPhase,
    };
  }

  const projectedCarryoverMinutes = Math.round(balance.remainingSeconds / 60);
  const sundayCarryoverEligible = isSundayAfter20Kst(nowMs) && projectedCarryoverMinutes !== 0;

  const rawCycleEnd = Number.isInteger(Number(settings.praise_cycle_end_day))
    ? Number(settings.praise_cycle_end_day)
    : Number.isInteger(Number(settings.praise_auto_settle_day))
      ? Number(settings.praise_auto_settle_day)
      : 0;
  const praiseCycleEndDay = ((rawCycleEnd % 7) + 7) % 7;
  const praiseWeekStartDay = (praiseCycleEndDay + 1) % 7;
  const praiseWeekStart = getWeekStartForDay(nowMs, praiseWeekStartDay);
  const praiseWeekEnd = getWeekEndDateStr(praiseWeekStart);
  const praiseWeekLabel = formatWeekRangeForDayKo(praiseWeekStart, praiseWeekStartDay);

  return {
    server_now_ms: nowMs,
    child: {
      id: child.id,
      name: child.name,
      access_token: child.access_token,
      default_weekly_minutes: child.default_weekly_minutes,
      weekday_allowed: Boolean(child.weekday_allowed),
      avatar_color: child.avatar_color,
    },
    settings: {
      overtime_interval_minutes: settings.overtime_interval_minutes,
      button_theme: settings.button_theme || 'cobalt',
      praise_cycle_end_day: praiseCycleEndDay,
      praise_week_start_day: praiseWeekStartDay,
    },
    week: {
      week_start: weekStart,
      week_end: weekEnd,
      week_label: formatWeekRangeKo(weekStart),
      praise_week_start: praiseWeekStart,
      praise_week_end: praiseWeekEnd,
      praise_week_label: praiseWeekLabel,
      praise_week_start_day: praiseWeekStartDay,
      praise_cycle_end_day: praiseCycleEndDay,
      base_minutes: balance.ledger.base_minutes,
      carryover_minutes: balance.ledger.carryover_minutes,
      carryover_source_week: balance.ledger.carryover_source_week,
      carryover_source_label: balance.ledger.carryover_source_week
        ? formatWeekRangeKo(balance.ledger.carryover_source_week)
        : null,
      carryover_choice_next_week: balance.ledger.carryover_choice_next_week,
      carryover_decided_by: balance.ledger.carryover_decided_by,
      holiday_bonus_minutes: balance.holidaySum,
      manual_adjustment_minutes: balance.manualAdjSum,
      manual_only_minutes: balance.manualOnlySum,
      praise_adjustment_minutes: balance.praiseAdjSum,
      total_allowed_minutes: balance.totalAllowedMinutes,
      completed_used_seconds: balance.completedUsedSeconds,
      active_elapsed_seconds: balance.activeElapsedSeconds,
      total_used_seconds: balance.totalUsedSeconds,
      remaining_seconds: balance.remainingSeconds,
      remaining_minutes_rounded: Math.round(balance.remainingSeconds / 60),
    },
    availability: {
      today_date: kstNow.dateStr,
      is_weekend: isWeekend,
      is_holiday_today: isHolidayToday,
      today_holidays: todayHolidays,
      today_public_holiday: publicHolidayToday,
      today_holiday_title: todayHolidayTitle,
      weekday_allowed: hasWeekdayOverride,
      can_start: dayEligible && hasRemainingTime && !activeSessionDto,
      block_reason: blockReason,
    },
    active_session: activeSessionDto,
    sunday_carryover: {
      is_sunday_window: isSundayAfter20Kst(nowMs),
      eligible: sundayCarryoverEligible,
      projected_minutes: projectedCarryoverMinutes,
      current_choice: balance.ledger.carryover_choice_next_week,
      decided_by: balance.ledger.carryover_decided_by,
    },
    holidays,
    public_holidays: weekPublicHolidays,
    adjustments,
    sessions,
  };
}

export function getPreviousWeekSummary(childId, nowMs = Date.now()) {
  const currentWeek = getWeekStart(nowMs);
  const prevWeek = getPrevWeekStart(currentWeek);
  const ledger = db
    .prepare('SELECT * FROM weekly_ledgers WHERE child_id = ? AND week_start = ?')
    .get(childId, prevWeek);
  if (!ledger) return null;
  return {
    week_start: prevWeek,
    week_label: formatWeekRangeKo(prevWeek),
    base_minutes: ledger.base_minutes,
    carryover_minutes: ledger.carryover_minutes,
    final_remaining_minutes: ledger.final_remaining_minutes,
    carryover_choice_next_week: ledger.carryover_choice_next_week,
    closed_at: ledger.closed_at,
  };
}

export function logNotification(childId, eventType, title, body, nowMs = Date.now()) {
  db.prepare(
    `INSERT INTO notifications_log (child_id, event_type, title, body, created_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(childId ?? null, eventType, title, body, nowMs);
}

export function getChildByToken(token) {
  if (!token) return null;
  return db.prepare('SELECT * FROM children WHERE access_token = ?').get(token);
}

export function getAllChildren() {
  return db.prepare('SELECT * FROM children ORDER BY sort_order ASC, id ASC').all();
}

export function getTabletByToken(token) {
  if (!token) return null;
  return db
    .prepare(
      `SELECT t.*, c.name AS default_child_name, c.avatar_color AS default_child_avatar_color
       FROM tablets t
       LEFT JOIN children c ON c.id = t.default_child_id
       WHERE t.access_token = ?`
    )
    .get(token);
}

export function getTabletById(id) {
  if (id == null) return null;
  return db
    .prepare(
      `SELECT t.*, c.name AS default_child_name, c.avatar_color AS default_child_avatar_color
       FROM tablets t
       LEFT JOIN children c ON c.id = t.default_child_id
       WHERE t.id = ?`
    )
    .get(id);
}

export function getAllTablets() {
  return db
    .prepare(
      `SELECT t.*, c.name AS default_child_name, c.avatar_color AS default_child_avatar_color
       FROM tablets t
       LEFT JOIN children c ON c.id = t.default_child_id
       ORDER BY t.sort_order ASC, t.id ASC`
    )
    .all();
}

export function getNotificationsLog(limit = 40) {
  return db
    .prepare(
      `SELECT n.*, c.name AS child_name
       FROM notifications_log n
       LEFT JOIN children c ON c.id = n.child_id
       ORDER BY n.created_at DESC, n.id DESC
       LIMIT ?`
    )
    .all(limit);
}

export function getNotificationsLogPaged({ page = 1, limit = 10, childId = null } = {}) {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 10)));
  const hasChildFilter = childId != null && Number.isInteger(Number(childId));
  const whereSql = hasChildFilter ? 'WHERE (n.child_id IS NULL OR n.child_id = ?)' : '';
  const whereParams = hasChildFilter ? [Number(childId)] : [];

  const totalRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM notifications_log n ${whereSql}`)
    .get(...whereParams);
  const total = Number(totalRow?.cnt || 0);
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const reqPage = Math.floor(Number(page) || 1);
  const safePage = Math.max(1, Math.min(totalPages, reqPage));
  const offset = (safePage - 1) * safeLimit;

  const rows = db
    .prepare(
      `SELECT n.*, c.name AS child_name
       FROM notifications_log n
       LEFT JOIN children c ON c.id = n.child_id
       ${whereSql}
       ORDER BY n.created_at DESC, n.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...whereParams, safeLimit, offset);

  return {
    rows,
    total,
    page: safePage,
    limit: safeLimit,
    total_pages: totalPages,
  };
}

export function getChildById(id) {
  if (id == null) return null;
  return db.prepare('SELECT * FROM children WHERE id = ?').get(id);
}

export function getAllParentMembers() {
  return db.prepare('SELECT * FROM parent_members ORDER BY sort_order ASC, id ASC').all();
}

export function getParentMemberByKey(actorKeyOrName) {
  if (!actorKeyOrName) return null;
  const raw = String(actorKeyOrName).trim();
  return db.prepare('SELECT * FROM parent_members WHERE actor_key = ? OR name = ?').get(raw, raw);
}

export function normalizeParentActorName(actor) {
  const raw = String(actor || '').trim();
  if (!raw) return '';
  if (raw === 'dad' || raw === '아빠' || raw.includes('아빠')) return '아빠';
  if (raw === 'mom' || raw === '엄마' || raw.includes('엄마')) return '엄마';
  return '';
}

export function resolveParentPushActor(sub) {
  if (!sub) return '';
  if (sub.actor_name === '아빠' || sub.actor_name === '엄마') return sub.actor_name;
  const lbl = String(sub.actor_label || '');
  if (lbl.includes('엄마')) return '엄마';
  if (lbl.includes('아빠')) return '아빠';
  return '';
}

export function getTargetPushSubscriptionsForParentAlert(actorName = null, excludeActorName = null) {
  const subs = getPushSubscriptions('parent');
  const parents = getAllParentMembers();
  const enabledNames = new Set(parents.filter((p) => Boolean(p.app_notify_enabled)).map((p) => p.name));
  const excluded = normalizeParentActorName(excludeActorName);

  return subs.filter((sub) => {
    const resolved = resolveParentPushActor(sub);
    if (excluded && resolved && resolved === excluded) {
      return false;
    }
    if (actorName) {
      return resolved === actorName;
    }
    if (resolved) {
      return enabledNames.has(resolved);
    }
    if (excluded) {
      return Array.from(enabledNames).some((name) => name !== excluded);
    }
    return enabledNames.size > 0;
  });
}

export function getPushSubscriptions(role = null, targetId = null) {
  if (role === 'parent') {
    return db.prepare("SELECT * FROM push_subscriptions WHERE role = 'parent' ORDER BY last_used_at DESC").all();
  }
  if (role === 'child' && targetId != null) {
    return db
      .prepare("SELECT * FROM push_subscriptions WHERE role = 'child' AND child_id = ? ORDER BY last_used_at DESC")
      .all(targetId);
  }
  if (role === 'tablet' && targetId != null) {
    return db
      .prepare("SELECT * FROM push_subscriptions WHERE role = 'tablet' AND tablet_id = ? ORDER BY last_used_at DESC")
      .all(targetId);
  }
  return db.prepare('SELECT * FROM push_subscriptions ORDER BY role ASC, last_used_at DESC').all();
}

export function getPushSubscriptionsWithTokens(role = null, targetId = null) {
  const baseSelect = `
    SELECT p.*, c.name AS child_name, c.access_token AS child_token,
           t.name AS tablet_name, t.access_token AS tablet_token, t.default_child_id AS tablet_default_child_id
    FROM push_subscriptions p
    LEFT JOIN children c ON c.id = p.child_id
    LEFT JOIN tablets t ON t.id = p.tablet_id
  `;
  if (role === 'parent') {
    return db.prepare(`${baseSelect} WHERE p.role = 'parent' ORDER BY p.last_used_at DESC`).all();
  }
  if (role === 'child' && targetId != null) {
    return db.prepare(`${baseSelect} WHERE p.role = 'child' AND p.child_id = ? ORDER BY p.last_used_at DESC`).all(targetId);
  }
  if (role === 'tablet' && targetId != null) {
    return db.prepare(`${baseSelect} WHERE p.role = 'tablet' AND p.tablet_id = ? ORDER BY p.last_used_at DESC`).all(targetId);
  }
  const rows = db.prepare(`${baseSelect} ORDER BY p.role ASC, p.last_used_at DESC`).all();
  const byEndpoint = new Map();
  for (const row of rows) {
    if (!byEndpoint.has(row.endpoint)) {
      byEndpoint.set(row.endpoint, row);
    }
  }
  return Array.from(byEndpoint.values());
}

export function getRelevantTabletsForChild(childId, startedTabletId = null) {
  return db
    .prepare(
      `SELECT t.*, c.name AS default_child_name
       FROM tablets t
       LEFT JOIN children c ON c.id = t.default_child_id
       WHERE (? IS NOT NULL AND t.id = ?)
          OR (
            t.default_child_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM sessions s
              WHERE s.status = 'running' AND s.started_tablet_id = t.id AND s.child_id != ?
            )
          )
       ORDER BY t.sort_order ASC, t.id ASC`
    )
    .all(startedTabletId, startedTabletId, childId, childId);
}

export function getTargetPushSubscriptionsForChildAlert(childId, startedTabletId = null, options = {}) {
  const { ignoreAppNotifyGate = false } = options;
  const child = getChildById(childId);
  const childAppEnabled = ignoreAppNotifyGate || Boolean(child && child.app_notify_enabled);

  const childSubs = childAppEnabled
    ? db
        .prepare(
          `SELECT p.*, c.name AS child_name, c.access_token AS child_token
           FROM push_subscriptions p
           LEFT JOIN children c ON c.id = p.child_id
           WHERE p.role = 'child' AND p.child_id = ?
           ORDER BY p.last_used_at DESC`
        )
        .all(childId)
    : [];

  const relevantTablets = getRelevantTabletsForChild(childId, startedTabletId);
  const allowedTabletIds = relevantTablets
    .filter((t) => ignoreAppNotifyGate || Boolean(t.app_notify_enabled))
    .map((t) => t.id);

  let tabletSubs = [];
  if (allowedTabletIds.length > 0) {
    const placeholders = allowedTabletIds.map(() => '?').join(', ');
    tabletSubs = db
      .prepare(
        `SELECT p.*, t.access_token AS tablet_token, t.default_child_id AS tablet_default_child_id, t.name AS tablet_name
         FROM push_subscriptions p
         JOIN tablets t ON t.id = p.tablet_id
         WHERE p.role = 'tablet' AND p.tablet_id IN (${placeholders})
         ORDER BY p.last_used_at DESC`
      )
      .all(...allowedTabletIds);
  }

  const byEndpoint = new Map();
  for (const sub of [...childSubs, ...tabletSubs]) {
    if (!byEndpoint.has(sub.endpoint)) {
      byEndpoint.set(sub.endpoint, sub);
    }
  }
  return Array.from(byEndpoint.values());
}

export function getChildBankAccounts(childId = null) {
  const rows =
    childId != null
      ? db
          .prepare(
            `SELECT a.*, c.name AS child_name
             FROM child_bank_accounts a
             JOIN children c ON c.id = a.child_id
             WHERE a.child_id = ?
             ORDER BY a.is_default DESC, a.sort_order ASC, a.id ASC`
          )
          .all(Number(childId))
      : db
          .prepare(
            `SELECT a.*, c.name AS child_name
             FROM child_bank_accounts a
             JOIN children c ON c.id = a.child_id
             ORDER BY c.sort_order ASC, c.id ASC, a.is_default DESC, a.sort_order ASC, a.id ASC`
          )
          .all();
  return rows.map((r) => ({
    ...r,
    is_default: Boolean(r.is_default),
  }));
}

