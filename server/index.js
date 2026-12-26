import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { URL, fileURLToPath } from 'node:url';
import {
  db,
  initSchema,
  getSettings,
  hashPin,
  verifyPinHash,
  generateAccessToken,
  ensureWeekLedger,
  computeChildSnapshot,
  getPreviousWeekSummary,
  getChildByToken,
  getAllChildren,
  getNotificationsLog,
  getPushSubscriptions,
} from './db.js';
import {
  getKstParts,
  getWeekStart,
  formatMinutesKo,
  formatDurationKo,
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
} from './push.js';
import { startScheduler } from './scheduler.js';

initSchema();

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
    if (client.role === 'parent' || targetChildId === null || client.childId === targetChildId) {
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

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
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

function renderIndexHtml({ title, manifestHref, appleIconHref, appleAppTitle, bootData }) {
  const templatePath = path.join(PUBLIC_DIR, 'index.html');
  let html = fs.readFileSync(templatePath, 'utf8');
  html = html
    .replace('__PAGE_TITLE__', escapeHtml(title))
    .replace('__MANIFEST_HREF__', escapeHtml(manifestHref))
    .replace('__APPLE_ICON_HREF__', escapeHtml(appleIconHref))
    .replace('__APPLE_APP_TITLE__', escapeHtml(appleAppTitle))
    .replace('__BOOT_SCRIPT__', `<script>window.__APP_BOOT__ = ${JSON.stringify(bootData)};</script>`);
  return html;
}

function buildParentOverview(nowMs = Date.now()) {
  const settings = getSettings();
  const children = getAllChildren();
  const snapshots = children.map((c) => computeChildSnapshot(c.id, nowMs));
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
      `SELECT p.id, p.role, p.child_id, c.name AS child_name, p.actor_label, p.created_at, p.last_used_at
       FROM push_subscriptions p
       LEFT JOIN children c ON c.id = p.child_id
       ORDER BY p.role ASC, p.last_used_at DESC`
    )
    .all();
  const notifications = getNotificationsLog(40);

  return {
    server_now_ms: nowMs,
    settings: {
      pin_is_default: Boolean(settings.pin_is_default),
      overtime_interval_minutes: settings.overtime_interval_minutes,
      button_theme: settings.button_theme || 'cobalt',
      ha_webhook_url: settings.ha_webhook_url,
      ha_webhook_enabled: Boolean(settings.ha_webhook_enabled),
    },
    children: snapshots,
    previous_weeks: previousWeeks,
    passkeys,
    push_devices: pushDevices,
    notifications,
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

function savePushSubscription({ role, childId, actorLabel, subscription, userAgent }) {
  if (!subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
    throw new Error('올바르지 않은 푸시 구독 정보입니다.');
  }
  const now = Date.now();
  db.prepare(
    `INSERT INTO push_subscriptions (role, child_id, actor_label, endpoint, p256dh, auth, user_agent, created_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET
       role = excluded.role,
       child_id = excluded.child_id,
       actor_label = excluded.actor_label,
       p256dh = excluded.p256dh,
       auth = excluded.auth,
       user_agent = excluded.user_agent,
       last_used_at = excluded.last_used_at`
  ).run(
    role,
    childId ?? null,
    actorLabel || '',
    subscription.endpoint,
    subscription.keys.p256dh,
    subscription.keys.auth,
    userAgent || '',
    now,
    now
  );
  return db.prepare('SELECT id, role, child_id, actor_label FROM push_subscriptions WHERE endpoint = ?').get(subscription.endpoint);
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    const method = req.method || 'GET';

    // -------------------- Health & VAPID --------------------
    if (method === 'GET' && pathname === '/api/health') {
      const kst = getKstParts();
      return sendJson(res, 200, { ok: true, kst_date: kst.dateStr, kst_time: kst.hhmm });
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
          name: '주말 시간 관리 (부모)',
          short_name: '시간관리',
          description: '지우·준우 주말 미디어/게임 사용 시간 관리 대시보드',
          start_url: '/parent',
          scope: '/',
          display: 'standalone',
          orientation: 'portrait-primary',
          background_color: '#F6F5F1',
          theme_color: '#1E40AF',
          icons: [
            { src: '/icons/parent-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
            { src: '/icons/parent-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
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
          name: `${child.name} 시간표`,
          short_name: `${child.name}`,
          description: `${child.name}의 주말 미디어·게임 시간 타이머`,
          start_url: `/c/${child.access_token}`,
          scope: '/',
          display: 'standalone',
          orientation: 'portrait-primary',
          background_color: '#F6F5F1',
          theme_color: child.avatar_color || '#0D9488',
          icons: [
            { src: '/icons/child-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
            { src: '/icons/child-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
          ],
        },
        { 'Content-Type': 'application/manifest+json; charset=utf-8' }
      );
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

        if (!['media', 'game'].includes(category)) {
          return sendError(res, 400, '미디어 또는 게임 항목을 선택해 주세요.');
        }
        if (!Number.isInteger(plannedMinutes) || plannedMinutes < 1) {
          return sendError(res, 400, '예정 사용 시간은 1분 이상의 정수여야 합니다.');
        }
        if (!plannedDetail) {
          return sendError(res, 400, '자세한 사용 내용을 입력해 주세요.');
        }

        const now = Date.now();
        const snap = computeChildSnapshot(child.id, now);
        if (snap.active_session) {
          return sendError(res, 409, '이미 진행 중인 타이머가 있습니다.');
        }
        if (!snap.availability.can_start) {
          return sendError(res, 403, snap.availability.block_reason || '현재 사용할 수 없는 시간입니다.');
        }

        const maxAllowedMinutes = Math.max(1, Math.floor(snap.week.remaining_seconds / 60));
        if (snap.week.remaining_seconds <= 0) {
          return sendError(res, 403, '남은 사용 시간이 없습니다.');
        }
        if (plannedMinutes > maxAllowedMinutes) {
          return sendError(
            res,
            400,
            `현재 남은 시간(${formatMinutesKo(maxAllowedMinutes)}) 이하로만 입력할 수 있습니다.`
          );
        }

        const weekStart = getWeekStart(now);
        const plannedEndAt = now + plannedMinutes * 60_000;
        const warn10Init = plannedMinutes <= 10 ? 1 : 0;
        const warn5Init = plannedMinutes <= 5 ? 1 : 0;

        const info = db
          .prepare(
            `INSERT INTO sessions
             (child_id, week_start, category, planned_minutes, planned_detail, started_at, planned_end_at, status, notified_start, notified_warn_10, notified_warn_5)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'running', 1, ?, ?)`
          )
          .run(child.id, weekStart, category, plannedMinutes, plannedDetail, now, plannedEndAt, warn10Init, warn5Init);

        const catLabel = category === 'game' ? '게임' : '미디어';
        const endKst = getKstParts(plannedEndAt);

        await dispatchEventAlerts({
          childId: child.id,
          childName: child.name,
          childToken: child.access_token,
          eventType: 'session_started',
          title: `▶️ ${child.name} [${catLabel}] 사용 시작`,
          body: `예정 ${plannedMinutes}분 (종료 예정 ${endKst.hhmm}) · "${plannedDetail}"`,
          targetParents: true,
          targetChild: false,
          tag: `session-start-${info.lastInsertRowid}`,
          webhookPayload: {
            category,
            planned_minutes: plannedMinutes,
            planned_detail: plannedDetail,
            planned_end_time_kst: endKst.hhmm,
            weekly_remaining_minutes: snap.week.remaining_minutes_rounded,
          },
        });

        broadcastUpdate(child.id);
        return sendJson(res, 201, { ok: true, state: computeChildSnapshot(child.id, Date.now()) });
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

        if (!['media', 'game'].includes(finalCategory)) {
          return sendError(res, 400, '항목(미디어/게임)을 선택해 주세요.');
        }
        if (!finalDetail) {
          return sendError(res, 400, '자세한 내용을 입력해 주세요.');
        }

        const now = Date.now();
        const durationSeconds = Math.max(1, Math.floor((now - session.started_at) / 1000));
        const overtimeSeconds = Math.max(0, durationSeconds - session.planned_minutes * 60);

        db.prepare(
          `UPDATE sessions
           SET final_category = ?, final_detail = ?, ended_at = ?, duration_seconds = ?, status = 'completed', ended_by = 'child'
           WHERE id = ?`
        ).run(finalCategory, finalDetail, now, durationSeconds, session.id);

        const updatedSnap = computeChildSnapshot(child.id, now);
        const catLabel = finalCategory === 'game' ? '게임' : '미디어';
        const overPart = overtimeSeconds > 0 ? ` · ⚠️ 초과 ${formatDurationKo(overtimeSeconds)}` : '';

        await dispatchEventAlerts({
          childId: child.id,
          childName: child.name,
          childToken: child.access_token,
          eventType: 'session_ended',
          title: `⏹️ ${child.name} [${catLabel}] 사용 종료`,
          body: `${formatDurationKo(durationSeconds)} 사용${overPart} · "${finalDetail}" (남은 시간 ${formatDurationKo(updatedSnap.week.remaining_seconds)})`,
          targetParents: true,
          targetChild: false,
          tag: `session-end-${session.id}`,
          webhookPayload: {
            category: finalCategory,
            detail: finalDetail,
            planned_minutes: session.planned_minutes,
            duration_seconds: durationSeconds,
            overtime_seconds: overtimeSeconds,
            weekly_remaining_seconds: updatedSnap.week.remaining_seconds,
          },
        });

        broadcastUpdate(child.id);
        return sendJson(res, 200, { ok: true, state: updatedSnap });
      }

      if (method === 'POST' && subPath === '/push/subscribe') {
        const body = await readJsonBody(req);
        const saved = savePushSubscription({
          role: 'child',
          childId: child.id,
          actorLabel: `${child.name} 기기`,
          subscription: body.subscription,
          userAgent: req.headers['user-agent'] || '',
        });
        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, device: saved });
      }

      if (method === 'POST' && subPath === '/push/test') {
        const subs = getPushSubscriptions('child', child.id);
        if (subs.length === 0) {
          return sendError(res, 400, '먼저 이 기기에서 알림 허용을 켜주세요.');
        }
        const results = await Promise.all(
          subs.map((sub) =>
            sendWebPush(sub, {
              title: `🔔 ${child.name} 테스트 알림`,
              body: '시간 경고 알림이 정상적으로 연결되었습니다!',
              tag: `test-child-${child.id}`,
              url: `/c/${child.access_token}`,
              icon: '/icons/child-192.png',
              badge: '/icons/child-192.png',
            })
          )
        );
        return sendJson(res, 200, { ok: true, results });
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
      const body = await readJsonBody(req);
      const pin = String(body.pin || '').trim();
      const actor = body.actor_name === '엄마' ? '엄마' : '아빠';
      const settings = getSettings();

      if (!verifyPinHash(pin, settings.parent_pin_hash)) {
        return sendError(res, 401, 'PIN 번호가 올바르지 않습니다.');
      }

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
        const manualAdj = adjustments
          .filter((a) => a.kind === 'manual')
          .reduce((sum, a) => sum + a.delta_minutes, 0);
        const usedSeconds = sessions
          .filter((s) => s.status !== 'running')
          .reduce((sum, s) => sum + s.duration_seconds, 0);
        const totalAllowedMinutes = ledger.base_minutes + ledger.carryover_minutes + holidayBonus + manualAdj;
        return sendJson(res, 200, {
          exists: true,
          week_start: weekStart,
          ledger,
          total_allowed_minutes: totalAllowedMinutes,
          holiday_bonus_minutes: holidayBonus,
          manual_adjustment_minutes: manualAdj,
          used_seconds: usedSeconds,
          remaining_seconds: totalAllowedMinutes * 60 - usedSeconds,
          holidays,
          adjustments,
          sessions,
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
        const applyCurrentWeek = body.apply_to_current_week !== false;

        if (!name) return sendError(res, 400, '자녀 이름을 입력해 주세요.');
        if (!Number.isInteger(defaultMinutes) || defaultMinutes < 0 || defaultMinutes > 3000) {
          return sendError(res, 400, '기본 주말 시간은 0~3000분 사이의 정수여야 합니다.');
        }

        const now = Date.now();
        db.prepare('UPDATE children SET name = ?, default_weekly_minutes = ?, weekday_allowed = ? WHERE id = ?').run(
          name,
          defaultMinutes,
          weekdayAllowed,
          childId
        );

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
            targetChild: true,
            tag: `base-update-${childId}`,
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
            targetChild: true,
            tag: `weekday-override-${childId}`,
          });
        }

        broadcastUpdate(childId);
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

        db.prepare(
          `UPDATE sessions
           SET final_category = ?, final_detail = ?, ended_at = ?, duration_seconds = ?, status = 'force_ended', ended_by = ?
           WHERE id = ?`
        ).run(finalCategory, finalDetail, now, durationSeconds, session.actor, s.id);

        const updatedSnap = computeChildSnapshot(s.child_id, now);
        await dispatchEventAlerts({
          childId: s.child_id,
          childName: child.name,
          childToken: child.access_token,
          eventType: 'session_force_ended',
          title: `🛑 ${child.name} 사용 원격 종료 (${session.actor})`,
          body: `${formatDurationKo(durationSeconds)} 사용 처리됨 · 남은 시간 ${formatDurationKo(updatedSnap.week.remaining_seconds)}`,
          targetParents: true,
          targetChild: true,
          tag: `session-end-${s.id}`,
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
        if (!Number.isInteger(bonusMinutes) || bonusMinutes < 1 || bonusMinutes > 1440) {
          return sendError(res, 400, '추가 시간은 1분 이상 1440분 이하로 입력해 주세요.');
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
            title: `🎉 ${child.name} 공휴일 추가 +${bonusMinutes}분 (${session.actor})`,
            body: `${holidayDate} ${title} · 사용 가능 시간이 ${formatMinutesKo(bonusMinutes)} 늘었어요!`,
            targetParents: true,
            targetChild: true,
            tag: `holiday-${cid}-${holidayDate}`,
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
          targetChild: true,
          tag: `adj-${childId}-${now}`,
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
        if (!validThemes.includes(buttonTheme)) {
          return sendError(res, 400, '유효하지 않은 버튼 색상 테마입니다.');
        }

        const haUrl =
          body.ha_webhook_url != null ? String(body.ha_webhook_url).trim() : currentSettings.ha_webhook_url;
        const haEnabled =
          body.ha_webhook_enabled != null
            ? body.ha_webhook_enabled
              ? 1
              : 0
            : currentSettings.ha_webhook_enabled;

        if (haEnabled && haUrl && !/^https?:\/\//i.test(haUrl)) {
          return sendError(res, 400, 'Home Assistant Webhook URL은 http:// 또는 https:// 로 시작해야 합니다.');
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
               button_theme = ?, ha_webhook_url = ?, ha_webhook_enabled = ?, updated_at = ?
           WHERE id = 1`
        ).run(newPinHash, pinIsDefault, interval, buttonTheme, haUrl, haEnabled, Date.now());

        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      if (method === 'POST' && pathname === '/api/parent/settings/test-webhook') {
        const body = await readJsonBody(req);
        const savedSettings = getSettings();
        const testUrl = String(body.ha_webhook_url || savedSettings?.ha_webhook_url || '').trim();
        if (!/^https?:\/\//i.test(testUrl)) {
          return sendError(res, 400, '먼저 설정 · 연동 탭에서 Home Assistant Webhook URL을 입력·저장해 주세요.');
        }

        const target = ['all', 'parent', 'child'].includes(body.target) ? body.target : 'all';
        const requestedChildId = body.child_id != null ? Number(body.child_id) : null;
        const targetChild =
          target === 'child' && Number.isInteger(requestedChildId)
            ? db.prepare('SELECT id, name FROM children WHERE id = ?').get(requestedChildId)
            : null;
        if (target === 'child' && !targetChild) {
          return sendError(res, 400, '테스트할 자녀 기기를 찾을 수 없습니다.');
        }

        const title =
          target === 'parent'
            ? '🔔 [소리 테스트] 부모 기기'
            : target === 'child'
              ? `🔔 [소리 테스트] ${targetChild.name}`
              : '🔔 [소리 테스트] 주말 시간 관리 전체 기기';
        const message =
          target === 'parent'
            ? `${session.actor}님이 부모 앱에서 보낸 부모 기기 소리 테스트입니다.`
            : target === 'child'
              ? `${targetChild.name} 기기 소리 테스트입니다.`
              : '주말 시간 관리 앱에서 보낸 전체 기기 소리 테스트입니다.';

        try {
          const r = await fetch(testUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              event: 'test_webhook',
              target,
              child_id: targetChild ? targetChild.id : null,
              child_name: targetChild ? targetChild.name : '',
              actor: session.actor,
              title,
              message,
              timestamp: new Date().toISOString(),
            }),
            signal: AbortSignal.timeout(5000),
          });
          return sendJson(res, 200, { ok: r.ok, status: r.status, target, child_name: targetChild?.name || '' });
        } catch (err) {
          return sendError(res, 502, `Webhook 호출 실패: ${err.message}`);
        }
      }

      // Parent Push Subscriptions
      if (method === 'POST' && pathname === '/api/parent/push/subscribe') {
        const body = await readJsonBody(req);
        const label = String(body.actor_label || `${session.actor} 기기`).trim();
        const saved = savePushSubscription({
          role: 'parent',
          childId: null,
          actorLabel: label,
          subscription: body.subscription,
          userAgent: req.headers['user-agent'] || '',
        });
        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, device: saved });
      }

      const delPushMatch = pathname.match(/^\/api\/parent\/push\/(\d+)$/);
      if (method === 'DELETE' && delPushMatch) {
        const id = Number(delPushMatch[1]);
        db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(id);
        broadcastUpdate(null);
        return sendJson(res, 200, { ok: true, overview: buildParentOverview(Date.now()) });
      }

      if (method === 'POST' && pathname === '/api/parent/push/test') {
        const subs = getPushSubscriptions('parent');
        if (subs.length === 0) {
          return sendError(res, 400, '등록된 부모 알림 기기가 없습니다. 먼저 알림 허용을 켜주세요.');
        }
        const results = await Promise.all(
          subs.map((sub) =>
            sendWebPush(sub, {
              title: '🔔 부모 앱 테스트 알림',
              body: `${session.actor}가 보낸 테스트 알림입니다. 모든 부모 기기에 정상 도착했습니다!`,
              tag: 'test-parent',
              url: '/parent',
              icon: '/icons/parent-192.png',
              badge: '/icons/parent-192.png',
              timestamp: Date.now(),
            })
          )
        );
        return sendJson(res, 200, { ok: true, count: subs.length, results });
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
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    // -------------------- HTML SPA Routes --------------------
    if (method === 'GET' && pathname === '/') {
      const html = renderIndexHtml({
        title: '주말 시간 관리',
        manifestHref: '/manifest-parent.webmanifest',
        appleIconHref: '/icons/parent-180.png',
        appleAppTitle: '시간관리',
        bootData: { mode: 'landing' },
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    if (method === 'GET' && (pathname === '/parent' || pathname.startsWith('/parent/'))) {
      const html = renderIndexHtml({
        title: '주말 시간 관리 (부모)',
        manifestHref: '/manifest-parent.webmanifest',
        appleIconHref: '/icons/parent-180.png',
        appleAppTitle: '시간관리(부모)',
        bootData: { mode: 'parent' },
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    const childPageMatch = pathname.match(/^\/c\/([^/]+)\/?$/);
    if (method === 'GET' && childPageMatch) {
      const token = decodeURIComponent(childPageMatch[1]);
      const child = getChildByToken(token);
      if (!child) {
        const html = renderIndexHtml({
          title: '잘못된 링크',
          manifestHref: '/manifest-parent.webmanifest',
          appleIconHref: '/icons/child-180.png',
          appleAppTitle: '시간관리',
          bootData: { mode: 'invalid_child' },
        });
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(html);
      }

      const html = renderIndexHtml({
        title: `${child.name} 시간표`,
        manifestHref: `/c/${child.access_token}/manifest.webmanifest`,
        appleIconHref: '/icons/child-180.png',
        appleAppTitle: `${child.name} 시간`,
        bootData: { mode: 'child', childToken: child.access_token, childName: child.name },
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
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
