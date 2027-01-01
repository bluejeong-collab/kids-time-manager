import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { URL, fileURLToPath } from 'node:url';
import {
  db,
  initSchema,
  getSettings,
  hashPin,
  verifyPinHash,
  generateAccessToken,
  isValidHttpUrl,
  ensureWeekLedger,
  computeChildSnapshot,
  getPreviousWeekSummary,
  getChildById,
  getChildByToken,
  getAllChildren,
  getAllParentMembers,
  getParentMemberByKey,
  resolveParentPushActor,
  getTabletByToken,
  getTabletById,
  getAllTablets,
  getNotificationsLog,
  getNotificationsLogPaged,
  getPushSubscriptions,
  getPushSubscriptionsWithTokens,
  getTargetPushSubscriptionsForChildAlert,
} from './db.js';
import {
  DAY_MS,
  getKstParts,
  getWeekStart,
  addDaysToDateStr,
  parseDateStrUtcMidnightKst,
  formatWeekRangeKo,
  formatMinutesKo,
  formatDurationKo,
  computeOvertimeSeconds,
} from './time.js';
import {
  getParentSession,
  signSessionToken,
  buildSetCookieHeader,
  buildClearCookieHeader,
  createRegistrationOptions,
  verifyRegistration,
  createAuthenticationOptions,
  verifyAuthentication,
} from './auth.js';
import {
  getVapidPublicKey,
  dispatchEventAlerts,
  sendWebPush,
  triggerHomeAssistantWebhook,
  withSpeechText,
} from './push.js';
import { speechSessionEnded, speechSessionStarted } from './speech.js';
import { startScheduler } from './scheduler.js';
import { getPraisePendingSummary } from './praise.js';
import { handleChildPraiseRoute, handleParentPraiseRoute } from './praiseRoutes.js';
import { getAppVersionInfo } from './version.js';

initSchema();

function hashEndpoint(endpoint = '') {
  return crypto.createHash('sha256').update(String(endpoint || '')).digest('hex').slice(0, 16);
}

function summarizePushTestResults(subs, rawResults, resolveLabel) {
  const results = subs.map((sub, i) => {
    const r = rawResults[i] || { ok: false, status: 0, error: '알 수 없는 오류' };
    return {
      id: sub.id,
      label: resolveLabel(sub),
      host: r.host || '',
      ok: Boolean(r.ok),
      status: r.status ?? 0,
      pruned: Boolean(r.pruned),
      ...(r.error ? { error: r.error } : {}),
    };
  });
  const deliveredCount = results.filter((r) => r.ok).length;
  const failedCount = results.length - deliveredCount;
  const prunedCount = results.filter((r) => r.pruned).length;
  return {
    ok: deliveredCount > 0,
    count: subs.length,
    delivered_count: deliveredCount,
    failed_count: failedCount,
    pruned_count: prunedCount,
    results,
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const PORT = Number(process.env.PORT || 3000);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// SSE client registry
const sseClients = new Set();

export function broadcastUpdate(targetChildId = null) {
  const payload = JSON.stringify({ ts: Date.now(), child_id: targetChildId });
  for (const client of sseClients) {
    if (
      client.role === 'parent' ||
      client.role === 'tablet' ||
      targetChildId === null ||
      client.childId === targetChildId
    ) {
      try {
        client.res.write(`event: update\ndata: ${payload}\n\n`);
      } catch {
        sseClients.delete(client);
      }
    }
  }
}

setInterval(() => {
  for (const client of sseClients) {
    try {
      client.res.write(`: ping ${Date.now()}\n\n`);
    } catch {
      sseClients.delete(client);
    }
  }
}, 20_000).unref?.();

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
};

const PIN_RATE_LIMIT_MAX_FAILS = 8;
const PIN_RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const PIN_RATE_LIMIT_BLOCK_MS = 60 * 1000;
const pinFailureMap = new Map();

function getClientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

function getPinBlockRemainingMs(clientIp, nowMs = Date.now()) {
  const entry = pinFailureMap.get(clientIp);
  if (!entry) return 0;
  if (entry.blockedUntil && entry.blockedUntil > nowMs) {
    return entry.blockedUntil - nowMs;
  }
  if (nowMs - entry.firstFailAt > PIN_RATE_LIMIT_WINDOW_MS) {
    pinFailureMap.delete(clientIp);
  }
  return 0;
}

function recordPinFailure(clientIp, nowMs = Date.now()) {
  if (pinFailureMap.size > 500) {
    for (const [k, v] of pinFailureMap.entries()) {
      if (nowMs - v.firstFailAt > PIN_RATE_LIMIT_WINDOW_MS && (!v.blockedUntil || v.blockedUntil <= nowMs)) {
        pinFailureMap.delete(k);
      }
    }
  }
  const existing = pinFailureMap.get(clientIp);
  if (!existing || nowMs - existing.firstFailAt > PIN_RATE_LIMIT_WINDOW_MS) {
    pinFailureMap.set(clientIp, { count: 1, firstFailAt: nowMs, blockedUntil: 0 });
    return;
  }
  existing.count += 1;
  if (existing.count >= PIN_RATE_LIMIT_MAX_FAILS) {
    existing.blockedUntil = nowMs + PIN_RATE_LIMIT_BLOCK_MS;
  }
}

function clearPinFailures(clientIp) {
  pinFailureMap.delete(clientIp);
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(html);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

async function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error('요청 크기가 너무 큽니다.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('유효하지 않은 JSON 형식입니다.'));
      }
    });
    req.on('error', reject);
  });
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function detectDeviceLabelFromUa(userAgent = '') {
  const ua = String(userAgent || '');
  if (!ua) return '';
  if (/ipad/i.test(ua)) return 'iPad';
  if (/iphone/i.test(ua)) return 'iPhone';
  if (/android/i.test(ua)) return /mobile/i.test(ua) ? 'Android' : 'Android 패드';
  if (/macintosh|windows|linux/i.test(ua)) return 'PC 브라우저';
  return '';
}

function renderIndexHtml({ title, manifestHref, appleIconHref, appleAppTitle, bootData }) {
  const templatePath = path.join(PUBLIC_DIR, 'index.html');
  let html = fs.readFileSync(templatePath, 'utf8');
  html = html
    .replaceAll('__PAGE_TITLE__', escapeHtml(title))
    .replaceAll('__MANIFEST_HREF__', escapeHtml(manifestHref))
    .replaceAll('__APPLE_ICON_HREF__', escapeHtml(appleIconHref))
    .replaceAll('__APPLE_APP_TITLE__', escapeHtml(appleAppTitle))
    .replaceAll(
      '__BOOT_SCRIPT__',
      `<script>window.__APP_BOOT__ = ${JSON.stringify({ ...bootData, version: getAppVersionInfo() })};</script>`
    );
  return html;
}

function buildParentOverview(nowMs = Date.now()) {
  const settings = getSettings();
  const children = getAllChildren();
  const parents = getAllParentMembers().map((p) => ({
    id: p.id,
    actor_key: p.actor_key,
    name: p.name,
    app_notify_enabled: Boolean(p.app_notify_enabled),
    ha_notify_enabled: Boolean(p.ha_notify_enabled),
    ha_sound_enabled: Boolean(p.ha_sound_enabled),
    notify_enabled: Boolean(p.app_notify_enabled || p.ha_notify_enabled),
    sound_enabled: Boolean(p.ha_sound_enabled),
    ha_webhook_url: p.ha_webhook_url || '',
  }));
  const snapshots = children.map((c) => {
    const snap = computeChildSnapshot(c.id, nowMs);
    if (snap?.child) {
      snap.child.ha_webhook_url = c.ha_webhook_url || '';
      snap.child.app_notify_enabled = Boolean(c.app_notify_enabled);
      snap.child.ha_notify_enabled = Boolean(c.ha_notify_enabled);
      snap.child.ha_sound_enabled = Boolean(c.ha_sound_enabled);
      snap.child.notify_enabled = Boolean(c.app_notify_enabled || c.ha_notify_enabled);
      snap.child.sound_enabled = Boolean(c.ha_sound_enabled);
    }
    return snap;
  });
  const tablets = getAllTablets().map((t) => ({
    ...t,
    allow_switch: Boolean(t.allow_switch),
    app_notify_enabled: Boolean(t.app_notify_enabled),
    ha_notify_enabled: Boolean(t.ha_notify_enabled),
    ha_sound_enabled: Boolean(t.ha_sound_enabled),
    notify_enabled: Boolean(t.app_notify_enabled || t.ha_notify_enabled),
    sound_enabled: Boolean(t.ha_sound_enabled),
    ha_webhook_url: t.ha_webhook_url || '',
  }));
  const previousWeeks = children.map((c) => ({
    child_id: c.id,
    child_name: c.name,
    summary: getPreviousWeekSummary(c.id, nowMs),
  }));
  const passkeys = db
    .prepare('SELECT id, actor_name, device_label, created_at, last_used_at FROM webauthn_credentials ORDER BY created_at DESC')
    .all();
  const pushDevices = db
    .prepare(
      `SELECT p.id, p.role, p.child_id, c.name AS child_name, p.tablet_id, t.name AS tablet_name, p.actor_name, p.actor_label, p.endpoint, p.created_at, p.last_used_at
       FROM push_subscriptions p
       LEFT JOIN children c ON c.id = p.child_id
       LEFT JOIN tablets t ON t.id = p.tablet_id
       ORDER BY p.role ASC, p.last_used_at DESC`
    )
    .all()
    .map(({ endpoint, ...d }) => ({
      ...d,
      actor_name: d.role === 'parent' ? resolveParentPushActor(d) : '',
      endpoint_hash: hashEndpoint(endpoint),
    }));
  const notifications = getNotificationsLog(40);
  const notificationsPaged = getNotificationsLogPaged({ page: 1, limit: 10 });
  const praisePending = getPraisePendingSummary();

  return {
    server_now_ms: nowMs,
    settings: {
      pin_is_default: Boolean(settings.pin_is_default),
      overtime_interval_minutes: settings.overtime_interval_minutes,
      button_theme: settings.button_theme || 'cobalt',
      ha_webhook_url: settings.ha_webhook_url,
      ha_webhook_url_parent: settings.ha_webhook_url_parent || '',
      ha_webhook_enabled: Boolean(settings.ha_webhook_enabled),
      praise_remind_enabled: Boolean(settings.praise_remind_enabled),
      praise_remind_interval_minutes: Number(settings.praise_remind_interval_minutes || 120),
      praise_remind_quiet_start: settings.praise_remind_quiet_start || '22:00',
      praise_remind_quiet_end: settings.praise_remind_quiet_end || '08:00',
      praise_cycle_end_day: Number.isInteger(Number(settings.praise_cycle_end_day))
        ? ((Number(settings.praise_cycle_end_day) % 7) + 7) % 7
        : Number.isInteger(Number(settings.praise_auto_settle_day))
          ? ((Number(settings.praise_auto_settle_day) % 7) + 7) % 7
          : 0,
      praise_week_start_day:
        ((Number.isInteger(Number(settings.praise_cycle_end_day))
          ? Number(settings.praise_cycle_end_day)
          : Number.isInteger(Number(settings.praise_auto_settle_day))
            ? Number(settings.praise_auto_settle_day)
            : 0) +
          8) %
        7,
      praise_settle_open_day: Number.isInteger(Number(settings.praise_settle_open_day))
        ? ((Number(settings.praise_settle_open_day) % 7) + 7) % 7
        : 5,
      praise_settle_open_time_hhmm: settings.praise_settle_open_time_hhmm || '17:00',
      praise_settle_holiday_early_open:
        settings.praise_settle_holiday_early_open !== 0 && settings.praise_settle_holiday_early_open !== false,
      praise_auto_settle_enabled: settings.praise_auto_settle_enabled !== 0 && settings.praise_auto_settle_enabled !== false,
      praise_auto_settle_day: Number.isInteger(Number(settings.praise_cycle_end_day))
        ? ((Number(settings.praise_cycle_end_day) % 7) + 7) % 7
        : Number.isInteger(Number(settings.praise_auto_settle_day))
          ? ((Number(settings.praise_auto_settle_day) % 7) + 7) % 7
          : 0,
      praise_auto_settle_time_hhmm: settings.praise_auto_settle_time_hhmm || '17:00',
      praise_auto_settle_last_week: settings.praise_auto_settle_last_week || '',
    },
    praise_pending_summary: praisePending,
    parents,
    children: snapshots,
    tablets,
    previous_weeks: previousWeeks,
    passkeys,
    push_devices: pushDevices,
    notifications,
    notifications_paged: notificationsPaged,
  };
}

function resolveAlertChannelPatch(body, existing) {
  const hasLegacyNotifyOnly =
    body.notify_enabled != null && body.app_notify_enabled == null && body.ha_notify_enabled == null;
  const appNotify =
    body.app_notify_enabled != null
      ? body.app_notify_enabled ? 1 : 0
      : hasLegacyNotifyOnly
        ? body.notify_enabled ? 1 : 0
        : existing.app_notify_enabled ? 1 : 0;
  const haNotify =
    body.ha_notify_enabled != null
      ? body.ha_notify_enabled ? 1 : 0
      : hasLegacyNotifyOnly
        ? body.notify_enabled ? 1 : 0
        : existing.ha_notify_enabled ? 1 : 0;
  const haSound =
    body.ha_sound_enabled != null
      ? body.ha_sound_enabled ? 1 : 0
      : body.sound_enabled != null
        ? body.sound_enabled ? 1 : 0
        : existing.ha_sound_enabled ? 1 : 0;
  const notifyEnabled = appNotify || haNotify ? 1 : 0;
  const soundEnabled = haSound;
  return { appNotify, haNotify, haSound, notifyEnabled, soundEnabled };
}

function buildTestWebhookTargetsPayload({
  target = 'all',
  targetParentMember = null,
  targetChild = null,
  targetTablet = null,
}) {
  const allChildren = getAllChildren();
  const jiwooChild = allChildren.find((c) => c.name.includes('지우')) || allChildren[0] || null;
  const junwooChild = allChildren.find((c) => c.name.includes('준우')) || (allChildren.length > 1 ? allChildren[1] : null);
  const allTablets = getAllTablets();

  const dadOn = target === 'all' || (target === 'parent' && (!targetParentMember || targetParentMember.actor_key === 'dad'));
  const momOn = target === 'all' || (target === 'parent' && (!targetParentMember || targetParentMember.actor_key === 'mom'));
  const jiwooOn = Boolean((target === 'all' || (target === 'child' && targetChild?.id === jiwooChild?.id)) && jiwooChild);
  const junwooOn = Boolean((target === 'all' || (target === 'child' && targetChild?.id === junwooChild?.id)) && junwooChild);

  const tabletTargets = allTablets.map((t) => {
    const on = target === 'all' || (target === 'tablet' && targetTablet?.id === t.id);
    return { id: t.id, name: t.name, device_type: t.device_type, notify: on, sound: on };
  });
  const ipadOn = Boolean(tabletTargets.find((t) => t.device_type === 'ipad' || t.name.includes('아이패드'))?.notify);
  const androidPadOn = Boolean(
    tabletTargets.find((t) => t.device_type === 'android' || t.name.includes('안드로이드'))?.notify
  );

  return {
    notify_dad: dadOn,
    sound_dad: dadOn,
    notify_mom: momOn,
    sound_mom: momOn,
    notify_jiwoo_phone: jiwooOn,
    sound_jiwoo_phone: jiwooOn,
    notify_junwoo_phone: junwooOn,
    sound_junwoo_phone: junwooOn,
    notify_ipad: ipadOn,
    sound_ipad: ipadOn,
    notify_android_pad: androidPadOn,
    sound_android_pad: androidPadOn,
    target_tablets: tabletTargets,
    notify_parents: dadOn || momOn,
    sound_parents: dadOn || momOn,
    notify_child: jiwooOn || junwooOn,
    sound_child: jiwooOn || junwooOn,
    sound_enabled: true,
  };
}

function requireParent(req, res) {
  const session = getParentSession(req);
  if (!session) {
    sendError(res, 401, '부모 인증이 필요합니다.');
    return null;
  }
  return session;
}

function savePushSubscription({ role, childId = null, tabletId = null, actorName = '', actorLabel, subscription, userAgent }) {
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    throw new Error('올바르지 않은 푸시 구독 정보입니다.');
  }
  const now = Date.now();
  db.prepare(
    `INSERT INTO push_subscriptions (role, child_id, tablet_id, actor_name, actor_label, endpoint, p256dh, auth, user_agent, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET
       role = excluded.role,
       child_id = excluded.child_id,
       tablet_id = excluded.tablet_id,
       actor_name = excluded.actor_name,
       actor_label = excluded.actor_label,
       p256dh = excluded.p256dh,
       auth = excluded.auth,
       user_agent = excluded.user_agent,
       last_used_at = excluded.last_used_at`
  ).run(
    role,
    childId ?? null,
    tabletId ?? null,
    actorName || '',
    actorLabel || '',
    subscription.endpoint,
    subscription.keys.p256dh,
    subscription.keys.auth,
    userAgent || '',
    now,
    now
  );
  return db
    .prepare('SELECT id, role, child_id, tablet_id, actor_name, actor_label FROM push_subscriptions WHERE endpoint = ?')
    .get(subscription.endpoint);
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    const method = req.method || 'GET';

    // -------------------- Health & VAPID --------------------
    if (method === 'GET' && pathname === '/api/health') {
      const kst = getKstParts();
      return sendJson(res, 200, { ok: true, kst_date: kst.dateStr, kst_time: kst.hhmm, ...getAppVersionInfo() });
    }

    if (method === 'GET' && pathname === '/api/push/vapid-key') {
      return sendJson(res, 200, { publicKey: getVapidPublicKey() });
    }

    // -------------------- Manifests --------------------
    if (method === 'GET' && pathname === '/manifest-parent.webmanifest') {
      return sendJson(
        res,
        200,
        {
          id: '/parent',
          name: '우리 아이 약속 수첩 (부모)',
          short_name: '약속수첩',
          description: '우리 아이 미디어·게임 시간 관리 · 칭찬 보상 · 용돈 대시보드',
          start_url: '/parent',
          scope: '/',
          display: 'standalone',
          orientation: 'portrait-primary',
          background_color: '#F6F5F1',
          theme_color: '#1E40AF',
          icons: [
            { src: '/icons/parent-192.png?v=26', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
            { src: '/icons/parent-512.png?v=26', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
          ],
        },
        { 'Content-Type': 'application/manifest+json; charset=utf-8' }
      );
    }

    const childManifestMatch = pathname.match(/^\/c\/([^/]+)\/manifest\.webmanifest$/);
    if (method === 'GET' && childManifestMatch) {
      const child = getChildByToken(decodeURIComponent(childManifestMatch[1]));
      if (!child) return sendError(res, 404, '유효하지 않은 자녀 링크입니다.');
      return sendJson(
        res,
        200,
        {
          id: `/c/${child.access_token}`,
          name: `${child.name} 약속 수첩`,
          short_name: `${child.name} 수첩`,
          description: `${child.name}의 미디어·게임 시간과 칭찬 · 용돈 약속 수첩`,
          start_url: `/c/${child.access_token}`,
          scope: '/',
          display: 'standalone',
          orientation: 'portrait-primary',
          background_color: '#F6F5F1',
          theme_color: child.avatar_color || '#0D9488',
          icons: [
            { src: '/icons/child-192.png?v=26', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
            { src: '/icons/child-512.png?v=26', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
          ],
        },
        { 'Content-Type': 'application/manifest+json; charset=utf-8' }
      );
    }

    const tabletManifestMatch = pathname.match(/^\/t\/([^/]+)\/manifest\.webmanifest$/);
    if (method === 'GET' && tabletManifestMatch) {
      const tablet = getTabletByToken(decodeURIComponent(tabletManifestMatch[1]));
      if (!tablet) return sendError(res, 404, '유효하지 않은 태블릿 링크입니다.');
      const shortName = tablet.default_child_name ? `${tablet.default_child_name} 패드` : tablet.name;
      return sendJson(
        res,
        200,
        {
          id: `/t/${tablet.access_token}`,
          name: `${tablet.name} · 약속 수첩`,
          short_name: shortName,
          description: `${tablet.name} 미디어·게임 시간 · 칭찬 · 용돈 수첩 (기본: ${tablet.default_child_name || '공용'})`,
          start_url: `/t/${tablet.access_token}`,
          scope: `/t/${tablet.access_token}`,
          display: 'standalone',
          orientation: 'any',
          background_color: '#F6F5F1',
          theme_color: tablet.default_child_avatar_color || '#2563EB',
          icons: [
            { src: '/icons/child-192.png?v=26', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
            { src: '/icons/child-512.png?v=26', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
          ],
        },
        { 'Content-Type': 'application/manifest+json; charset=utf-8' }
      );
    }

    async function startChildSession({ child, category, plannedMinutes, plannedDetail, tablet = null, deviceLabel = '' }) {
      if (!['media', 'game'].includes(category)) {
        return { error: { status: 400, message: '미디어 또는 게임 항목을 선택해 주세요.' } };
      }
      if (!Number.isInteger(plannedMinutes) || plannedMinutes < 1) {
        return { error: { status: 400, message: '예정 사용 시간은 1분 이상의 정수여야 합니다.' } };
      }
      if (!plannedDetail) {
        return { error: { status: 400, message: '자세한 사용 내용을 입력해 주세요.' } };
      }

      const now = Date.now();
      const snap = computeChildSnapshot(child.id, now);
      if (snap.active_session) {
        return { error: { status: 409, message: '이미 진행 중인 타이머가 있습니다.' } };
      }
      if (!snap.availability.can_start) {
        return { error: { status: 403, message: snap.availability.block_reason || '현재 사용할 수 없는 시간입니다.' } };
      }

      if (snap.week.remaining_seconds <= 0) {
        return { error: { status: 403, message: '남은 사용 시간이 없습니다.' } };
      }
      if (snap.week.remaining_seconds < 60) {
        return {
          error: {
            status: 403,
            message: `남은 시간이 1분 미만(${snap.week.remaining_seconds}초)이라 새 타이머를 시작할 수 없습니다.`,
          },
        };
      }
      const maxAllowedMinutes = Math.floor(snap.week.remaining_seconds / 60);
      if (plannedMinutes > maxAllowedMinutes) {
        return {
          error: {
            status: 400,
            message: `현재 남은 시간(${formatMinutesKo(maxAllowedMinutes)}) 이하로만 입력할 수 있습니다.`,
          },
        };
      }

      const weekStart = getWeekStart(now);
      const plannedEndAt = now + plannedMinutes * 60_000;
      const warn10Init = plannedMinutes <= 10 ? 1 : 0;
      const warn5Init = plannedMinutes <= 5 ? 1 : 0;
      const startedTabletId = tablet?.id ?? null;
      const startedDeviceLabel = String(tablet ? tablet.name : deviceLabel || '').trim();

      const info = db
        .prepare(
          `INSERT INTO sessions
           (child_id, week_start, category, planned_minutes, planned_detail, started_at, planned_end_at, status, notified_start, notified_warn_10, notified_warn_5, started_tablet_id, started_device_label)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'running', 1, ?, ?, ?, ?)`
        )
        .run(
          child.id,
          weekStart,
          category,
          plannedMinutes,
          plannedDetail,
          now,
          plannedEndAt,
          warn10Init,
          warn5Init,
          startedTabletId,
          startedDeviceLabel
        );

      const catLabel = category === 'game' ? '게임' : '미디어';
      const endKst = getKstParts(plannedEndAt);
      const deviceNote = startedDeviceLabel ? ` · ${startedDeviceLabel}` : '';

      await dispatchEventAlerts({
        childId: child.id,
        childName: child.name,
        childToken: child.access_token,
        startedTabletId,
        eventType: 'session_started',
        title: `▶️ ${child.name} [${catLabel}] 사용 시작${deviceNote}`,
        body: `예정 ${plannedMinutes}분 (종료 예정 ${endKst.hhmm}) · "${plannedDetail}"`,
        speech: speechSessionStarted({ childName: child.name, catLabel, plannedMinutes, endHhmm: endKst.hhmm }),
        targetParents: true,
        targetChild: false,
        tag: `session-start-${info.lastInsertRowid}`,
        parentUrl: '/parent?mode=timer&tab=overview',
        webhookPayload: {
          category,
          planned_minutes: plannedMinutes,
          planned_detail: plannedDetail,
          planned_end_time_kst: endKst.hhmm,
          weekly_remaining_minutes: snap.week.remaining_minutes_rounded,
          started_device: startedDeviceLabel || undefined,
        },
      });

      broadcastUpdate(child.id);
      return { state: computeChildSnapshot(child.id, Date.now()) };
    }

    async function endChildSession({ child, session, finalCategory, finalDetail, tablet = null, deviceLabel = '' }) {
      if (!['media', 'game'].includes(finalCategory)) {
        return { error: { status: 400, message: '항목(미디어/게임)을 선택해 주세요.' } };
      }
      if (!finalDetail) {
        return { error: { status: 400, message: '자세한 내용을 입력해 주세요.' } };
      }

      const now = Date.now();
      const durationSeconds = Math.max(1, Math.floor((now - session.started_at) / 1000));
      const overtimeSeconds = computeOvertimeSeconds(durationSeconds, session.planned_minutes);
      const endedDeviceLabel = String(tablet ? tablet.name : deviceLabel || '').trim();

      db.prepare(
        `UPDATE sessions
         SET final_category = ?, final_detail = ?, ended_at = ?, duration_seconds = ?, status = 'completed', ended_by = 'child', ended_device_label = ?
         WHERE id = ?`
      ).run(finalCategory, finalDetail, now, durationSeconds, endedDeviceLabel, session.id);

      const updatedSnap = computeChildSnapshot(child.id, now);
      const catLabel = finalCategory === 'game' ? '게임' : '미디어';
      const overPart = overtimeSeconds > 0 ? ` · ⚠️ 초과 ${formatDurationKo(overtimeSeconds)}` : '';
      const devicePart = endedDeviceLabel ? ` · ${endedDeviceLabel}` : '';

      await dispatchEventAlerts({
        childId: child.id,
        childName: child.name,
        childToken: child.access_token,
        startedTabletId: session.started_tablet_id || null,
        eventType: 'session_ended',
        title: `⏹️ ${child.name} [${catLabel}] 사용 종료${devicePart}`,
        body: `${formatDurationKo(durationSeconds)} 사용${overPart} · "${finalDetail}" (남은 시간 ${formatDurationKo(updatedSnap.week.remaining_seconds)})`,
        speech: speechSessionEnded({
          childName: child.name,
          catLabel,
          durationSeconds,
          overtimeSeconds,
          remainingSeconds: updatedSnap.week.remaining_seconds,
        }),
        targetParents: true,
        targetChild: false,
        tag: `session-end-${session.id}`,
        parentUrl: '/parent?mode=timer&tab=overview',
        webhookPayload: {
          category: finalCategory,
          detail: finalDetail,
          planned_minutes: session.planned_minutes,
          duration_seconds: durationSeconds,
          overtime_seconds: overtimeSeconds,
          weekly_remaining_seconds: updatedSnap.week.remaining_seconds,
          started_device: session.started_device_label || undefined,
          ended_device: endedDeviceLabel || undefined,
        },
      });

      broadcastUpdate(child.id);
      return { state: updatedSnap };
    }

    function buildTabletState(tablet, nowMs = Date.now()) {
      const settings = getSettings();
      const allChildren = getAllChildren();
      const ordered = [...allChildren].sort((a, b) => {
        if (a.id === tablet.default_child_id) return -1;
        if (b.id === tablet.default_child_id) return 1;
        return a.sort_order - b.sort_order || a.id - b.id;
      });
      const allSnapshots = ordered.map((c) => computeChildSnapshot(c.id, nowMs));
      const activeOnThisTablet = allSnapshots.find((s) => s.active_session?.started_tablet_id === tablet.id);
      const snapshots =
        !tablet.allow_switch && tablet.default_child_id
          ? allSnapshots.filter(
              (s) =>
                s.child.id === tablet.default_child_id ||
                (activeOnThisTablet && s.child.id === activeOnThisTablet.child.id)
            )
          : allSnapshots;

      return {
        server_now_ms: nowMs,
        tablet: {
          id: tablet.id,
          name: tablet.name,
          device_type: tablet.device_type,
          access_token: tablet.access_token,
          default_child_id: tablet.default_child_id,
          default_child_name: tablet.default_child_name || null,
          allow_switch: Boolean(tablet.allow_switch),
        },
        settings: {
          overtime_interval_minutes: settings.overtime_interval_minutes,
          button_theme: settings.button_theme || 'cobalt',
        },
        active_on_this_tablet_child_id: activeOnThisTablet ? activeOnThisTablet.child.id : null,
        push_endpoint_hashes: getPushSubscriptions('tablet', tablet.id).map((s) => hashEndpoint(s.endpoint)),
        children: snapshots,
      };
    }

    // -------------------- Child Public API (/api/child/:token/...) --------------------
    const childApiMatch = pathname.match(/^\/api\/child\/([^/]+)(\/.*)$/);
    if (childApiMatch) {
      const token = decodeURIComponent(childApiMatch[1]);
      const subPath = childApiMatch[2];
      const child = getChildByToken(token);
      if (!child) return sendError(res, 404, '유효하지 않은 자녀 접속 주소입니다.');

      if (method === 'GET' && subPath === '/state') {
        const now = Date.now();
        return sendJson(res, 200, {
          ...computeChildSnapshot(child.id, now),
          previous_week: getPreviousWeekSummary(child.id, now),
          push_endpoint_hashes: getPushSubscriptions('child', child.id).map((s) => hashEndpoint(s.endpoint)),
          notifications: db
            .prepare(
              `SELECT * FROM notifications_log
               WHERE child_id = ?
               ORDER BY created_at DESC, id DESC LIMIT 15`
            )
            .all(child.id),
        });
      }

      if (method === 'GET' && subPath === '/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const client = { role: 'child', childId: child.id, res };
        sseClients.add(client);
        res.write(`event: ready\ndata: ${JSON.stringify({ child_id: child.id })}\n\n`);
        req.on('close', () => sseClients.delete(client));
        return;
      }

      if (method === 'POST' && subPath === '/sessions/start') {
        const body = await readJsonBody(req);
        const category = body.category;
        const plannedMinutes = Number(body.planned_minutes);
        const plannedDetail = String(body.planned_detail || '').trim();
        const deviceLabel = String(body.device_label || detectDeviceLabelFromUa(req.headers['user-agent']) || '').trim();

        const result = await startChildSession({
          child,
          category,
          plannedMinutes,
          plannedDetail,
          deviceLabel,
        });
        if (result.error) return sendError(res, result.error.status, result.error.message);
        return sendJson(res, 201, { ok: true, state: result.state });
      }

      const endMatch = subPath.match(/^\/sessions\/(\d+)\/end$/);
      if (method === 'POST' && endMatch) {
        const sessionId = Number(endMatch[1]);
        const body = await readJsonBody(req);
        const session = db
          .prepare('SELECT * FROM sessions WHERE id = ? AND child_id = ?')
          .get(sessionId, child.id);

        if (!session) return sendError(res, 404, '세션을 찾을 수 없습니다.');
        if (session.status !== 'running') return sendError(res, 409, '이미 종료된 기록입니다.');

        const finalCategory = body.category || session.category;
        const finalDetail = String(body.detail ?? session.planned_detail).trim();
        const deviceLabel = String(body.device_label || detectDeviceLabelFromUa(req.headers['user-agent']) || '').trim();

        const result = await endChildSession({
          child,
          session,
          finalCategory,
          finalDetail,
          deviceLabel,
        });
        if (result.error) return sendError(res, result.error.status, result.error.message);
        return sendJson(res, 200, { ok: true, state: result.state });
      }

      if (method === 'POST' && subPath === '/push/subscribe') {
        const body = await readJsonBody(req);
        const ua = req.headers['user-agent'] || '';
        const devLabel = String(body.device_label || detectDeviceLabelFromUa(ua) || '').trim();
        const actorLabel = devLabel ? `${child.name} (${devLabel})` : `${child.name} 기기`;
        const saved = savePushSubscription({
          role: 'child',
          childId: child.id,
          actorLabel,
          subscription: body.subscription,
          userAgent: ua,
        });
        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, device: saved });
      }

      if (method === 'POST' && subPath === '/push/test') {
        if (!child.app_notify_enabled) {
          return sendError(res, 403, '부모 화면에서 앱 알림이 꺼져 있어 테스트 알림을 보낼 수 없어요.');
        }
        const subs = getPushSubscriptions('child', child.id);
        if (subs.length === 0) {
          return sendError(res, 400, '먼저 이 기기에서 알림 허용을 켜주세요.');
        }
        const rawResults = await Promise.all(
          subs.map((sub) =>
            sendWebPush(sub, {
              title: `🔔 ${child.name} 테스트 알림`,
              body: '시간 경고 알림이 정상적으로 연결되었습니다!',
              tag: `test-child-${child.id}`,
              url: `/c/${child.access_token}`,
              icon: '/icons/child-192.png?v=26',
              badge: '/icons/child-192.png?v=26',
              timestamp: Date.now(),
            })
          )
        );
        const summary = summarizePushTestResults(subs, rawResults, (s) => s.actor_label || `${child.name} 기기`);
        if (summary.pruned_count > 0) broadcastUpdate(null);
        return sendJson(res, 200, summary);
      }

      if (subPath.startsWith('/praise/') || subPath.startsWith('/allowance')) {
        const handled = await handleChildPraiseRoute({
          req,
          res,
          method,
          subPath,
          parsedUrl,
          child,
          sourceDevice: 'child_ui',
          readJsonBody,
          sendJson,
          sendError,
          broadcastUpdate,
        });
        if (handled !== false) return;
      }

      return sendError(res, 404, '존재하지 않는 요청입니다.');
    }

    // -------------------- Tablet Public API (/api/tablet/:token/...) --------------------
    const tabletApiMatch = pathname.match(/^\/api\/tablet\/([^/]+)(\/.*)$/);
    if (tabletApiMatch) {
      const token = decodeURIComponent(tabletApiMatch[1]);
      const subPath = tabletApiMatch[2];
      const tablet = getTabletByToken(token);
      if (!tablet) return sendError(res, 404, '유효하지 않은 태블릿 접속 주소입니다.');

      if (method === 'GET' && subPath === '/state') {
        return sendJson(res, 200, buildTabletState(tablet, Date.now()));
      }

      if (method === 'GET' && subPath === '/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const client = { role: 'tablet', tabletId: tablet.id, childId: null, res };
        sseClients.add(client);
        res.write(`event: ready\ndata: ${JSON.stringify({ tablet_id: tablet.id })}\n\n`);
        req.on('close', () => sseClients.delete(client));
        return;
      }

      if (method === 'POST' && subPath === '/sessions/start') {
        const body = await readJsonBody(req);
        const targetChildId = body.child_id != null ? Number(body.child_id) : tablet.default_child_id;
        if (!targetChildId) return sendError(res, 400, '사용할 자녀를 선택해 주세요.');
        if (!tablet.allow_switch && tablet.default_child_id && targetChildId !== tablet.default_child_id) {
          return sendError(res, 403, '이 태블릿은 지정된 자녀만 사용할 수 있습니다.');
        }

        const child = db.prepare('SELECT * FROM children WHERE id = ?').get(targetChildId);
        if (!child) return sendError(res, 404, '자녀 정보를 찾을 수 없습니다.');

        const result = await startChildSession({
          child,
          category: body.category,
          plannedMinutes: Number(body.planned_minutes),
          plannedDetail: String(body.planned_detail || '').trim(),
          tablet,
        });
        if (result.error) return sendError(res, result.error.status, result.error.message);
        return sendJson(res, 201, {
          ok: true,
          child_id: child.id,
          state: result.state,
          tablet_state: buildTabletState(tablet, Date.now()),
        });
      }

      const tabletEndMatch = subPath.match(/^\/sessions\/(\d+)\/end$/);
      if (method === 'POST' && tabletEndMatch) {
        const sessionId = Number(tabletEndMatch[1]);
        const body = await readJsonBody(req);
        const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
        if (!session) return sendError(res, 404, '세션을 찾을 수 없습니다.');
        if (
          !tablet.allow_switch &&
          tablet.default_child_id &&
          session.child_id !== tablet.default_child_id &&
          session.started_tablet_id !== tablet.id
        ) {
          return sendError(res, 403, '이 태블릿에서는 해당 자녀의 세션을 종료할 수 없습니다.');
        }
        if (session.status !== 'running') return sendError(res, 409, '이미 종료된 기록입니다.');

        const child = db.prepare('SELECT * FROM children WHERE id = ?').get(session.child_id);
        if (!child) return sendError(res, 404, '자녀 정보를 찾을 수 없습니다.');

        const result = await endChildSession({
          child,
          session,
          finalCategory: body.category || session.category,
          finalDetail: String(body.detail ?? session.planned_detail).trim(),
          tablet,
        });
        if (result.error) return sendError(res, result.error.status, result.error.message);
        return sendJson(res, 200, {
          ok: true,
          child_id: child.id,
          state: result.state,
          tablet_state: buildTabletState(tablet, Date.now()),
        });
      }

      if (method === 'POST' && subPath === '/push/subscribe') {
        const body = await readJsonBody(req);
        const ua = req.headers['user-agent'] || '';
        const defaultNote = tablet.default_child_name ? `기본: ${tablet.default_child_name}` : '공용';
        const saved = savePushSubscription({
          role: 'tablet',
          childId: tablet.default_child_id ?? null,
          tabletId: tablet.id,
          actorLabel: `${tablet.name} (${defaultNote})`,
          subscription: body.subscription,
          userAgent: ua,
        });
        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, device: saved });
      }

      if (method === 'POST' && subPath === '/push/test') {
        if (!tablet.app_notify_enabled) {
          return sendError(res, 403, `부모 화면에서 ${tablet.name} 앱 알림이 꺼져 있어 테스트 알림을 보낼 수 없어요.`);
        }
        const subs = getPushSubscriptions('tablet', tablet.id);
        if (subs.length === 0) {
          return sendError(res, 400, '먼저 이 태블릿에서 알림 허용을 켜주세요.');
        }
        const rawResults = await Promise.all(
          subs.map((sub) =>
            sendWebPush(sub, {
              title: `🔔 ${tablet.name} 테스트 알림`,
              body: `기본(${tablet.default_child_name || '공용'}) 및 공용 사용 시 시간 경고가 이 태블릿으로 울립니다!`,
              tag: `test-tablet-${tablet.id}`,
              url: `/t/${tablet.access_token}`,
              icon: '/icons/child-192.png?v=26',
              badge: '/icons/child-192.png?v=26',
              timestamp: Date.now(),
            })
          )
        );
        const summary = summarizePushTestResults(subs, rawResults, (s) => s.actor_label || tablet.name);
        if (summary.pruned_count > 0) broadcastUpdate(null);
        return sendJson(res, 200, summary);
      }

      if (subPath.startsWith('/praise/') || subPath.startsWith('/allowance')) {
        const queryChild = parsedUrl.searchParams.get('child_id');
        const targetChildId = queryChild ? Number(queryChild) : tablet.default_child_id;
        if (!targetChildId) return sendError(res, 400, '대상 자녀를 선택해 주세요.');
        if (!tablet.allow_switch && tablet.default_child_id && targetChildId !== tablet.default_child_id) {
          return sendError(res, 403, '이 태블릿은 지정된 자녀만 사용할 수 있습니다.');
        }
        const targetChild = getChildById(targetChildId);
        if (!targetChild) return sendError(res, 404, '자녀 정보를 찾을 수 없습니다.');
        const handled = await handleChildPraiseRoute({
          req,
          res,
          method,
          subPath,
          parsedUrl,
          child: targetChild,
          sourceDevice: 'tablet_ui',
          readJsonBody,
          sendJson,
          sendError,
          broadcastUpdate,
        });
        if (handled !== false) return;
      }

      return sendError(res, 404, '존재하지 않는 요청입니다.');
    }

    // -------------------- Parent Auth & WebAuthn --------------------
    if (method === 'GET' && pathname === '/api/parent/auth/status') {
      const session = getParentSession(req);
      const settings = getSettings();
      const passkeyCount = db.prepare('SELECT COUNT(*) AS cnt FROM webauthn_credentials').get().cnt;
      return sendJson(res, 200, {
        authenticated: Boolean(session),
        actor: session?.actor || null,
        pin_is_default: Boolean(settings.pin_is_default),
        passkey_count: passkeyCount,
      });
    }

    if (method === 'POST' && pathname === '/api/parent/auth/login-pin') {
      const clientIp = getClientIp(req);
      const blockedMs = getPinBlockRemainingMs(clientIp);
      if (blockedMs > 0) {
        const waitSec = Math.max(1, Math.ceil(blockedMs / 1000));
        return sendError(res, 429, `PIN 입력을 여러 번 틀렸습니다. ${waitSec}초 후 다시 시도해 주세요.`);
      }

      const body = await readJsonBody(req);
      const pin = String(body.pin || '').trim();
      const actor = body.actor_name === '엄마' ? '엄마' : '아빠';
      const settings = getSettings();

      if (!verifyPinHash(pin, settings.parent_pin_hash)) {
        recordPinFailure(clientIp);
        return sendError(res, 401, 'PIN 번호가 올바르지 않습니다.');
      }

      clearPinFailures(clientIp);
      const token = signSessionToken(actor);
      return sendJson(
        res,
        200,
        { ok: true, actor, pin_is_default: Boolean(settings.pin_is_default) },
        { 'Set-Cookie': buildSetCookieHeader(req, token) }
      );
    }

    if (method === 'POST' && pathname === '/api/parent/auth/logout') {
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildClearCookieHeader(req) });
    }

    if (method === 'POST' && pathname === '/api/parent/webauthn/login/options') {
      try {
        const options = createAuthenticationOptions(req);
        return sendJson(res, 200, options);
      } catch (err) {
        return sendError(res, 400, err.message);
      }
    }

    if (method === 'POST' && pathname === '/api/parent/webauthn/login/verify') {
      try {
        const body = await readJsonBody(req);
        const verified = verifyAuthentication(req, body);
        clearPinFailures(getClientIp(req));
        const token = signSessionToken(verified.actor_name);
        return sendJson(
          res,
          200,
          { ok: true, actor: verified.actor_name, device_label: verified.device_label },
          { 'Set-Cookie': buildSetCookieHeader(req, token) }
        );
      } catch (err) {
        return sendError(res, 401, err.message);
      }
    }

    // -------------------- Protected Parent APIs --------------------
    if (pathname.startsWith('/api/parent/')) {
      const session = requireParent(req, res);
      if (!session) return;

      if (method === 'GET' && pathname === '/api/parent/overview') {
        return sendJson(res, 200, buildParentOverview(Date.now()));
      }

      if (method === 'GET' && pathname === '/api/parent/notifications') {
        const page = Number(parsedUrl.searchParams.get('page') || 1);
        const limit = Number(parsedUrl.searchParams.get('limit') || 10);
        const cParam = parsedUrl.searchParams.get('child_id');
        const childId = cParam && cParam !== 'all' ? Number(cParam) : null;
        return sendJson(
          res,
          200,
          getNotificationsLogPaged({
            page,
            limit,
            childId: Number.isInteger(childId) ? childId : null,
          })
        );
      }

      const handledPraise = await handleParentPraiseRoute({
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
        securityHeaders: SECURITY_HEADERS,
      });
      if (handledPraise !== false) return;

      const weekHistMatch = pathname.match(/^\/api\/parent\/children\/(\d+)\/week\/(\d{4}-\d{2}-\d{2})$/);
      if (method === 'GET' && weekHistMatch) {
        const childId = Number(weekHistMatch[1]);
        const weekStart = weekHistMatch[2];
        const child = db.prepare('SELECT * FROM children WHERE id = ?').get(childId);
        if (!child) return sendError(res, 404, '자녀 정보를 찾을 수 없습니다.');
        const ledger = db
          .prepare('SELECT * FROM weekly_ledgers WHERE child_id = ? AND week_start = ?')
          .get(childId, weekStart);
        if (!ledger) {
          return sendJson(res, 200, { exists: false, week_start: weekStart });
        }
        const holidays = db
          .prepare('SELECT * FROM holidays WHERE child_id = ? AND week_start = ? ORDER BY holiday_date ASC, id ASC')
          .all(childId, weekStart);
        const adjustments = db
          .prepare('SELECT * FROM adjustments WHERE child_id = ? AND week_start = ? ORDER BY created_at DESC, id DESC')
          .all(childId, weekStart);
        const sessions = db
          .prepare('SELECT * FROM sessions WHERE child_id = ? AND week_start = ? ORDER BY started_at DESC, id DESC')
          .all(childId, weekStart);
        const holidayBonus = holidays.reduce((sum, h) => sum + h.bonus_minutes, 0);
        const manualOnlyAdj = adjustments
          .filter((a) => a.kind === 'manual')
          .reduce((sum, a) => sum + a.delta_minutes, 0);
        const praiseAdj = adjustments
          .filter((a) => a.kind === 'praise')
          .reduce((sum, a) => sum + a.delta_minutes, 0);
        const manualAdj = manualOnlyAdj + praiseAdj;
        const usedSeconds = sessions
          .filter((s) => s.status !== 'running')
          .reduce((sum, s) => sum + s.duration_seconds, 0);
        const totalAllowedMinutes = ledger.base_minutes + ledger.carryover_minutes + holidayBonus + manualAdj;
        return sendJson(res, 200, {
          exists: true,
          week_start: weekStart,
          week_label: formatWeekRangeKo(weekStart),
          ledger,
          total_allowed_minutes: totalAllowedMinutes,
          holiday_bonus_minutes: holidayBonus,
          manual_adjustment_minutes: manualAdj,
          manual_only_minutes: manualOnlyAdj,
          praise_adjustment_minutes: praiseAdj,
          used_seconds: usedSeconds,
          remaining_seconds: totalAllowedMinutes * 60 - usedSeconds,
          holidays,
          adjustments,
          sessions,
        });
      }

      if (method === 'GET' && pathname === '/api/parent/records/calendar') {
        const fromStr = parsedUrl.searchParams.get('from') || '';
        const toStr = parsedUrl.searchParams.get('to') || '';
        const rawChild = parsedUrl.searchParams.get('child_id') || '';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(fromStr) || !/^\d{4}-\d{2}-\d{2}$/.test(toStr) || fromStr > toStr) {
          return sendError(res, 400, '유효한 조회 기간(from/to)이 필요합니다.');
        }
        const fromMs = parseDateStrUtcMidnightKst(fromStr);
        const toEndMs = parseDateStrUtcMidnightKst(addDaysToDateStr(toStr, 1));
        const hasChild = rawChild && rawChild !== 'all' && Number.isInteger(Number(rawChild));
        const childIdNum = hasChild ? Number(rawChild) : null;

        const sessions = hasChild
          ? db
              .prepare(
                `SELECT s.*, c.name AS child_name
                 FROM sessions s
                 JOIN children c ON c.id = s.child_id
                 WHERE s.child_id = ? AND s.started_at >= ? AND s.started_at < ?
                 ORDER BY s.started_at DESC, s.id DESC`
              )
              .all(childIdNum, fromMs, toEndMs)
          : db
              .prepare(
                `SELECT s.*, c.name AS child_name
                 FROM sessions s
                 JOIN children c ON c.id = s.child_id
                 WHERE s.started_at >= ? AND s.started_at < ?
                 ORDER BY s.started_at DESC, s.id DESC`
              )
              .all(fromMs, toEndMs);

        const holidays = hasChild
          ? db
              .prepare(
                `SELECT h.*, c.name AS child_name
                 FROM holidays h
                 JOIN children c ON c.id = h.child_id
                 WHERE h.child_id = ? AND h.holiday_date >= ? AND h.holiday_date <= ?
                 ORDER BY h.holiday_date DESC, h.id DESC`
              )
              .all(childIdNum, fromStr, toStr)
          : db
              .prepare(
                `SELECT h.*, c.name AS child_name
                 FROM holidays h
                 JOIN children c ON c.id = h.child_id
                 WHERE h.holiday_date >= ? AND h.holiday_date <= ?
                 ORDER BY h.holiday_date DESC, h.id DESC`
              )
              .all(fromStr, toStr);

        const adjustments = hasChild
          ? db
              .prepare(
                `SELECT a.*, c.name AS child_name
                 FROM adjustments a
                 JOIN children c ON c.id = a.child_id
                 WHERE a.child_id = ? AND a.created_at >= ? AND a.created_at < ?
                 ORDER BY a.created_at DESC, a.id DESC`
              )
              .all(childIdNum, fromMs, toEndMs)
          : db
              .prepare(
                `SELECT a.*, c.name AS child_name
                 FROM adjustments a
                 JOIN children c ON c.id = a.child_id
                 WHERE a.created_at >= ? AND a.created_at < ?
                 ORDER BY a.created_at DESC, a.id DESC`
              )
              .all(fromMs, toEndMs);

        const dayMap = new Map();
        const ensureDay = (dateKey) => {
          if (!dayMap.has(dateKey)) {
            dayMap.set(dateKey, {
              check_date: dateKey,
              session_count: 0,
              normal_count: 0,
              overtime_count: 0,
              adjust_count: 0,
              used_seconds: 0,
              achieved_count: 0,
              missed_count: 0,
              settled_count: 0,
              total_count: 0,
            });
          }
          return dayMap.get(dateKey);
        };

        for (const s of sessions) {
          const dk = getKstParts(s.started_at).dateStr;
          const entry = ensureDay(dk);
          entry.session_count += 1;
          entry.used_seconds += Number(s.duration_seconds || 0);
          const over = s.status !== 'running' ? computeOvertimeSeconds(s.duration_seconds, s.planned_minutes) : 0;
          if (over > 0) entry.overtime_count += 1;
          else entry.normal_count += 1;
        }
        for (const h of holidays) {
          const dk = /^\d{4}-\d{2}-\d{2}$/.test(String(h.holiday_date || ''))
            ? h.holiday_date
            : getKstParts(h.created_at).dateStr;
          ensureDay(dk).adjust_count += 1;
        }
        for (const a of adjustments) {
          const dk = getKstParts(a.created_at).dateStr;
          ensureDay(dk).adjust_count += 1;
        }

        // Map timer stats onto weeklyCalendar's color classes:
        // normal -> green (state-ok), overtime -> red (state-miss), mixed -> amber, adjust-only -> blue (state-settled)
        const days = Array.from(dayMap.values()).map((d) => {
          if (d.session_count > 0) {
            return {
              ...d,
              achieved_count: d.normal_count,
              missed_count: d.overtime_count,
              settled_count: 0,
              total_count: d.session_count + d.adjust_count,
            };
          }
          return {
            ...d,
            achieved_count: d.adjust_count,
            missed_count: 0,
            settled_count: d.adjust_count,
            total_count: d.adjust_count,
          };
        });

        return sendJson(res, 200, {
          from: fromStr,
          to: toStr,
          child_id: childIdNum,
          days,
          sessions,
          holidays,
          adjustments,
          span_days: Math.round((toEndMs - fromMs) / DAY_MS),
        });
      }

      if (method === 'GET' && pathname === '/api/parent/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const client = { role: 'parent', childId: null, res };
        sseClients.add(client);
        res.write(`event: ready\ndata: ${JSON.stringify({ actor: session.actor })}\n\n`);
        req.on('close', () => sseClients.delete(client));
        return;
      }

      // Parent WebAuthn Registration
      if (method === 'POST' && pathname === '/api/parent/webauthn/register/options') {
        const body = await readJsonBody(req);
        const actorName = body.actor_name === '엄마' ? '엄마' : body.actor_name === '아빠' ? '아빠' : session.actor;
        const deviceLabel = String(body.device_label || '').trim();
        const options = createRegistrationOptions(req, actorName, deviceLabel);
        return sendJson(res, 200, options);
      }

      if (method === 'POST' && pathname === '/api/parent/webauthn/register/verify') {
        try {
          const body = await readJsonBody(req);
          const saved = verifyRegistration(req, body);
          broadcastUpdate(null);
          return sendJson(res, 200, { ok: true, credential: saved });
        } catch (err) {
          return sendError(res, 400, err.message);
        }
      }

      const delCredMatch = pathname.match(/^\/api\/parent\/webauthn\/([^/]+)$/);
      if (method === 'DELETE' && delCredMatch) {
        const id = decodeURIComponent(delCredMatch[1]);
        db.prepare('DELETE FROM webauthn_credentials WHERE id = ?').run(id);
        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true });
      }

      // Child Settings & Token Rotation
      const childSettingsMatch = pathname.match(/^\/api\/parent\/children\/(\d+)\/settings$/);
      if (method === 'PUT' && childSettingsMatch) {
        const childId = Number(childSettingsMatch[1]);
        const child = db.prepare('SELECT * FROM children WHERE id = ?').get(childId);
        if (!child) return sendError(res, 404, '자녀 정보를 찾을 수 없습니다.');

        const body = await readJsonBody(req);
        const name = body.name != null ? String(body.name).trim() : child.name;
        const defaultMinutes =
          body.default_weekly_minutes != null ? Number(body.default_weekly_minutes) : child.default_weekly_minutes;
        const weekdayAllowed =
          body.weekday_allowed != null ? (body.weekday_allowed ? 1 : 0) : child.weekday_allowed;
        const { appNotify, haNotify, haSound, notifyEnabled, soundEnabled } = resolveAlertChannelPatch(body, child);
        const applyCurrentWeek = body.apply_to_current_week !== false;

        if (!name) return sendError(res, 400, '자녀 이름을 입력해 주세요.');
        if (!Number.isInteger(defaultMinutes) || defaultMinutes < 0 || defaultMinutes > 3000) {
          return sendError(res, 400, '기본 주말 시간은 0~3000분 사이의 정수여야 합니다.');
        }

        const now = Date.now();
        db.prepare(
          `UPDATE children
           SET name = ?, default_weekly_minutes = ?, weekday_allowed = ?,
               notify_enabled = ?, sound_enabled = ?,
               app_notify_enabled = ?, ha_notify_enabled = ?, ha_sound_enabled = ?
           WHERE id = ?`
        ).run(name, defaultMinutes, weekdayAllowed, notifyEnabled, soundEnabled, appNotify, haNotify, haSound, childId);

        const currentWeek = getWeekStart(now);
        const ledger = ensureWeekLedger(childId, currentWeek, now);
        if (applyCurrentWeek && body.default_weekly_minutes != null && ledger) {
          db.prepare('UPDATE weekly_ledgers SET base_minutes = ? WHERE id = ?').run(defaultMinutes, ledger.id);
        }

        if (body.default_weekly_minutes != null && defaultMinutes !== child.default_weekly_minutes) {
          await dispatchEventAlerts({
            childId,
            childName: name,
            childToken: child.access_token,
            eventType: 'base_minutes_updated',
            title: `⚙️ ${name} 주말 기본 시간 변경 (${session.actor})`,
            body: `${formatMinutesKo(child.default_weekly_minutes)} → ${formatMinutesKo(defaultMinutes)}`,
            targetParents: true,
            excludeParentActor: session.actor,
            targetChild: true,
            tag: `base-update-${childId}`,
            parentUrl: '/parent?mode=timer&tab=overview',
            childQuery: 'mode=timer',
          });
        } else if (body.weekday_allowed != null && weekdayAllowed !== child.weekday_allowed) {
          await dispatchEventAlerts({
            childId,
            childName: name,
            childToken: child.access_token,
            eventType: 'weekday_override_updated',
            title: `🔓 ${name} 평일 사용 ${weekdayAllowed ? '허용' : '잠금'} (${session.actor})`,
            body: weekdayAllowed ? '평일에도 시작 버튼을 누를 수 있어요.' : '주말과 공휴일에만 시작할 수 있어요.',
            targetParents: true,
            excludeParentActor: session.actor,
            targetChild: true,
            tag: `weekday-override-${childId}`,
            parentUrl: '/parent?mode=timer&tab=overview',
            childQuery: 'mode=timer',
          });
        }

        broadcastUpdate(childId);
        return sendJson(res, 200, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      // Parent Member Notification & HA Sound Settings (아빠 / 엄마)
      const parentMemberMatch = pathname.match(/^\/api\/parent\/parents\/([^/]+)\/settings$/);
      if (method === 'PUT' && parentMemberMatch) {
        const keyOrName = decodeURIComponent(parentMemberMatch[1]);
        const parentMember = getParentMemberByKey(keyOrName);
        if (!parentMember) return sendError(res, 404, '부모 구성원 정보를 찾을 수 없습니다.');

        const body = await readJsonBody(req);
        const { appNotify, haNotify, haSound, notifyEnabled, soundEnabled } = resolveAlertChannelPatch(
          body,
          parentMember
        );
        const haWebhookUrl =
          body.ha_webhook_url != null ? String(body.ha_webhook_url).trim() : parentMember.ha_webhook_url || '';

        if (haWebhookUrl && !isValidHttpUrl(haWebhookUrl)) {
          return sendError(res, 400, '부모 구성원별 Home Assistant Webhook URL은 올바른 http:// 또는 https:// 주소여야 합니다.');
        }

        db.prepare(
          `UPDATE parent_members
           SET notify_enabled = ?, sound_enabled = ?,
               app_notify_enabled = ?, ha_notify_enabled = ?, ha_sound_enabled = ?,
               ha_webhook_url = ?, updated_at = ?
           WHERE id = ?`
        ).run(notifyEnabled, soundEnabled, appNotify, haNotify, haSound, haWebhookUrl, Date.now(), parentMember.id);

        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      const rotateMatch = pathname.match(/^\/api\/parent\/children\/(\d+)\/rotate-token$/);
      if (method === 'POST' && rotateMatch) {
        const childId = Number(rotateMatch[1]);
        const newToken = generateAccessToken();
        db.prepare('UPDATE children SET access_token = ? WHERE id = ?').run(newToken, childId);
        broadcastUpdate(childId);
        return sendJson(res, 200, { ok: true, access_token: newToken, overview: buildParentOverview(Date.now()) });
      }

      // Tablet Management (Create, Update, Rotate Token, Delete)
      if (method === 'POST' && pathname === '/api/parent/tablets') {
        const body = await readJsonBody(req);
        const name = String(body.name || '').trim();
        const deviceType = ['ipad', 'android', 'tablet'].includes(body.device_type) ? body.device_type : 'tablet';
        const defaultChildId = body.default_child_id != null && body.default_child_id !== '' ? Number(body.default_child_id) : null;
        const allowSwitch = body.allow_switch === true ? 1 : 0;

        if (!name) return sendError(res, 400, '태블릿 이름을 입력해 주세요.');
        if (defaultChildId != null) {
          const ch = db.prepare('SELECT id FROM children WHERE id = ?').get(defaultChildId);
          if (!ch) return sendError(res, 404, '지정한 기본 자녀 정보를 찾을 수 없습니다.');
        }

        const maxSort = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM tablets').get().m || 0;
        const info = db
          .prepare(
            `INSERT INTO tablets (name, device_type, access_token, default_child_id, allow_switch, app_notify_enabled, ha_notify_enabled, ha_sound_enabled, ha_webhook_url, sort_order, created_at)
             VALUES (?, ?, ?, ?, ?, 1, 1, 1, '', ?, ?)`
          )
          .run(name, deviceType, generateAccessToken(), defaultChildId, allowSwitch, maxSort + 1, Date.now());

        broadcastUpdate(null);
        return sendJson(res, 201, {
          ok: true,
          tablet: getTabletById(info.lastInsertRowid),
          overview: buildParentOverview(Date.now()),
        });
      }

      const tabletSettingsPutMatch = pathname.match(/^\/api\/parent\/tablets\/(\d+)(?:\/settings)?$/);
      if (method === 'PUT' && tabletSettingsPutMatch) {
        const tabletId = Number(tabletSettingsPutMatch[1]);
        const tablet = getTabletById(tabletId);
        if (!tablet) return sendError(res, 404, '태블릿 정보를 찾을 수 없습니다.');

        const body = await readJsonBody(req);
        const name = body.name != null ? String(body.name).trim() : tablet.name;
        const deviceType =
          body.device_type != null && ['ipad', 'android', 'tablet'].includes(body.device_type)
            ? body.device_type
            : tablet.device_type;
        const defaultChildId =
          body.default_child_id !== undefined
            ? body.default_child_id === null || body.default_child_id === ''
              ? null
              : Number(body.default_child_id)
            : tablet.default_child_id;
        const allowSwitch = body.allow_switch != null ? (body.allow_switch ? 1 : 0) : tablet.allow_switch;
        const { appNotify, haNotify, haSound } = resolveAlertChannelPatch(body, tablet);
        const haWebhookUrl =
          body.ha_webhook_url != null ? String(body.ha_webhook_url).trim() : tablet.ha_webhook_url || '';

        if (!name) return sendError(res, 400, '태블릿 이름을 입력해 주세요.');
        if (haWebhookUrl && !isValidHttpUrl(haWebhookUrl)) {
          return sendError(res, 400, '태블릿별 Home Assistant Webhook URL은 올바른 http:// 또는 https:// 주소여야 합니다.');
        }
        if (defaultChildId != null) {
          const ch = db.prepare('SELECT id FROM children WHERE id = ?').get(defaultChildId);
          if (!ch) return sendError(res, 404, '지정한 기본 자녀 정보를 찾을 수 없습니다.');
        }

        db.prepare(
          `UPDATE tablets
           SET name = ?, device_type = ?, default_child_id = ?, allow_switch = ?,
               app_notify_enabled = ?, ha_notify_enabled = ?, ha_sound_enabled = ?, ha_webhook_url = ?
           WHERE id = ?`
        ).run(name, deviceType, defaultChildId, allowSwitch, appNotify, haNotify, haSound, haWebhookUrl, tabletId);

        db.prepare("UPDATE push_subscriptions SET child_id = ? WHERE role = 'tablet' AND tablet_id = ?").run(
          defaultChildId,
          tabletId
        );

        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      const tabletSettingsMatch = pathname.match(/^\/api\/parent\/tablets\/(\d+)$/);
      if (method === 'DELETE' && tabletSettingsMatch) {
        const tabletId = Number(tabletSettingsMatch[1]);
        const tablet = getTabletById(tabletId);
        if (!tablet) return sendError(res, 404, '태블릿 정보를 찾을 수 없습니다.');
        db.prepare('DELETE FROM tablets WHERE id = ?').run(tabletId);
        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      const tabletRotateMatch = pathname.match(/^\/api\/parent\/tablets\/(\d+)\/rotate-token$/);
      if (method === 'POST' && tabletRotateMatch) {
        const tabletId = Number(tabletRotateMatch[1]);
        const tablet = getTabletById(tabletId);
        if (!tablet) return sendError(res, 404, '태블릿 정보를 찾을 수 없습니다.');
        const newToken = generateAccessToken();
        db.prepare('UPDATE tablets SET access_token = ? WHERE id = ?').run(newToken, tabletId);
        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, access_token: newToken, overview: buildParentOverview(Date.now()) });
      }

      // Remote Force-End Session
      const forceEndMatch = pathname.match(/^\/api\/parent\/sessions\/(\d+)\/force-end$/);
      if (method === 'POST' && forceEndMatch) {
        const sessionId = Number(forceEndMatch[1]);
        const s = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId);
        if (!s) return sendError(res, 404, '세션을 찾을 수 없습니다.');
        if (s.status !== 'running') return sendError(res, 409, '이미 종료된 세션입니다.');

        const body = await readJsonBody(req);
        const child = db.prepare('SELECT * FROM children WHERE id = ?').get(s.child_id);
        const now = Date.now();
        const durationSeconds = Math.max(1, Math.floor((now - s.started_at) / 1000));
        const finalCategory = body.category || s.category;
        const finalDetail = String(body.detail ?? (s.planned_detail || '')).trim() || '(부모 원격 종료)';
        const devSuffix = detectDeviceLabelFromUa(req.headers['user-agent']);
        const endedDeviceLabel = devSuffix ? `${session.actor} (${devSuffix})` : session.actor;

        db.prepare(
          `UPDATE sessions
           SET final_category = ?, final_detail = ?, ended_at = ?, duration_seconds = ?, status = 'force_ended', ended_by = ?, ended_device_label = ?
           WHERE id = ?`
        ).run(finalCategory, finalDetail, now, durationSeconds, session.actor, endedDeviceLabel, s.id);

        const updatedSnap = computeChildSnapshot(s.child_id, now);
        await dispatchEventAlerts({
          childId: s.child_id,
          childName: child.name,
          childToken: child.access_token,
          startedTabletId: s.started_tablet_id || null,
          eventType: 'session_force_ended',
          title: `🛑 ${child.name} 사용 원격 종료 (${session.actor})`,
          body: `${formatDurationKo(durationSeconds)} 사용 처리됨 · 남은 시간 ${formatDurationKo(updatedSnap.week.remaining_seconds)}`,
          targetParents: true,
          excludeParentActor: session.actor,
          targetChild: true,
          tag: `session-end-${s.id}`,
          parentUrl: '/parent?mode=timer&tab=overview',
          childQuery: 'mode=timer',
          webhookPayload: {
            ended_by: session.actor,
            duration_seconds: durationSeconds,
            weekly_remaining_seconds: updatedSnap.week.remaining_seconds,
          },
        });

        broadcastUpdate(s.child_id);
        return sendJson(res, 200, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      // Holidays (Add / Delete)
      if (method === 'POST' && pathname === '/api/parent/holidays') {
        const body = await readJsonBody(req);
        const childIds = Array.isArray(body.child_ids) ? body.child_ids.map(Number) : [];
        const holidayDate = String(body.holiday_date || '').trim();
        const title = String(body.title || '').trim();
        const bonusMinutes = Number(body.bonus_minutes);

        if (childIds.length === 0) return sendError(res, 400, '대상 자녀를 선택해 주세요.');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(holidayDate)) {
          return sendError(res, 400, '날짜 형식(YYYY-MM-DD)이 올바르지 않습니다.');
        }
        if (!title) return sendError(res, 400, '공휴일/쉬는 날 이름을 입력해 주세요.');
        // 0분 = 추가 시간 없이 '쉬는 날'로만 등록 (평일이어도 타이머 사용 가능)
        if (!Number.isInteger(bonusMinutes) || bonusMinutes < 0 || bonusMinutes > 1440) {
          return sendError(res, 400, '추가 시간은 0분 이상 1440분 이하로 입력해 주세요.');
        }

        const now = Date.now();
        const weekStart = getWeekStart(holidayDate);

        for (const cid of childIds) {
          const child = db.prepare('SELECT * FROM children WHERE id = ?').get(cid);
          if (!child) continue;
          ensureWeekLedger(cid, weekStart, now);
          db.prepare(
            `INSERT INTO holidays (child_id, week_start, holiday_date, title, bonus_minutes, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          ).run(cid, weekStart, holidayDate, title, bonusMinutes, session.actor, now);

          await dispatchEventAlerts({
            childId: cid,
            childName: child.name,
            childToken: child.access_token,
            eventType: 'holiday_added',
            title:
              bonusMinutes > 0
                ? `🎉 ${child.name} 공휴일 추가 +${bonusMinutes}분 (${session.actor})`
                : `🎉 ${child.name} 쉬는 날 등록 (${session.actor})`,
            body:
              bonusMinutes > 0
                ? `${holidayDate} ${title} · 사용 가능 시간이 ${formatMinutesKo(bonusMinutes)} 늘었어요!`
                : `${holidayDate} ${title} · 이날은 평일이어도 남은 시간으로 사용할 수 있어요.`,
            targetParents: true,
            excludeParentActor: session.actor,
            targetChild: true,
            tag: `holiday-${cid}-${holidayDate}`,
            parentUrl: '/parent?mode=timer&tab=records',
            childQuery: 'mode=timer&tab=ledger',
          });
          broadcastUpdate(cid);
        }

        return sendJson(res, 201, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      const delHolidayMatch = pathname.match(/^\/api\/parent\/holidays\/(\d+)$/);
      if (method === 'DELETE' && delHolidayMatch) {
        const id = Number(delHolidayMatch[1]);
        const row = db.prepare('SELECT * FROM holidays WHERE id = ?').get(id);
        if (!row) return sendError(res, 404, '공휴일 내역을 찾을 수 없습니다.');
        db.prepare('DELETE FROM holidays WHERE id = ?').run(id);
        broadcastUpdate(row.child_id);
        return sendJson(res, 200, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      // Manual Adjustments (+/- with reason)
      if (method === 'POST' && pathname === '/api/parent/adjustments') {
        const body = await readJsonBody(req);
        const childId = Number(body.child_id);
        const deltaMinutes = Number(body.delta_minutes);
        const reason = String(body.reason || '').trim();

        const child = db.prepare('SELECT * FROM children WHERE id = ?').get(childId);
        if (!child) return sendError(res, 404, '자녀 정보를 찾을 수 없습니다.');
        if (!Number.isInteger(deltaMinutes) || deltaMinutes === 0 || Math.abs(deltaMinutes) > 1440) {
          return sendError(res, 400, '가감 시간은 0이 아닌 정수(±1440분 이내)여야 합니다.');
        }
        if (!reason) return sendError(res, 400, '가감 사유를 반드시 입력해 주세요.');

        const now = Date.now();
        const weekStart = getWeekStart(now);
        ensureWeekLedger(childId, weekStart, now);

        db.prepare(
          `INSERT INTO adjustments (child_id, week_start, delta_minutes, reason, kind, created_by, created_at)
           VALUES (?, ?, ?, ?, 'manual', ?, ?)`
        ).run(childId, weekStart, deltaMinutes, reason, session.actor, now);

        const signStr = deltaMinutes > 0 ? `+${deltaMinutes}분` : `${deltaMinutes}분`;
        await dispatchEventAlerts({
          childId,
          childName: child.name,
          childToken: child.access_token,
          eventType: 'time_adjusted',
          title: `${deltaMinutes > 0 ? '➕' : '➖'} ${child.name} 시간 ${signStr} (${session.actor})`,
          body: `사유: ${reason}`,
          targetParents: true,
          excludeParentActor: session.actor,
          targetChild: true,
          tag: `adj-${childId}-${now}`,
          parentUrl: '/parent?mode=timer&tab=records',
          childQuery: 'mode=timer&tab=ledger',
        });

        broadcastUpdate(childId);
        return sendJson(res, 201, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      const delAdjMatch = pathname.match(/^\/api\/parent\/adjustments\/(\d+)$/);
      if (method === 'DELETE' && delAdjMatch) {
        const id = Number(delAdjMatch[1]);
        const row = db.prepare('SELECT * FROM adjustments WHERE id = ?').get(id);
        if (!row) return sendError(res, 404, '가감 내역을 찾을 수 없습니다.');
        if (row.kind === 'carryover') {
          return sendError(res, 400, '자동 이월 기록은 삭제할 수 없습니다. 수시 가감으로 조정해 주세요.');
        }
        if (row.kind === 'praise' || row.kind !== 'manual') {
          return sendError(res, 400, '칭찬·벌칙 정산으로 반영된 시간 기록은 삭제할 수 없습니다. 수시 가감으로 조정해 주세요.');
        }
        db.prepare('DELETE FROM adjustments WHERE id = ?').run(id);
        broadcastUpdate(row.child_id);
        return sendJson(res, 200, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      // Sunday 20:00 Carryover Choice
      if (method === 'POST' && pathname === '/api/parent/carryover') {
        const body = await readJsonBody(req);
        const childId = Number(body.child_id);
        const choice = body.choice;
        if (!['apply', 'skip'].includes(choice)) {
          return sendError(res, 400, '이월 선택은 apply 또는 skip이어야 합니다.');
        }
        const child = db.prepare('SELECT * FROM children WHERE id = ?').get(childId);
        if (!child) return sendError(res, 404, '자녀 정보를 찾을 수 없습니다.');

        const now = Date.now();
        const currentWeek = getWeekStart(now);
        const ledger = ensureWeekLedger(childId, currentWeek, now);

        db.prepare(
          `UPDATE weekly_ledgers
           SET carryover_choice_next_week = ?, carryover_decided_by = ?, carryover_decided_at = ?
           WHERE id = ?`
        ).run(choice, session.actor, now, ledger.id);

        broadcastUpdate(childId);
        return sendJson(res, 200, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      // Global Parent Settings (overtime interval, HA Webhook, PIN change)
      if (method === 'PUT' && pathname === '/api/parent/settings') {
        const body = await readJsonBody(req);
        const currentSettings = getSettings();

        const interval =
          body.overtime_interval_minutes != null
            ? Number(body.overtime_interval_minutes)
            : currentSettings.overtime_interval_minutes;

        if (!Number.isInteger(interval) || interval < 1 || interval > 60) {
          return sendError(res, 400, '초과 알림 간격은 1~60분 사이의 정수여야 합니다.');
        }

        const validThemes = ['cobalt', 'mint', 'indigo', 'coral', 'rose'];
        const buttonTheme =
          body.button_theme != null ? String(body.button_theme).trim() : currentSettings.button_theme || 'cobalt';
        if (!validThemes.includes(buttonTheme) && !/^#[0-9a-f]{6}$/i.test(buttonTheme)) {
          return sendError(res, 400, '유효하지 않은 버튼 색상 테마입니다.');
        }

        const haUrl =
          body.ha_webhook_url != null ? String(body.ha_webhook_url).trim() : (currentSettings.ha_webhook_url || '');
        const haUrlParent =
          body.ha_webhook_url_parent != null
            ? String(body.ha_webhook_url_parent).trim()
            : (currentSettings.ha_webhook_url_parent || '');
        const haEnabled =
          body.ha_webhook_enabled != null
            ? body.ha_webhook_enabled
              ? 1
              : 0
            : currentSettings.ha_webhook_enabled;

        if (haUrl && !isValidHttpUrl(haUrl)) {
          return sendError(res, 400, 'Home Assistant 기본 Webhook URL은 올바른 http:// 또는 https:// 주소여야 합니다.');
        }
        if (haUrlParent && !isValidHttpUrl(haUrlParent)) {
          return sendError(res, 400, 'Home Assistant 부모 전용 Webhook URL은 올바른 http:// 또는 https:// 주소여야 합니다.');
        }

        const childWebhookEntries = [];
        if (body.child_ha_webhooks && typeof body.child_ha_webhooks === 'object') {
          for (const [cidKey, rawUrl] of Object.entries(body.child_ha_webhooks)) {
            const cid = Number(cidKey);
            const cleanUrl = String(rawUrl || '').trim();
            if (!Number.isInteger(cid)) continue;
            if (cleanUrl && !isValidHttpUrl(cleanUrl)) {
              return sendError(res, 400, '자녀별 Home Assistant Webhook URL은 올바른 http:// 또는 https:// 주소여야 합니다.');
            }
            childWebhookEntries.push([cid, cleanUrl]);
          }
        }

        const parentWebhookEntries = [];
        if (body.parent_ha_webhooks && typeof body.parent_ha_webhooks === 'object') {
          for (const [pKey, rawUrl] of Object.entries(body.parent_ha_webhooks)) {
            const parentRow = getParentMemberByKey(pKey);
            if (!parentRow) continue;
            const cleanUrl = String(rawUrl || '').trim();
            if (cleanUrl && !isValidHttpUrl(cleanUrl)) {
              return sendError(res, 400, `${parentRow.name} 전용 Home Assistant Webhook URL은 올바른 http:// 또는 https:// 주소여야 합니다.`);
            }
            parentWebhookEntries.push([parentRow.id, cleanUrl]);
          }
        }

        const tabletWebhookEntries = [];
        if (body.tablet_ha_webhooks && typeof body.tablet_ha_webhooks === 'object') {
          for (const [tidKey, rawUrl] of Object.entries(body.tablet_ha_webhooks)) {
            const tid = Number(tidKey);
            if (!Number.isInteger(tid)) continue;
            const tabletRow = getTabletById(tid);
            if (!tabletRow) continue;
            const cleanUrl = String(rawUrl || '').trim();
            if (cleanUrl && !isValidHttpUrl(cleanUrl)) {
              return sendError(res, 400, `${tabletRow.name} 전용 Home Assistant Webhook URL은 올바른 http:// 또는 https:// 주소여야 합니다.`);
            }
            tabletWebhookEntries.push([tid, cleanUrl]);
          }
        }

        let newPinHash = currentSettings.parent_pin_hash;
        let pinIsDefault = currentSettings.pin_is_default;

        if (body.new_pin) {
          const newPin = String(body.new_pin).trim();
          const currentPin = String(body.current_pin || '').trim();
          if (!verifyPinHash(currentPin, currentSettings.parent_pin_hash)) {
            return sendError(res, 400, '현재 PIN 번호가 일치하지 않습니다.');
          }
          if (!/^\d{4,8}$/.test(newPin)) {
            return sendError(res, 400, '새 PIN 번호는 4~8자리 숫자로 입력해 주세요.');
          }
          newPinHash = hashPin(newPin);
          pinIsDefault = 0;
        }

        db.prepare(
          `UPDATE settings
           SET parent_pin_hash = ?, pin_is_default = ?, overtime_interval_minutes = ?,
               button_theme = ?, ha_webhook_url = ?, ha_webhook_url_parent = ?, ha_webhook_enabled = ?, updated_at = ?
           WHERE id = 1`
        ).run(newPinHash, pinIsDefault, interval, buttonTheme, haUrl, haUrlParent, haEnabled, Date.now());

        if (childWebhookEntries.length > 0) {
          const updateChildHook = db.prepare('UPDATE children SET ha_webhook_url = ? WHERE id = ?');
          for (const [cid, cleanUrl] of childWebhookEntries) {
            updateChildHook.run(cleanUrl, cid);
          }
        }

        if (parentWebhookEntries.length > 0) {
          const nowTs = Date.now();
          const updateParentHook = db.prepare('UPDATE parent_members SET ha_webhook_url = ?, updated_at = ? WHERE id = ?');
          for (const [pid, cleanUrl] of parentWebhookEntries) {
            updateParentHook.run(cleanUrl, nowTs, pid);
          }
        }

        if (tabletWebhookEntries.length > 0) {
          const updateTabletHook = db.prepare('UPDATE tablets SET ha_webhook_url = ? WHERE id = ?');
          for (const [tid, cleanUrl] of tabletWebhookEntries) {
            updateTabletHook.run(cleanUrl, tid);
          }
        }

        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      if (method === 'POST' && pathname === '/api/parent/settings/test-webhook') {
        const body = await readJsonBody(req);
        const savedSettings = getSettings();
        const globalUrl =
          body.ha_webhook_url != null
            ? String(body.ha_webhook_url).trim()
            : String(savedSettings?.ha_webhook_url || '').trim();
        const parentOverrideUrl =
          body.ha_webhook_url_parent != null
            ? String(body.ha_webhook_url_parent).trim()
            : String(savedSettings?.ha_webhook_url_parent || '').trim();

        if (globalUrl && !isValidHttpUrl(globalUrl)) {
          return sendError(res, 400, '기본 Webhook URL 형식이 올바르지 않습니다.');
        }
        if (parentOverrideUrl && !isValidHttpUrl(parentOverrideUrl)) {
          return sendError(res, 400, '부모 전용 Webhook URL 형식이 올바르지 않습니다.');
        }

        const target = ['all', 'parent', 'child', 'tablet'].includes(body.target) ? body.target : 'all';
        const requestedChildId = body.child_id != null ? Number(body.child_id) : null;
        const targetChild =
          target === 'child' && Number.isInteger(requestedChildId) ? getChildById(requestedChildId) : null;
        if (target === 'child' && !targetChild) {
          return sendError(res, 400, '테스트할 자녀 기기를 찾을 수 없습니다.');
        }

        const requestedTabletId = body.tablet_id != null ? Number(body.tablet_id) : null;
        const targetTablet =
          target === 'tablet' && Number.isInteger(requestedTabletId) ? getTabletById(requestedTabletId) : null;
        if (target === 'tablet' && !targetTablet) {
          return sendError(res, 400, '테스트할 태블릿 기기를 찾을 수 없습니다.');
        }

        const requestedActor = body.actor_key || body.actor_name || '';
        const targetParentMember =
          target === 'parent' && requestedActor ? getParentMemberByKey(requestedActor) : null;
        if (target === 'parent' && requestedActor && !targetParentMember) {
          return sendError(res, 400, '테스트할 부모 구성원을 찾을 수 없습니다.');
        }

        const childWebhookOverrides =
          body.child_ha_webhooks && typeof body.child_ha_webhooks === 'object' ? body.child_ha_webhooks : null;
        const getChildEffectiveHook = (childRow) => {
          if (!childRow) return '';
          if (childWebhookOverrides && Object.prototype.hasOwnProperty.call(childWebhookOverrides, String(childRow.id))) {
            return String(childWebhookOverrides[String(childRow.id)] || '').trim();
          }
          return String(childRow.ha_webhook_url || '').trim();
        };

        const parentWebhookOverrides =
          body.parent_ha_webhooks && typeof body.parent_ha_webhooks === 'object' ? body.parent_ha_webhooks : null;
        const getParentEffectiveHook = (parentRow) => {
          if (!parentRow) return '';
          if (parentWebhookOverrides) {
            if (Object.prototype.hasOwnProperty.call(parentWebhookOverrides, parentRow.actor_key)) {
              return String(parentWebhookOverrides[parentRow.actor_key] || '').trim();
            }
            if (Object.prototype.hasOwnProperty.call(parentWebhookOverrides, parentRow.name)) {
              return String(parentWebhookOverrides[parentRow.name] || '').trim();
            }
          }
          return String(parentRow.ha_webhook_url || '').trim();
        };

        const tabletWebhookOverrides =
          body.tablet_ha_webhooks && typeof body.tablet_ha_webhooks === 'object' ? body.tablet_ha_webhooks : null;
        const getTabletEffectiveHook = (tabletRow) => {
          if (!tabletRow) return '';
          if (tabletWebhookOverrides && Object.prototype.hasOwnProperty.call(tabletWebhookOverrides, String(tabletRow.id))) {
            return String(tabletWebhookOverrides[String(tabletRow.id)] || '').trim();
          }
          return String(tabletRow.ha_webhook_url || '').trim();
        };

        const postHook = async (destUrl, payloadObj) => {
          const r = await fetch(destUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(withSpeechText(payloadObj)),
            signal: AbortSignal.timeout(5000),
          });
          return { ok: r.ok, status: r.status, url: destUrl };
        };

        try {
          if (target === 'parent') {
            if (targetParentMember) {
              const memberOwnUrl = getParentEffectiveHook(targetParentMember);
              if (memberOwnUrl && !isValidHttpUrl(memberOwnUrl)) {
                return sendError(res, 400, `${targetParentMember.name} 전용 Webhook URL 형식이 올바르지 않습니다.`);
              }
              const destUrl = memberOwnUrl || parentOverrideUrl || globalUrl;
              if (!isValidHttpUrl(destUrl)) {
                return sendError(res, 400, '먼저 설정 · 연동 탭에서 Home Assistant Webhook URL을 입력·저장해 주세요.');
              }
              const r = await postHook(destUrl, {
                event: 'test_webhook',
                target: 'parent',
                target_actor: targetParentMember.name,
                actor_key: targetParentMember.actor_key,
                child_id: null,
                child_name: '',
                actor: session.actor,
                ...buildTestWebhookTargetsPayload({ target: 'parent', targetParentMember }),
                title: `🔔 [소리 테스트] ${targetParentMember.name} 기기`,
                message: `${session.actor}님이 보낸 ${targetParentMember.name} 기기 소리 테스트입니다.`,
                timestamp: new Date().toISOString(),
              });
              return sendJson(res, 200, {
                ok: r.ok,
                status: r.status,
                target,
                actor_key: targetParentMember.actor_key,
                actor_name: targetParentMember.name,
                child_name: '',
                delivery_mode: memberOwnUrl || parentOverrideUrl ? 'dedicated_url' : 'shared_url',
                dispatched_count: 1,
              });
            }

            const destUrl = parentOverrideUrl || globalUrl;
            if (isValidHttpUrl(destUrl)) {
              const r = await postHook(destUrl, {
                event: 'test_webhook',
                target: 'parent',
                child_id: null,
                child_name: '',
                actor: session.actor,
                ...buildTestWebhookTargetsPayload({ target: 'parent' }),
                title: '🔔 [소리 테스트] 부모 기기',
                message: `${session.actor}님이 부모 앱에서 보낸 부모 기기 소리 테스트입니다.`,
                timestamp: new Date().toISOString(),
              });
              return sendJson(res, 200, {
                ok: r.ok,
                status: r.status,
                target,
                child_name: '',
                delivery_mode: parentOverrideUrl ? 'dedicated_url' : 'shared_url',
                dispatched_count: 1,
              });
            }

            const parentFanout = [];
            const seenParentUrls = new Set();
            for (const pm of getAllParentMembers()) {
              const pUrl = getParentEffectiveHook(pm);
              if (pUrl && !isValidHttpUrl(pUrl)) {
                return sendError(res, 400, `${pm.name} 전용 Webhook URL 형식이 올바르지 않습니다.`);
              }
              if (pUrl && !seenParentUrls.has(pUrl)) {
                seenParentUrls.add(pUrl);
                parentFanout.push(
                  postHook(pUrl, {
                    event: 'test_webhook',
                    target: 'parent',
                    target_actor: pm.name,
                    actor_key: pm.actor_key,
                    child_id: null,
                    child_name: '',
                    actor: session.actor,
                    ...buildTestWebhookTargetsPayload({ target: 'parent', targetParentMember: pm }),
                    title: `🔔 [소리 테스트] ${pm.name} 기기`,
                    message: `${session.actor}님이 부모 앱에서 보낸 부모 기기 소리 테스트입니다.`,
                    timestamp: new Date().toISOString(),
                  })
                );
              }
            }
            if (parentFanout.length === 0) {
              return sendError(res, 400, '먼저 설정 · 연동 탭에서 Home Assistant Webhook URL을 입력·저장해 주세요.');
            }
            const responses = await Promise.all(parentFanout);
            const firstBad = responses.find((r) => !r.ok);
            return sendJson(res, 200, {
              ok: responses.every((r) => r.ok),
              status: firstBad ? firstBad.status : responses[0].status,
              target,
              child_name: '',
              delivery_mode: 'dedicated_fanout',
              dispatched_count: responses.length,
            });
          }

          if (target === 'child') {
            const childOwnUrl = getChildEffectiveHook(targetChild);
            if (childOwnUrl && !isValidHttpUrl(childOwnUrl)) {
              return sendError(res, 400, `${targetChild.name} 전용 Webhook URL 형식이 올바르지 않습니다.`);
            }
            const destUrl = childOwnUrl || globalUrl;
            if (!isValidHttpUrl(destUrl)) {
              return sendError(res, 400, '먼저 설정 · 연동 탭에서 Home Assistant Webhook URL을 입력·저장해 주세요.');
            }
            const r = await postHook(destUrl, {
              event: 'test_webhook',
              target: 'child',
              child_id: targetChild.id,
              child_name: targetChild.name,
              actor: session.actor,
              ...buildTestWebhookTargetsPayload({ target: 'child', targetChild }),
              title: `🔔 [소리 테스트] ${targetChild.name} 핸드폰`,
              message: `${targetChild.name} 핸드폰 소리 테스트입니다.`,
              timestamp: new Date().toISOString(),
            });
            return sendJson(res, 200, {
              ok: r.ok,
              status: r.status,
              target,
              child_name: targetChild.name,
              delivery_mode: childOwnUrl ? 'dedicated_url' : 'shared_url',
              dispatched_count: 1,
            });
          }

          if (target === 'tablet') {
            const tabletOwnUrl = getTabletEffectiveHook(targetTablet);
            if (tabletOwnUrl && !isValidHttpUrl(tabletOwnUrl)) {
              return sendError(res, 400, `${targetTablet.name} 전용 Webhook URL 형식이 올바르지 않습니다.`);
            }
            const destUrl = tabletOwnUrl || globalUrl;
            if (!isValidHttpUrl(destUrl)) {
              return sendError(res, 400, '먼저 설정 · 연동 탭에서 Home Assistant Webhook URL을 입력·저장해 주세요.');
            }
            const r = await postHook(destUrl, {
              event: 'test_webhook',
              target: 'tablet',
              tablet_id: targetTablet.id,
              target_tablet: targetTablet.name,
              child_id: null,
              child_name: '',
              actor: session.actor,
              ...buildTestWebhookTargetsPayload({ target: 'tablet', targetTablet }),
              title: `🔔 [소리 테스트] ${targetTablet.name}`,
              message: `${targetTablet.name} 소리 테스트입니다.`,
              timestamp: new Date().toISOString(),
            });
            return sendJson(res, 200, {
              ok: r.ok,
              status: r.status,
              target,
              tablet_id: targetTablet.id,
              tablet_name: targetTablet.name,
              child_name: '',
              delivery_mode: tabletOwnUrl ? 'dedicated_url' : 'shared_url',
              dispatched_count: 1,
            });
          }

          // target === 'all'
          if (isValidHttpUrl(globalUrl)) {
            const r = await postHook(globalUrl, {
              event: 'test_webhook',
              target: 'all',
              child_id: null,
              child_name: '',
              actor: session.actor,
              ...buildTestWebhookTargetsPayload({ target: 'all' }),
              title: '🔔 [소리 테스트] 우리 아이 약속 수첩 전체 기기',
              message: '우리 아이 약속 수첩 앱에서 보낸 전체 기기 소리 테스트입니다.',
              timestamp: new Date().toISOString(),
            });
            return sendJson(res, 200, {
              ok: r.ok,
              status: r.status,
              target: 'all',
              child_name: '',
              delivery_mode: 'shared_url',
              dispatched_count: 1,
            });
          }

          // Fallback fan-out if globalUrl is blank and user only filled per-target URLs
          const fanout = [];
          const seenUrls = new Set();
          if (parentOverrideUrl && isValidHttpUrl(parentOverrideUrl)) {
            seenUrls.add(parentOverrideUrl);
            fanout.push(
              postHook(parentOverrideUrl, {
                event: 'test_webhook',
                target: 'parent',
                child_id: null,
                child_name: '',
                actor: session.actor,
                ...buildTestWebhookTargetsPayload({ target: 'parent' }),
                title: '🔔 [소리 테스트] 우리 아이 약속 수첩 전체 기기',
                message: '우리 아이 약속 수첩 앱에서 보낸 전체 기기 소리 테스트입니다.',
                timestamp: new Date().toISOString(),
              })
            );
          }
          for (const pm of getAllParentMembers()) {
            const pUrl = getParentEffectiveHook(pm);
            if (pUrl && !isValidHttpUrl(pUrl)) {
              return sendError(res, 400, `${pm.name} 전용 Webhook URL 형식이 올바르지 않습니다.`);
            }
            if (pUrl && !seenUrls.has(pUrl)) {
              seenUrls.add(pUrl);
              fanout.push(
                postHook(pUrl, {
                  event: 'test_webhook',
                  target: 'parent',
                  target_actor: pm.name,
                  actor_key: pm.actor_key,
                  child_id: null,
                  child_name: '',
                  actor: session.actor,
                  ...buildTestWebhookTargetsPayload({ target: 'parent', targetParentMember: pm }),
                  title: `🔔 [소리 테스트] ${pm.name} 기기`,
                  message: '우리 아이 약속 수첩 앱에서 보낸 전체 기기 소리 테스트입니다.',
                  timestamp: new Date().toISOString(),
                })
              );
            }
          }
          for (const ch of getAllChildren()) {
            const cUrl = getChildEffectiveHook(ch);
            if (cUrl && !isValidHttpUrl(cUrl)) {
              return sendError(res, 400, `${ch.name} 전용 Webhook URL 형식이 올바르지 않습니다.`);
            }
            if (cUrl && !seenUrls.has(cUrl)) {
              seenUrls.add(cUrl);
              fanout.push(
                postHook(cUrl, {
                  event: 'test_webhook',
                  target: 'child',
                  child_id: ch.id,
                  child_name: ch.name,
                  actor: session.actor,
                  ...buildTestWebhookTargetsPayload({ target: 'child', targetChild: ch }),
                  title: `🔔 [소리 테스트] ${ch.name} 핸드폰`,
                  message: '우리 아이 약속 수첩 앱에서 보낸 전체 기기 소리 테스트입니다.',
                  timestamp: new Date().toISOString(),
                })
              );
            }
          }
          for (const tb of getAllTablets()) {
            const tUrl = getTabletEffectiveHook(tb);
            if (tUrl && !isValidHttpUrl(tUrl)) {
              return sendError(res, 400, `${tb.name} 전용 Webhook URL 형식이 올바르지 않습니다.`);
            }
            if (tUrl && !seenUrls.has(tUrl)) {
              seenUrls.add(tUrl);
              fanout.push(
                postHook(tUrl, {
                  event: 'test_webhook',
                  target: 'tablet',
                  tablet_id: tb.id,
                  target_tablet: tb.name,
                  child_id: null,
                  child_name: '',
                  actor: session.actor,
                  ...buildTestWebhookTargetsPayload({ target: 'tablet', targetTablet: tb }),
                  title: `🔔 [소리 테스트] ${tb.name}`,
                  message: '우리 아이 약속 수첩 앱에서 보낸 전체 기기 소리 테스트입니다.',
                  timestamp: new Date().toISOString(),
                })
              );
            }
          }

          if (fanout.length === 0) {
            return sendError(res, 400, '먼저 설정 · 연동 탭에서 Home Assistant Webhook URL을 입력·저장해 주세요.');
          }
          const responses = await Promise.all(fanout);
          const allOk = responses.every((r) => r.ok);
          const firstBad = responses.find((r) => !r.ok);
          return sendJson(res, 200, {
            ok: allOk,
            status: firstBad ? firstBad.status : responses[0].status,
            target: 'all',
            child_name: '',
            delivery_mode: 'dedicated_fanout',
            dispatched_count: responses.length,
          });
        } catch (err) {
          return sendError(res, 502, `Webhook 호출 실패: ${err.message}`);
        }
      }

      // Parent Push Subscriptions
      if (method === 'POST' && pathname === '/api/parent/push/subscribe') {
        const body = await readJsonBody(req);
        const actorName = session.actor === '엄마' ? '엄마' : '아빠';
        const label = String(body.actor_label || `${actorName} 기기`).trim();
        const saved = savePushSubscription({
          role: 'parent',
          childId: null,
          actorName,
          actorLabel: label,
          subscription: body.subscription,
          userAgent: req.headers['user-agent'] || '',
        });
        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, device: saved });
      }

      const parentPushItemMatch = pathname.match(/^\/api\/parent\/push\/(\d+)$/);
      if (method === 'PUT' && parentPushItemMatch) {
        const id = Number(parentPushItemMatch[1]);
        const sub = db.prepare('SELECT * FROM push_subscriptions WHERE id = ?').get(id);
        if (!sub) return sendError(res, 404, '등록된 알림 기기를 찾을 수 없습니다.');
        if (sub.role !== 'parent') return sendError(res, 400, '부모 기기만 담당 사용자를 변경할 수 있습니다.');
        const body = await readJsonBody(req);
        const parentRow = getParentMemberByKey(body.actor_name || body.actor_key);
        if (!parentRow) return sendError(res, 400, '담당 부모는 아빠 또는 엄마여야 합니다.');
        db.prepare('UPDATE push_subscriptions SET actor_name = ? WHERE id = ?').run(parentRow.name, id);
        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      if (method === 'DELETE' && parentPushItemMatch) {
        const id = Number(parentPushItemMatch[1]);
        db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(id);
        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      if (method === 'POST' && pathname === '/api/parent/push/test') {
        const body = await readJsonBody(req);
        const target = ['all', 'parent', 'child', 'tablet'].includes(body.target) ? body.target : 'parent';
        let targetChild = null;
        let targetTablet = null;
        let targetParentMember = null;
        let subs = [];

        if (target === 'parent') {
          const requestedActor = body.actor_name || body.actor_key || '';
          if (requestedActor) {
            targetParentMember = getParentMemberByKey(requestedActor);
            if (!targetParentMember) {
              return sendError(res, 400, '테스트할 부모 구성원을 찾을 수 없습니다.');
            }
            subs = getPushSubscriptionsWithTokens('parent').filter(
              (s) => resolveParentPushActor(s) === targetParentMember.name
            );
            if (subs.length === 0) {
              return sendError(
                res,
                400,
                `등록된 ${targetParentMember.name} 알림 기기가 없습니다. ${targetParentMember.name} 계정으로 로그인한 기기에서 알림 켜기를 허용해 주세요.`
              );
            }
          } else {
            subs = getPushSubscriptionsWithTokens('parent');
            if (subs.length === 0) {
              return sendError(res, 400, '등록된 부모 알림 기기가 없습니다. 부모 기기에서 먼저 알림 켜기를 허용해 주세요.');
            }
          }
        } else if (target === 'child') {
          const cid = Number(body.child_id);
          targetChild = Number.isInteger(cid) ? getChildById(cid) : null;
          if (!targetChild) {
            return sendError(res, 400, '테스트할 자녀를 찾을 수 없습니다.');
          }
          const activeSession = db
            .prepare("SELECT started_tablet_id FROM sessions WHERE child_id = ? AND status = 'running' LIMIT 1")
            .get(targetChild.id);
          subs = getTargetPushSubscriptionsForChildAlert(
            targetChild.id,
            activeSession?.started_tablet_id ?? null,
            { ignoreAppNotifyGate: true }
          );
          if (subs.length === 0) {
            return sendError(
              res,
              400,
              `${targetChild.name} 기기(스마트폰/담당 태블릿)에 연결된 웹 푸시 알림이 없습니다. 해당 기기에서 알림 허용을 켜주세요.`
            );
          }
        } else if (target === 'tablet') {
          const tid = Number(body.tablet_id);
          targetTablet = Number.isInteger(tid) ? getTabletById(tid) : null;
          if (!targetTablet) {
            return sendError(res, 400, '테스트할 태블릿 정보를 찾을 수 없습니다.');
          }
          subs = getPushSubscriptionsWithTokens('tablet', targetTablet.id);
          if (subs.length === 0) {
            return sendError(
              res,
              400,
              `${targetTablet.name}에 연결된 웹 푸시 알림이 없습니다. 해당 태블릿에서 알림 허용을 켜주세요.`
            );
          }
        } else {
          subs = getPushSubscriptionsWithTokens();
          if (subs.length === 0) {
            return sendError(res, 400, '웹 푸시 알림이 연결된 가족 기기가 아직 없습니다.');
          }
        }

        const notifTimestamp = Date.now();
        const title =
          target === 'parent'
            ? targetParentMember
              ? `🔔 [테스트] ${targetParentMember.name} 기기 알림`
              : '🔔 [테스트] 부모 기기 알림'
            : target === 'child'
              ? `🔔 [테스트] ${targetChild.name} 기기 알림`
              : target === 'tablet'
                ? `🔔 [테스트] ${targetTablet.name} 알림`
                : '🔔 [테스트] 전체 가족 알림';

        const bodyText =
          target === 'parent'
            ? targetParentMember
              ? `${session.actor}님이 보낸 ${targetParentMember.name} 전용 테스트 알림입니다. ${targetParentMember.name} 기기에만 도착합니다.`
              : `${session.actor}님이 보낸 부모 전용 테스트 알림입니다. 부모 기기에만 도착합니다.`
            : target === 'child'
              ? `${session.actor}님이 보낸 ${targetChild.name} 전용 테스트 알림입니다. ${targetChild.name} 기기에만 도착합니다.`
              : target === 'tablet'
                ? `${session.actor}님이 보낸 ${targetTablet.name} 전용 테스트 알림입니다.`
                : `${session.actor}님이 보낸 전체 가족 기기 테스트 알림입니다.`;

        const rawResults = await Promise.all(
          subs.map((sub) => {
            const isParent = sub.role === 'parent';
            const isTablet = sub.role === 'tablet' && sub.tablet_token;
            const url = isParent
              ? '/parent'
              : isTablet
                ? targetChild && sub.tablet_default_child_id !== targetChild.id
                  ? `/t/${sub.tablet_token}?child=${targetChild.id}`
                  : `/t/${sub.tablet_token}`
                : sub.child_token
                  ? `/c/${sub.child_token}`
                  : '/';
            const icon = isParent ? '/icons/parent-192.png?v=26' : '/icons/child-192.png?v=26';
            const tag =
              target === 'all'
                ? `test-all-${sub.role}-${sub.id}`
                : target === 'parent'
                  ? targetParentMember
                    ? `test-parent-${targetParentMember.actor_key}`
                    : 'test-parent'
                  : target === 'tablet'
                    ? `test-tablet-${targetTablet.id}`
                    : `test-child-${targetChild.id}`;
            return sendWebPush(sub, {
              title,
              body: bodyText,
              tag,
              url,
              icon,
              badge: icon,
              timestamp: notifTimestamp,
            });
          })
        );

        const summary = summarizePushTestResults(
          subs,
          rawResults,
          (s) => s.actor_label || s.tablet_name || s.child_name || s.role
        );
        if (summary.pruned_count > 0) broadcastUpdate(null);
        const devices = subs.map((s) => s.actor_label || s.tablet_name || s.child_name || s.role);

        return sendJson(res, 200, {
          ...summary,
          target,
          actor_key: targetParentMember?.actor_key || '',
          actor_name: targetParentMember?.name || '',
          child_name: targetChild?.name || '',
          tablet_name: targetTablet?.name || '',
          devices,
        });
      }

      return sendError(res, 404, '존재하지 않는 API 경로입니다.');
    }

    // -------------------- Static Files (/icons, /sw.js, /src, etc.) --------------------
    if (method === 'GET' && (pathname.startsWith('/icons/') || pathname.startsWith('/src/') || pathname === '/sw.js')) {
      const srcDir = path.join(ROOT_DIR, 'src');
      const isSrc = pathname.startsWith('/src/');
      const baseDir = isSrc ? ROOT_DIR : PUBLIC_DIR;
      const allowedPrefix = (isSrc ? srcDir : PUBLIC_DIR) + path.sep;
      let decodedPath;
      try {
        decodedPath = decodeURIComponent(pathname);
      } catch {
        return sendError(res, 400, 'Bad request');
      }
      const filePath = path.resolve(baseDir, '.' + decodedPath);
      if (!filePath.startsWith(allowedPrefix) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        return sendError(res, 404, 'File not found');
      }
      const ext = path.extname(filePath);
      const cacheControl =
        pathname === '/sw.js'
          ? 'no-cache, no-store, must-revalidate'
          : isSrc
            ? 'no-cache, must-revalidate'
            : 'public, max-age=86400';
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': cacheControl,
        ...SECURITY_HEADERS,
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    // -------------------- HTML SPA Routes --------------------
    if (method === 'GET' && pathname === '/') {
      const html = renderIndexHtml({
        title: '우리 아이 약속 수첩',
        manifestHref: '/manifest-parent.webmanifest',
        appleIconHref: '/icons/parent-180.png?v=26',
        appleAppTitle: '약속수첩',
        bootData: { mode: 'landing' },
      });
      return sendHtml(res, 200, html);
    }

    if (method === 'GET' && (pathname === '/parent' || pathname.startsWith('/parent/'))) {
      const html = renderIndexHtml({
        title: '우리 아이 약속 수첩 (부모)',
        manifestHref: '/manifest-parent.webmanifest',
        appleIconHref: '/icons/parent-180.png?v=26',
        appleAppTitle: '약속수첩(부모)',
        bootData: { mode: 'parent' },
      });
      return sendHtml(res, 200, html);
    }

    const childPageMatch = pathname.match(/^\/c\/([^/]+)\/?$/);
    if (method === 'GET' && childPageMatch) {
      const token = decodeURIComponent(childPageMatch[1]);
      const child = getChildByToken(token);
      if (!child) {
        const html = renderIndexHtml({
          title: '잘못된 링크',
          manifestHref: '/manifest-parent.webmanifest',
          appleIconHref: '/icons/child-180.png?v=26',
          appleAppTitle: '약속수첩',
          bootData: { mode: 'invalid_child' },
        });
        return sendHtml(res, 404, html);
      }

      const html = renderIndexHtml({
        title: `${child.name} 약속 수첩`,
        manifestHref: `/c/${child.access_token}/manifest.webmanifest`,
        appleIconHref: '/icons/child-180.png?v=26',
        appleAppTitle: `${child.name} 수첩`,
        bootData: { mode: 'child', childToken: child.access_token, childName: child.name },
      });
      return sendHtml(res, 200, html);
    }

    const tabletPageMatch = pathname.match(/^\/t\/([^/]+)\/?$/);
    if (method === 'GET' && tabletPageMatch) {
      const token = decodeURIComponent(tabletPageMatch[1]);
      const tablet = getTabletByToken(token);
      if (!tablet) {
        const html = renderIndexHtml({
          title: '잘못된 태블릿 링크',
          manifestHref: '/manifest-parent.webmanifest',
          appleIconHref: '/icons/child-180.png?v=26',
          appleAppTitle: '약속수첩',
          bootData: { mode: 'invalid_child' },
        });
        return sendHtml(res, 404, html);
      }

      const appleTitle = tablet.default_child_name ? `${tablet.default_child_name} 패드` : tablet.name;
      const html = renderIndexHtml({
        title: `${tablet.name} · 약속 수첩`,
        manifestHref: `/t/${tablet.access_token}/manifest.webmanifest`,
        appleIconHref: '/icons/child-180.png?v=26',
        appleAppTitle: appleTitle,
        bootData: {
          mode: 'tablet',
          tabletToken: tablet.access_token,
          tabletName: tablet.name,
          defaultChildId: tablet.default_child_id,
        },
      });
      return sendHtml(res, 200, html);
    }

    sendError(res, 404, 'Not found');
  } catch (err) {
    console.error('[HTTP Error]', err);
    if (!res.headersSent) {
      sendError(res, 500, err.message || '서버 내부 오류가 발생했습니다.');
    }
  }
});

if (process.env.NODE_ENV !== 'test') {
  startScheduler(broadcastUpdate);
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[Kids Time Manager] Listening on http://0.0.0.0:${PORT}`);
    console.log(`[Kids Time Manager] Data directory: ${path.resolve(process.env.DATA_DIR || './data')}`);
  });
}

export { server };
