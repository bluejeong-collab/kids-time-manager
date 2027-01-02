import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ktm-test-'));
process.env.DATA_DIR = tmpDir;
process.env.NODE_ENV = 'test';
process.env.DEFAULT_PARENT_PIN = '1234';
// 기존 회귀 테스트는 날짜를 고정해 평일 잠금을 검증하므로 법정 공휴일 자동 인식은 기본 OFF (전용 테스트에서만 ON)
process.env.KTM_AUTO_PUBLIC_HOLIDAYS = '0';

// Dynamic imports so DATA_DIR and NODE_ENV apply before module initialization
const timeMod = await import('../server/time.js');
const dbMod = await import('../server/db.js');
const authMod = await import('../server/auth.js');
const pushMod = await import('../server/push.js');
const schedMod = await import('../server/scheduler.js');
const { server } = await import('../server/index.js');

let baseUrl = '';

before(async () => {
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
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
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, json };
}

function encodeCborSimple(val) {
  if (typeof val === 'number' && Number.isInteger(val)) {
    if (val >= 0) {
      if (val <= 23) return Buffer.from([val]);
      if (val <= 0xff) return Buffer.from([24, val]);
      const b = Buffer.alloc(3);
      b[0] = 25;
      b.writeUInt16BE(val, 1);
      return b;
    }
    const n = -1 - val;
    if (n <= 23) return Buffer.from([0x20 | n]);
    if (n <= 0xff) return Buffer.from([0x20 | 24, n]);
    throw new Error('Unsupported negative int');
  }
  if (Buffer.isBuffer(val)) {
    const len = val.length;
    let hdr;
    if (len <= 23) hdr = Buffer.from([0x40 | len]);
    else if (len <= 0xff) hdr = Buffer.from([0x40 | 24, len]);
    else {
      hdr = Buffer.alloc(3);
      hdr[0] = 0x40 | 25;
      hdr.writeUInt16BE(len, 1);
    }
    return Buffer.concat([hdr, val]);
  }
  if (typeof val === 'string') {
    const buf = Buffer.from(val, 'utf8');
    const len = buf.length;
    const hdr = len <= 23 ? Buffer.from([0x60 | len]) : Buffer.from([0x60 | 24, len]);
    return Buffer.concat([hdr, buf]);
  }
  if (val instanceof Map) {
    const entries = [...val.entries()];
    const chunks = [Buffer.from([0xa0 | entries.length])];
    for (const [k, v] of entries) {
      chunks.push(encodeCborSimple(k), encodeCborSimple(v));
    }
    return Buffer.concat(chunks);
  }
  throw new Error('Unsupported CBOR test type');
}

describe('KST time calculations & availability', () => {
  test('week boundaries Mon 00:00 KST – Sun 23:59 KST', () => {
    const mon0000 = Date.parse('2026-12-21T00:00:00+09:00');
    const prevSun2359 = Date.parse('2026-12-20T23:59:59+09:00');
    const sun1959 = Date.parse('2026-12-27T19:59:59+09:00');
    const sun2000 = Date.parse('2026-12-27T20:00:00+09:00');

    assert.equal(timeMod.getWeekStart(mon0000), '2026-12-21');
    assert.equal(timeMod.getWeekStart(prevSun2359), '2026-12-14');
    assert.equal(timeMod.getNextWeekStart('2026-12-14'), '2026-12-21');
    assert.equal(timeMod.getPrevWeekStart('2026-12-21'), '2026-12-14');
    assert.equal(timeMod.getWeekEndDateStr('2026-12-21'), '2026-12-27');

    assert.equal(timeMod.isWeekendKst(Date.parse('2026-12-25T15:00:00+09:00')), false); // Fri
    assert.equal(timeMod.isWeekendKst(Date.parse('2026-12-26T00:01:00+09:00')), true); // Sat
    assert.equal(timeMod.isWeekendKst(Date.parse('2026-12-27T23:50:00+09:00')), true); // Sun

    assert.equal(timeMod.isSundayAfter20Kst(sun1959), false);
    assert.equal(timeMod.isSundayAfter20Kst(sun2000), true);
  });

  test('initial seeded children & weekday vs weekend/holiday availability', () => {
    const children = dbMod.getAllChildren();
    assert.equal(children.length, 2);
    assert.equal(children[0].name, '정지우');
    assert.equal(children[0].default_weekly_minutes, 240);
    assert.equal(children[1].name, '정준우');
    assert.equal(children[1].default_weekly_minutes, 240);

    const friNoon = Date.parse('2026-12-25T12:00:00+09:00');
    const satNoon = Date.parse('2026-12-26T12:00:00+09:00');

    const snapFriLocked = dbMod.computeChildSnapshot(children[0].id, friNoon);
    assert.equal(snapFriLocked.availability.can_start, false);
    assert.equal(snapFriLocked.week.total_allowed_minutes, 240);

    const snapSatOpen = dbMod.computeChildSnapshot(children[0].id, satNoon);
    assert.equal(snapSatOpen.availability.can_start, true);
    assert.equal(snapSatOpen.availability.is_weekend, true);
  });
});

describe('RFC 8291 Web Push encryption & VAPID ES256 signing', () => {
  test('round-trip decrypts aes128gcm payload & verifies VAPID JWT', async () => {
    const uaEcdh = crypto.createECDH('prime256v1');
    uaEcdh.generateKeys();
    const uaPublic = uaEcdh.getPublicKey();
    const authSecret = crypto.randomBytes(16);

    const payload = {
      title: '🔔 [10분 전] 정지우',
      body: '미디어 예정 시간 종료 10분 전입니다.',
      tag: 'test-tag',
    };

    const packet = pushMod.encryptWebPushPayload(
      uaPublic.toString('base64url'),
      authSecret.toString('base64url'),
      payload
    );

    // Parse RFC 8291 / RFC 8188 aes128gcm header
    const salt = packet.subarray(0, 16);
    const rs = packet.readUInt32BE(16);
    const idLen = packet[20];
    assert.equal(rs, 4096);
    assert.equal(idLen, 65);
    const asPublic = packet.subarray(21, 21 + idLen);
    const ciphertextWithTag = packet.subarray(21 + idLen);
    const ciphertext = ciphertextWithTag.subarray(0, ciphertextWithTag.length - 16);
    const authTag = ciphertextWithTag.subarray(ciphertextWithTag.length - 16);

    const sharedSecret = uaEcdh.computeSecret(asPublic);
    const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
    const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32));
    const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
    const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

    const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
    decipher.setAuthTag(authTag);
    const paddedPlain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    assert.equal(paddedPlain[paddedPlain.length - 1], 0x02);
    const decoded = JSON.parse(paddedPlain.subarray(0, paddedPlain.length - 1).toString('utf8'));
    assert.deepEqual(decoded, payload);

    // Verify VAPID JWT using uncompressed P-256 public key
    const jwt = pushMod.createVapidJwt('https://web.push.apple.com/Qtest-endpoint');
    const [h, p, s] = jwt.split('.');
    const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    assert.equal(header.alg, 'ES256');
    assert.equal(claims.aud, 'https://web.push.apple.com');

    const vapidPubBuf = Buffer.from(pushMod.getVapidPublicKey(), 'base64url');
    const pubKeyObj = crypto.createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: vapidPubBuf.subarray(1, 33).toString('base64url'),
        y: vapidPubBuf.subarray(33, 65).toString('base64url'),
      },
      format: 'jwk',
    });
    const verified = crypto.verify(
      'sha256',
      Buffer.from(`${h}.${p}`, 'utf8'),
      { key: pubKeyObj, dsaEncoding: 'ieee-p1363' },
      Buffer.from(s, 'base64url')
    );
    assert.equal(verified, true);
  });

  test('sendWebPush dispatches encrypted push & prunes 410 subscriptions, HA webhook delivers JSON', async () => {
    const receivedPush = [];
    const receivedHa = [];
    let pushResponseStatus = 201;

    const mockServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        if (req.url === '/push-sub') {
          receivedPush.push({ headers: req.headers, bodyLen: raw.length });
          res.writeHead(pushResponseStatus);
          res.end();
        } else if (req.url === '/ha-webhook') {
          receivedHa.push(JSON.parse(raw.toString('utf8')));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        }
      });
    });

    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const mockPort = mockServer.address().port;
    try {
      const ua = crypto.createECDH('prime256v1');
      ua.generateKeys();
      const authSec = crypto.randomBytes(16);

      dbMod.db.prepare(
        `INSERT INTO push_subscriptions (role, child_id, actor_label, endpoint, p256dh, auth, user_agent, created_at, last_used_at)
         VALUES ('parent', NULL, '아빠', ?, ?, ?, 'test', ?, ?)`
      ).run(
        `http://127.0.0.1:${mockPort}/push-sub`,
        ua.getPublicKey().toString('base64url'),
        authSec.toString('base64url'),
        Date.now(),
        Date.now()
      );

      dbMod.db.prepare('UPDATE settings SET ha_webhook_url = ?, ha_webhook_enabled = 1 WHERE id = 1').run(
        `http://127.0.0.1:${mockPort}/ha-webhook`
      );

      const sub = dbMod.db.prepare('SELECT * FROM push_subscriptions LIMIT 1').get();
      const pushRes1 = await pushMod.sendWebPush(sub, { title: '알림', body: '테스트' });
      assert.equal(pushRes1.ok, true);
      assert.equal(receivedPush.length, 1);
      assert.ok(receivedPush[0].headers.authorization.startsWith('vapid t='));
      assert.equal(receivedPush[0].headers['content-encoding'], 'aes128gcm');

      const haRes = await pushMod.triggerHomeAssistantWebhook({ event: 'test', title: 'HA 테스트', body: '본문' });
      assert.equal(haRes.ok, true);
      assert.equal(receivedHa.length, 1);
      assert.equal(receivedHa[0].event, 'test');

      // Now test 410 pruning
      pushResponseStatus = 410;
      const pushRes2 = await pushMod.sendWebPush(sub, { title: '만료', body: '정리' });
      assert.equal(pushRes2.pruned, true);
      assert.equal(dbMod.db.prepare('SELECT COUNT(*) AS cnt FROM push_subscriptions').get().cnt, 0);
    } finally {
      dbMod.db.prepare("UPDATE settings SET ha_webhook_url = '', ha_webhook_enabled = 0 WHERE id = 1").run();
      mockServer.closeAllConnections?.();
      await new Promise((resolve) => mockServer.close(resolve));
    }
  });
});

describe('WebAuthn CBOR Passkey registration & assertion flow', () => {
  test('registers P-256 authenticator and logs in via biometric assertion', async () => {
    // Login via PIN first to obtain cookie for WebAuthn registration
    const loginRes = await api('/api/parent/auth/login-pin', {
      method: 'POST',
      body: { pin: '1234', actor_name: '아빠' },
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie');
    const dadCookie = setCookie.split(';')[0];

    const regOptRes = await api('/api/parent/webauthn/register/options', {
      method: 'POST',
      cookie: dadCookie,
      body: { device_label: 'Galaxy Fold 8' },
    });
    assert.equal(regOptRes.status, 200);
    const options = regOptRes.json;
    const hostOrigin = baseUrl;

    // Generate P-256 device keypair
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const coseMap = new Map([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x, 'base64url')],
      [-3, Buffer.from(jwk.y, 'base64url')],
    ]);
    const coseBytes = encodeCborSimple(coseMap);

    const credId = crypto.randomBytes(16);
    const rpIdHash = crypto.createHash('sha256').update(options.rp.id).digest();
    const flags = Buffer.from([0x45]); // UP + UV + AT
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(1, 0);
    const aaguid = Buffer.alloc(16, 0);
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(credId.length, 0);
    const authData = Buffer.concat([rpIdHash, flags, counter, aaguid, credIdLen, credId, coseBytes]);

    const attObj = encodeCborSimple(new Map([['fmt', 'none'], ['authData', authData]]));
    const clientDataReg = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: options.challenge,
        origin: hostOrigin,
      }),
      'utf8'
    );

    const regVerifyRes = await api('/api/parent/webauthn/register/verify', {
      method: 'POST',
      cookie: dadCookie,
      body: {
        id: credId.toString('base64url'),
        device_label: 'Galaxy Fold 8',
        response: {
          clientDataJSON: clientDataReg.toString('base64url'),
          attestationObject: attObj.toString('base64url'),
          transports: ['internal'],
        },
      },
    });
    assert.equal(regVerifyRes.status, 200);
    assert.equal(regVerifyRes.json.credential.actor_name, '아빠');

    // Now test Passkey login without cookie!
    const authOptRes = await api('/api/parent/webauthn/login/options', { method: 'POST', body: {} });
    assert.equal(authOptRes.status, 200);
    assert.equal(authOptRes.json.allowCredentials.length, 1);

    const authClientData = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: authOptRes.json.challenge,
        origin: hostOrigin,
      }),
      'utf8'
    );
    const authCounter = Buffer.alloc(4);
    authCounter.writeUInt32BE(2, 0);
    const loginAuthData = Buffer.concat([rpIdHash, Buffer.from([0x05]), authCounter]);
    const clientDataHash = crypto.createHash('sha256').update(authClientData).digest();
    const sig = crypto.sign('sha256', Buffer.concat([loginAuthData, clientDataHash]), privateKey);

    const authVerifyRes = await api('/api/parent/webauthn/login/verify', {
      method: 'POST',
      body: {
        id: credId.toString('base64url'),
        response: {
          clientDataJSON: authClientData.toString('base64url'),
          authenticatorData: loginAuthData.toString('base64url'),
          signature: sig.toString('base64url'),
        },
      },
    });
    assert.equal(authVerifyRes.status, 200);
    assert.equal(authVerifyRes.json.actor, '아빠');
    assert.ok(authVerifyRes.headers.get('set-cookie').includes('ktm_parent_session='));
  });
});

describe('HTTP Authorization, Session Lifecycle, Pre-warnings, Overtime, & Carryover', () => {
  let parentCookie = '';
  let child1 = null;
  let child2 = null;

  test('parent routes enforce auth & login works', async () => {
    const unauth = await api('/api/parent/overview');
    assert.equal(unauth.status, 401);

    const wrongPin = await api('/api/parent/auth/login-pin', {
      method: 'POST',
      body: { pin: '9999', actor_name: '엄마' },
    });
    assert.equal(wrongPin.status, 401);

    const login = await api('/api/parent/auth/login-pin', {
      method: 'POST',
      body: { pin: '1234', actor_name: '엄마' },
    });
    assert.equal(login.status, 200);
    parentCookie = login.headers.get('set-cookie').split(';')[0];

    const overview = await api('/api/parent/overview', { cookie: parentCookie });
    assert.equal(overview.status, 200);
    assert.equal(overview.json.children.length, 2);
    child1 = overview.json.children[0].child;
    child2 = overview.json.children[1].child;
  });

  test('holiday addition & manual adjustment update weekly ledger & allow today usage', async () => {
    const todayKst = timeMod.getKstParts().dateStr;

    // On a weekday (like 2026-12-25 Fri), starting before holiday should be 403
    if (!timeMod.isWeekendKst()) {
      const blocked = await api(`/api/child/${child1.access_token}/sessions/start`, {
        method: 'POST',
        body: { category: 'game', planned_minutes: 30, planned_detail: '마인크래프트' },
      });
      assert.equal(blocked.status, 403);
    }

    // Parent adds holiday for both children (+60 min)
    const hol = await api('/api/parent/holidays', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        child_ids: [child1.id, child2.id],
        holiday_date: todayKst,
        title: '성탄절 특별 휴일',
        bonus_minutes: 60,
      },
    });
    assert.equal(hol.status, 201);

    // Parent adds adjustment with mandatory reason (+20 min for child1)
    const badAdj = await api('/api/parent/adjustments', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: child1.id, delta_minutes: 20, reason: '   ' },
    });
    assert.equal(badAdj.status, 400);

    const adj = await api('/api/parent/adjustments', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: child1.id, delta_minutes: 20, reason: '방 청소 칭찬' },
    });
    assert.equal(adj.status, 201);

    const c1State = await api(`/api/child/${child1.access_token}/state`);
    assert.equal(c1State.status, 200);
    assert.equal(c1State.json.availability.can_start, true);
    assert.equal(c1State.json.week.total_allowed_minutes, 320); // 240 + 60 + 20
  });

  test('child pre-start validation, pre-fill end editing, & overtime scheduler alerts', async () => {
    // Reject missing detail & excess planned_minutes
    const badDetail = await api(`/api/child/${child1.access_token}/sessions/start`, {
      method: 'POST',
      body: { category: 'media', planned_minutes: 30, planned_detail: '' },
    });
    assert.equal(badDetail.status, 400);

    const overMax = await api(`/api/child/${child1.access_token}/sessions/start`, {
      method: 'POST',
      body: { category: 'media', planned_minutes: 999, planned_detail: '유튜브' },
    });
    assert.equal(overMax.status, 400);

    // Start valid 30m session
    const started = await api(`/api/child/${child1.access_token}/sessions/start`, {
      method: 'POST',
      body: { category: 'media', planned_minutes: 30, planned_detail: '과학 유튜브' },
    });
    assert.equal(started.status, 201);
    const session = started.json.state.active_session;
    assert.equal(session.planned_minutes, 30);
    assert.equal(session.planned_detail, '과학 유튜브');

    // Simulate scheduler at T+20m (10m before end), T+25m (5m before end), T+30m (due), T+35m (overtime 5m)
    const tStart = session.started_at;
    await schedMod.checkRunningSessions(tStart + 20 * 60_000, null);
    let logs = dbMod.getNotificationsLog(20).map((n) => n.event_type);
    assert.ok(logs.includes('warning_10m'));

    await schedMod.checkRunningSessions(tStart + 25 * 60_000, null);
    logs = dbMod.getNotificationsLog(20).map((n) => n.event_type);
    assert.ok(logs.includes('warning_5m'));

    await schedMod.checkRunningSessions(tStart + 30 * 60_000, null);
    logs = dbMod.getNotificationsLog(20).map((n) => n.event_type);
    assert.ok(logs.includes('overtime_reached'));

    await schedMod.checkRunningSessions(tStart + 35 * 60_000, null);
    logs = dbMod.getNotificationsLog(20).map((n) => n.event_type);
    assert.ok(logs.includes('overtime_repeat'));

    // Test custom overtime repeat interval (2 minutes)
    const updSet = await api('/api/parent/settings', {
      method: 'PUT',
      cookie: parentCookie,
      body: { overtime_interval_minutes: 2 },
    });
    assert.equal(updSet.status, 200);
    // At T+34m with 2m interval, bucket = 4/2 = 2 > previous bucket 1 -> triggers another repeat
    await schedMod.checkRunningSessions(tStart + 34 * 60_000, null);
    const repeats = dbMod.db
      .prepare("SELECT COUNT(*) AS cnt FROM notifications_log WHERE event_type = 'overtime_repeat' AND child_id = ?")
      .get(child1.id).cnt;
    assert.equal(repeats, 2);

    // End session with edited category & detail (child edits planned -> actual)
    const ended = await api(`/api/child/${child1.access_token}/sessions/${session.id}/end`, {
      method: 'POST',
      body: { category: 'game', detail: '마인크래프트 (과학 영상 대신 게임함)' },
    });
    assert.equal(ended.status, 200);
    const endedRow = ended.json.state.sessions.find((r) => r.id === session.id);
    assert.equal(endedRow.final_category, 'game');
    assert.equal(endedRow.final_detail, '마인크래프트 (과학 영상 대신 게임함)');

    // Test short <= 5m session skips 10m & 5m pre-warnings
    const shortStart = await api(`/api/child/${child1.access_token}/sessions/start`, {
      method: 'POST',
      body: { category: 'game', planned_minutes: 5, planned_detail: '짧은 판' },
    });
    assert.equal(shortStart.status, 201);
    const shortId = shortStart.json.state.active_session.id;
    const shortDbRow = dbMod.db.prepare('SELECT * FROM sessions WHERE id = ?').get(shortId);
    assert.equal(shortDbRow.notified_warn_10, 1);
    assert.equal(shortDbRow.notified_warn_5, 1);

    // Parent force-end works
    const forced = await api(`/api/parent/sessions/${shortId}/force-end`, {
      method: 'POST',
      cookie: parentCookie,
      body: {},
    });
    assert.equal(forced.status, 200);
    assert.equal(forced.json.overview.children[0].active_session, null);

    // Parent weekday_allowed toggle works
    const weekdayOn = await api(`/api/parent/children/${child2.id}/settings`, {
      method: 'PUT',
      cookie: parentCookie,
      body: { weekday_allowed: true },
    });
    assert.equal(weekdayOn.status, 200);
    assert.equal(weekdayOn.json.overview.children[1].child.weekday_allowed, true);

    // Button theme setting persists across parent & child APIs and validates allowed presets
    const badTheme = await api('/api/parent/settings', {
      method: 'PUT',
      cookie: parentCookie,
      body: { button_theme: 'neon_invalid' },
    });
    assert.equal(badTheme.status, 400);

    const setCoral = await api('/api/parent/settings', {
      method: 'PUT',
      cookie: parentCookie,
      body: { button_theme: 'coral' },
    });
    assert.equal(setCoral.status, 200);
    assert.equal(setCoral.json.overview.settings.button_theme, 'coral');

    const setHex = await api('/api/parent/settings', {
      method: 'PUT',
      cookie: parentCookie,
      body: { button_theme: '#9333ea' },
    });
    assert.equal(setHex.status, 200);
    assert.equal(setHex.json.overview.settings.button_theme, '#9333ea');

    const childSnapTheme = await api(`/api/child/${child1.access_token}/state`);
    assert.equal(childSnapTheme.json.settings.button_theme, '#9333ea');
  });

  test('Sunday 20:00 carryover decision -> post-20:00 usage adjustment -> Monday 00:00 rollover & new week log', async () => {
    const currentWeek = timeMod.getWeekStart();
    const { endMs: currentWeekEndMs } = timeMod.getWeekUtcRange(currentWeek);
    // Pick Sunday 20:10 KST of the current week
    const sun2010Ms = currentWeekEndMs - (3 * 60 + 50) * 60_000;
    const nextMon0005Ms = currentWeekEndMs + 5 * 60_000;
    const nextWeekStart = timeMod.getNextWeekStart(currentWeek);

    // Trigger Sunday 20:00 notice
    await schedMod.checkSunday20CarryoverNotice(sun2010Ms, null);
    const sunNotice = dbMod.db
      .prepare("SELECT * FROM notifications_log WHERE event_type = 'sunday_carryover_prompt'")
      .get();
    assert.ok(sunNotice, 'Sunday 20:00 carryover prompt notification should be created');

    // Parent selects APPLY carryover for child1, SKIP for child2
    const c1Apply = await api('/api/parent/carryover', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: child1.id, choice: 'apply' },
    });
    assert.equal(c1Apply.status, 200);

    const c2Skip = await api('/api/parent/carryover', {
      method: 'POST',
      cookie: parentCookie,
      body: { child_id: child2.id, choice: 'skip' },
    });
    assert.equal(c2Skip.status, 200);

    // Simulate child1 leaving a session running across Sunday midnight (started Sun 23:40 -> auto-closed at Mon 00:00 = 20m used)
    // Plus child1 already had some duration? Wait: reset any prior session durations cleanly or compute delta dynamically!
    const preBalance = dbMod.computeWeekBalance(child1.id, currentWeek, sun2010Ms);
    const strayStartMs = currentWeekEndMs - 20 * 60_000;
    dbMod.db.prepare(
      `INSERT INTO sessions (child_id, week_start, category, planned_minutes, planned_detail, started_at, planned_end_at, status)
       VALUES (?, ?, 'media', 30, '일요일 밤 유튜브', ?, ?, 'running')`
    ).run(child1.id, currentWeek, strayStartMs, strayStartMs + 30 * 60_000);

    const expectedCarriedMinutes = Math.round((preBalance.remainingSeconds - 20 * 60) / 60);

    // Trigger Monday 00:05 KST rollover
    await schedMod.runWeeklyRolloverIfNeeded(nextMon0005Ms, null);

    // Verify stray session was force-ended cleanly at midnight
    const closedStray = dbMod.db
      .prepare("SELECT * FROM sessions WHERE child_id = ? AND planned_detail = '일요일 밤 유튜브'")
      .get(child1.id);
    assert.equal(closedStray.status, 'force_ended');
    assert.equal(closedStray.ended_by, 'system_week_reset');
    assert.equal(closedStray.duration_seconds, 1200);

    // Verify child1 new week ledger has carryover_minutes & carryover adjustment log entry
    const nextLedger1 = dbMod.db
      .prepare('SELECT * FROM weekly_ledgers WHERE child_id = ? AND week_start = ?')
      .get(child1.id, nextWeekStart);
    assert.ok(nextLedger1);
    assert.equal(nextLedger1.carryover_minutes, expectedCarriedMinutes);

    const carryoverAdj1 = dbMod.db
      .prepare("SELECT * FROM adjustments WHERE child_id = ? AND week_start = ? AND kind = 'carryover'")
      .get(child1.id, nextWeekStart);
    assert.ok(carryoverAdj1, 'Carryover must appear in new week adjustments timeline');
    assert.equal(carryoverAdj1.delta_minutes, expectedCarriedMinutes);

    // Verify child2 (choice: 'skip') started fresh with carryover_minutes = 0 and no carryover log
    const nextLedger2 = dbMod.db
      .prepare('SELECT * FROM weekly_ledgers WHERE child_id = ? AND week_start = ?')
      .get(child2.id, nextWeekStart);
    assert.ok(nextLedger2);
    assert.equal(nextLedger2.carryover_minutes, 0);

    const carryoverAdj2 = dbMod.db
      .prepare("SELECT * FROM adjustments WHERE child_id = ? AND week_start = ? AND kind = 'carryover'")
      .get(child2.id, nextWeekStart);
    assert.equal(carryoverAdj2, undefined);
  });

  test('targeted HA sound test webhook & end-time notification wording', async () => {
    // Check scheduler notifications carry child name and end HH:MM
    const warn10 = dbMod.db
      .prepare("SELECT * FROM notifications_log WHERE event_type = 'warning_10m' ORDER BY id DESC LIMIT 1")
      .get();
    assert.ok(warn10, 'warning_10m notification row should exist');
    assert.ok(warn10.title.includes(child1.name), 'title must start with child name without truncation risk');
    assert.ok(/\d{2}:\d{2}\s*종료/.test(warn10.title), 'title must show scheduled HH:MM end time');

    // Spin up temporary local webhook receiver
    const received = [];
    const hookServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          received.push(null);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });

    await new Promise((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const hookUrl = `http://127.0.0.1:${hookServer.address().port}/api/webhook/kids_time_alert`;

    try {
      // Save HA URL in settings
      const saved = await api('/api/parent/settings', {
        method: 'PUT',
        cookie: parentCookie,
        body: { ha_webhook_enabled: true, ha_webhook_url: hookUrl },
      });
      assert.equal(saved.status, 200);

      // Test 'all' without passing ha_webhook_url (uses saved URL fallback)
      const tAll = await api('/api/parent/settings/test-webhook', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'all' },
      });
      assert.equal(tAll.status, 200);
      assert.equal(tAll.json.ok, true);
      assert.equal(tAll.json.target, 'all');

      // Test 'child' targeting child2
      const tChild = await api('/api/parent/settings/test-webhook', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'child', child_id: child2.id },
      });
      assert.equal(tChild.status, 200);
      assert.equal(tChild.json.ok, true);
      assert.equal(tChild.json.child_name, child2.name);

      // Test 'parent'
      const tParent = await api('/api/parent/settings/test-webhook', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'parent' },
      });
      assert.equal(tParent.status, 200);

      assert.equal(received.length, 3);
      assert.equal(received[0].event, 'test_webhook');
      assert.equal(received[0].target, 'all');
      assert.ok(received[0].title);
      assert.equal(received[1].target, 'child');
      assert.equal(received[1].child_id, child2.id);
      assert.equal(received[1].child_name, child2.name);
      assert.equal(received[2].target, 'parent');
    } finally {
      hookServer.closeAllConnections?.();
      await new Promise((resolve) => hookServer.close(resolve));
    }
  });
});

describe('Tablet Mode, Shared Switching Toggle, Cross-Device Sync & Push Routing', () => {
  let parentCookie = '';
  let childJiwoo = null;
  let childJunwoo = null;
  let ipad = null;
  let androidPad = null;

  before(async () => {
    const login = await api('/api/parent/auth/login-pin', {
      method: 'POST',
      body: { pin: '1234', actor_name: '아빠' },
    });
    assert.equal(login.status, 200);
    parentCookie = login.headers.get('set-cookie').split(';')[0];

    const overview = await api('/api/parent/overview', { cookie: parentCookie });
    assert.equal(overview.status, 200);

    childJiwoo = overview.json.children.find((s) => s.child.name === '정지우').child;
    childJunwoo = overview.json.children.find((s) => s.child.name === '정준우').child;
    ipad = overview.json.tablets.find((t) => t.device_type === 'ipad');
    androidPad = overview.json.tablets.find((t) => t.device_type === 'android');

    // Ensure both children can start sessions regardless of day of week during tests
    await api(`/api/parent/children/${childJiwoo.id}/settings`, {
      method: 'PUT',
      cookie: parentCookie,
      body: { weekday_allowed: true },
    });
    await api(`/api/parent/children/${childJunwoo.id}/settings`, {
      method: 'PUT',
      cookie: parentCookie,
      body: { weekday_allowed: true },
    });
  });

  test('seeds iPad for 정준우 and Android Pad for 정지우 with shared mode OFF by default', async () => {
    assert.ok(ipad, '아이패드 should be seeded');
    assert.ok(androidPad, '안드로이드 패드 should be seeded');
    assert.equal(ipad.default_child_id, childJunwoo.id);
    assert.equal(ipad.allow_switch, false);
    assert.equal(androidPad.default_child_id, childJiwoo.id);
    assert.equal(androidPad.allow_switch, false);

    const htmlRes = await fetch(`${baseUrl}/t/${ipad.access_token}`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('"mode":"tablet"'));
    assert.ok(!html.includes('__APPLE_ICON_HREF__'));

    const manifestRes = await api(`/t/${ipad.access_token}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.json.orientation, 'any');
    assert.equal(manifestRes.json.scope, `/t/${ipad.access_token}`);
  });

  test('locked tablet restricts to default owner & syncs start on tablet -> end on phone', async () => {
    const ipadState = await api(`/api/tablet/${ipad.access_token}/state`);
    assert.equal(ipadState.status, 200);
    assert.equal(ipadState.json.tablet.allow_switch, false);
    assert.equal(ipadState.json.children.length, 1);
    assert.equal(ipadState.json.children[0].child.id, childJunwoo.id);

    // Other child cannot start while shared switch is OFF
    const forbidden = await api(`/api/tablet/${ipad.access_token}/sessions/start`, {
      method: 'POST',
      body: {
        child_id: childJiwoo.id,
        category: 'game',
        planned_minutes: 20,
        planned_detail: '몰래 게임',
      },
    });
    assert.equal(forbidden.status, 403);

    // Default owner (정준우) starts on iPad
    const started = await api(`/api/tablet/${ipad.access_token}/sessions/start`, {
      method: 'POST',
      body: {
        child_id: childJunwoo.id,
        category: 'media',
        planned_minutes: 25,
        planned_detail: '아이패드 유튜브',
      },
    });
    assert.equal(started.status, 201);
    const active = started.json.state.active_session;
    assert.equal(active.started_tablet_id, ipad.id);
    assert.equal(active.started_device_label, '아이패드');

    // Phone endpoint immediately sees the iPad-started active session
    const phoneState = await api(`/api/child/${childJunwoo.access_token}/state`);
    assert.equal(phoneState.status, 200);
    assert.equal(phoneState.json.active_session.id, active.id);
    assert.equal(phoneState.json.active_session.started_device_label, '아이패드');

    // Child stops the session from their phone (iPhone)
    const phoneEnded = await api(`/api/child/${childJunwoo.access_token}/sessions/${active.id}/end`, {
      method: 'POST',
      body: {
        category: 'media',
        detail: '아이패드 유튜브 시청 완료',
        device_label: 'iPhone',
      },
    });
    assert.equal(phoneEnded.status, 200);
    assert.equal(phoneEnded.json.state.active_session, null);
    const endedRecord = phoneEnded.json.state.sessions.find((s) => s.id === active.id);
    assert.equal(endedRecord.started_device_label, '아이패드');
    assert.equal(endedRecord.ended_device_label, 'iPhone');

    // iPad reflects session ended
    const ipadAfter = await api(`/api/tablet/${ipad.access_token}/state`);
    assert.equal(ipadAfter.json.children[0].active_session, null);
  });

  test('parent toggles shared mode ON, guest uses tablet with push routing, & mid-session lock-back works', async () => {
    // Enable shared switching on iPad
    const enableSwitch = await api(`/api/parent/tablets/${ipad.id}`, {
      method: 'PUT',
      cookie: parentCookie,
      body: { allow_switch: true },
    });
    assert.equal(enableSwitch.status, 200);

    const ipadShared = await api(`/api/tablet/${ipad.access_token}/state`);
    assert.equal(ipadShared.json.tablet.allow_switch, true);
    assert.equal(ipadShared.json.children.length, 2);
    assert.equal(ipadShared.json.children[0].child.id, childJunwoo.id); // default child first

    // Register push subscriptions: iPad (tablet), Jiwoo phone (child), Junwoo phone (child)
    const makeFakeSub = (slug) => ({
      endpoint: `https://push.example.test/${slug}`,
      keys: {
        p256dh: crypto.randomBytes(65).toString('base64url'),
        auth: crypto.randomBytes(16).toString('base64url'),
      },
    });

    const ipadPush = await api(`/api/tablet/${ipad.access_token}/push/subscribe`, {
      method: 'POST',
      body: { subscription: makeFakeSub('ipad-tablet') },
    });
    assert.equal(ipadPush.status, 200);
    assert.equal(ipadPush.json.device.role, 'tablet');

    const jiwooPhonePush = await api(`/api/child/${childJiwoo.access_token}/push/subscribe`, {
      method: 'POST',
      body: { subscription: makeFakeSub('jiwoo-iphone'), device_label: 'iPhone' },
    });
    assert.equal(jiwooPhonePush.status, 200);
    assert.equal(jiwooPhonePush.json.device.actor_label, '정지우 (iPhone)');

    const junwooPhonePush = await api(`/api/child/${childJunwoo.access_token}/push/subscribe`, {
      method: 'POST',
      body: { subscription: makeFakeSub('junwoo-iphone'), device_label: 'iPhone' },
    });
    assert.equal(junwooPhonePush.status, 200);

    // Guest (정지우) starts a session on iPad
    const guestStart = await api(`/api/tablet/${ipad.access_token}/sessions/start`, {
      method: 'POST',
      body: {
        child_id: childJiwoo.id,
        category: 'game',
        planned_minutes: 15,
        planned_detail: '아이패드 공용 게임',
      },
    });
    assert.equal(guestStart.status, 201);
    const guestSessionId = guestStart.json.state.active_session.id;

    // Alert routing for Jiwoo's iPad session should hit Jiwoo's iPhone + iPad, NOT Junwoo's iPhone
    const targetsForJiwooOnIpad = dbMod.getTargetPushSubscriptionsForChildAlert(childJiwoo.id, ipad.id);
    const targetEndpoints = targetsForJiwooOnIpad.map((s) => s.endpoint);
    assert.ok(targetEndpoints.includes('https://push.example.test/jiwoo-iphone'));
    assert.ok(targetEndpoints.includes('https://push.example.test/ipad-tablet'));
    assert.ok(!targetEndpoints.includes('https://push.example.test/junwoo-iphone'));

    // Alert routing for Junwoo (say an adjustment or phone session) must NOT disturb iPad while Jiwoo is actively using iPad
    const targetsForJunwoo = dbMod.getTargetPushSubscriptionsForChildAlert(childJunwoo.id, null);
    const junwooEndpoints = targetsForJunwoo.map((s) => s.endpoint);
    assert.ok(junwooEndpoints.includes('https://push.example.test/junwoo-iphone'));
    assert.ok(!junwooEndpoints.includes('https://push.example.test/ipad-tablet'));

    // Parent turns shared mode OFF mid-session
    const disableSwitch = await api(`/api/parent/tablets/${ipad.id}`, {
      method: 'PUT',
      cookie: parentCookie,
      body: { allow_switch: false },
    });
    assert.equal(disableSwitch.status, 200);

    // In-progress session on iPad stays visible and endable from iPad
    const midState = await api(`/api/tablet/${ipad.access_token}/state`);
    assert.equal(midState.json.active_on_this_tablet_child_id, childJiwoo.id);
    assert.equal(midState.json.children.length, 2);

    const guestEnd = await api(`/api/tablet/${ipad.access_token}/sessions/${guestSessionId}/end`, {
      method: 'POST',
      body: { category: 'game', detail: '아이패드 공용 종료' },
    });
    assert.equal(guestEnd.status, 200);

    // Once ended, iPad locks back to 정준우 only
    const lockedAfter = await api(`/api/tablet/${ipad.access_token}/state`);
    assert.equal(lockedAfter.json.children.length, 1);
    assert.equal(lockedAfter.json.children[0].child.id, childJunwoo.id);

    // Clean up push rows added in this test
    dbMod.db.prepare('DELETE FROM push_subscriptions').run();
  });

  test('parent can create, rotate token, and delete extra tablet & legacy DB migrates cleanly', async () => {
    const created = await api('/api/parent/tablets', {
      method: 'POST',
      cookie: parentCookie,
      body: {
        name: '거실 공용 패드',
        device_type: 'tablet',
        default_child_id: childJiwoo.id,
      },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.tablet.allow_switch, 0);
    const extraId = created.json.tablet.id;
    const oldToken = created.json.tablet.access_token;

    const rotated = await api(`/api/parent/tablets/${extraId}/rotate-token`, {
      method: 'POST',
      cookie: parentCookie,
      body: {},
    });
    assert.equal(rotated.status, 200);
    const newToken = rotated.json.access_token;
    assert.notEqual(newToken, oldToken);

    const oldCheck = await api(`/api/tablet/${oldToken}/state`);
    assert.equal(oldCheck.status, 404);
    const newCheck = await api(`/api/tablet/${newToken}/state`);
    assert.equal(newCheck.status, 200);

    const deleted = await api(`/api/parent/tablets/${extraId}`, {
      method: 'DELETE',
      cookie: parentCookie,
    });
    assert.equal(deleted.status, 200);

    // Simulate legacy NAS SQLite DB (without tablets table or tablet push role) & verify safe migration
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ktm-legacy-'));
    try {
      const legacyDb = new DatabaseSync(path.join(legacyDir, 'app.db'));
      legacyDb.exec(`
        CREATE TABLE settings (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          parent_pin_hash TEXT NOT NULL,
          pin_is_default INTEGER NOT NULL DEFAULT 1,
          overtime_interval_minutes INTEGER NOT NULL DEFAULT 5,
          ha_webhook_url TEXT NOT NULL DEFAULT '',
          ha_webhook_enabled INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO settings VALUES (1, 'salt:hash', 0, 5, '', 0, 1000);
        CREATE TABLE children (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          access_token TEXT NOT NULL UNIQUE,
          default_weekly_minutes INTEGER NOT NULL DEFAULT 240,
          weekday_allowed INTEGER NOT NULL DEFAULT 0,
          avatar_color TEXT NOT NULL DEFAULT '#2563EB',
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
        INSERT INTO children (name, access_token, created_at) VALUES ('정지우', 'tok1', 1000), ('정준우', 'tok2', 1000);
        CREATE TABLE sessions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          child_id INTEGER NOT NULL,
          week_start TEXT NOT NULL,
          category TEXT NOT NULL,
          planned_minutes INTEGER NOT NULL,
          planned_detail TEXT NOT NULL DEFAULT '',
          final_category TEXT,
          final_detail TEXT,
          started_at INTEGER NOT NULL,
          planned_end_at INTEGER NOT NULL,
          ended_at INTEGER,
          duration_seconds INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'running',
          ended_by TEXT,
          notified_start INTEGER NOT NULL DEFAULT 0,
          notified_warn_10 INTEGER NOT NULL DEFAULT 0,
          notified_warn_5 INTEGER NOT NULL DEFAULT 0,
          notified_due INTEGER NOT NULL DEFAULT 0,
          last_overtime_bucket INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE push_subscriptions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          role TEXT NOT NULL CHECK (role IN ('parent', 'child')),
          child_id INTEGER REFERENCES children(id) ON DELETE CASCADE,
          actor_label TEXT NOT NULL DEFAULT '',
          endpoint TEXT NOT NULL UNIQUE,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          user_agent TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          last_used_at INTEGER NOT NULL
        );
        INSERT INTO push_subscriptions (role, child_id, actor_label, endpoint, p256dh, auth, user_agent, created_at, last_used_at)
        VALUES ('parent', NULL, '아빠 (Android)', 'https://push.legacy.test/1', 'p', 'a', 'ua', 1000, 1000);
      `);
      legacyDb.close();

      const out = execFileSync(
        process.execPath,
        [
          '--no-warnings',
          '--input-type=module',
          '-e',
          `import * as dbMod from './server/db.js';
           dbMod.initSchema();
           const subs = dbMod.getPushSubscriptions();
           const tabs = dbMod.getAllTablets();
           const settings = dbMod.getSettings();
           const ch = dbMod.getAllChildren()[0];
           const pms = dbMod.getAllParentMembers();
           console.log(JSON.stringify({ subsCount: subs.length, actor: subs[0]?.actor_label, actorName: subs[0]?.actor_name, hasParentHookCol: typeof settings.ha_webhook_url_parent === 'string', hasChildHookCol: typeof ch.ha_webhook_url === 'string', childNotify: ch.notify_enabled, childSound: ch.sound_enabled, parentMembers: pms.map(p => ({ key: p.actor_key, name: p.name, notify: p.notify_enabled, sound: p.sound_enabled })), tablets: tabs.map(t => ({ name: t.name, owner: t.default_child_name, allow: t.allow_switch })) }));
           dbMod.db.close();`,
        ],
        {
          cwd: path.resolve(process.cwd()),
          env: { ...process.env, DATA_DIR: legacyDir, NODE_ENV: 'test' },
          encoding: 'utf8',
        }
      );

      const migrated = JSON.parse(out.trim());
      assert.equal(migrated.subsCount, 1);
      assert.equal(migrated.actor, '아빠 (Android)');
      assert.equal(migrated.actorName, '아빠');
      assert.equal(migrated.hasParentHookCol, true);
      assert.equal(migrated.hasChildHookCol, true);
      assert.equal(migrated.childNotify, 1);
      assert.equal(migrated.childSound, 1);
      assert.deepEqual(migrated.parentMembers, [
        { key: 'dad', name: '아빠', notify: 1, sound: 1 },
        { key: 'mom', name: '엄마', notify: 1, sound: 1 },
      ]);
      assert.equal(migrated.tablets.length, 2);
      assert.deepEqual(migrated.tablets[0], { name: '아이패드', owner: '정준우', allow: 0 });
      assert.deepEqual(migrated.tablets[1], { name: '안드로이드 패드', owner: '정지우', allow: 0 });
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});

describe('Targeted Push Test, Per-Target HA Webhook Routing & Security Hardening', () => {
  let parentCookie = '';
  let childJiwoo = null;
  let childJunwoo = null;
  let ipad = null;
  let androidPad = null;

  before(async () => {
    const login = await api('/api/parent/auth/login-pin', {
      method: 'POST',
      body: { pin: '1234', actor_name: '아빠' },
    });
    assert.equal(login.status, 200);
    parentCookie = login.headers.get('set-cookie').split(';')[0];

    const overview = await api('/api/parent/overview', { cookie: parentCookie });
    assert.equal(overview.status, 200);
    childJiwoo = overview.json.children.find((c) => c.child.name === '정지우').child;
    childJunwoo = overview.json.children.find((c) => c.child.name === '정준우').child;
    ipad = overview.json.tablets.find((t) => t.name === '아이패드');
    androidPad = overview.json.tablets.find((t) => t.name === '안드로이드 패드');
  });

  test('security headers, PIN brute-force rate limiting, and webhook URL validation', async () => {
    const authRes = await api('/api/parent/auth/status');
    assert.equal(authRes.status, 200);
    assert.equal(authRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(authRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(authRes.headers.get('cache-control'), 'no-store');

    // Child state should never leak internal HA webhook config
    const childState = await api(`/api/child/${childJiwoo.access_token}/state`);
    assert.equal(childState.status, 200);
    assert.equal(childState.json.child.ha_webhook_url, undefined);
    assert.equal(childState.json.settings.ha_webhook_url, undefined);

    // Invalid URL format rejected
    const badUrl = await api('/api/parent/settings', {
      method: 'PUT',
      cookie: parentCookie,
      body: { ha_webhook_url_parent: 'javascript:alert(1)' },
    });
    assert.equal(badUrl.status, 400);

    // Repeated failed PIN attempts from isolated forwarded IP trigger 429 cooldown
    const testIpHeader = { 'X-Forwarded-For': '198.51.100.77' };
    for (let i = 0; i < 8; i += 1) {
      const failRes = await fetch(`${baseUrl}/api/parent/auth/login-pin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...testIpHeader },
        body: JSON.stringify({ pin: '9999', actor_name: '아빠' }),
      });
      assert.equal(failRes.status, 401);
    }
    const blockedRes = await fetch(`${baseUrl}/api/parent/auth/login-pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...testIpHeader },
      body: JSON.stringify({ pin: '1234', actor_name: '아빠' }),
    });
    assert.equal(blockedRes.status, 429);
  });

  test('targeted Web Push test sends only to selected child/parent/tablet devices', async () => {
    dbMod.db.prepare('DELETE FROM push_subscriptions').run();
    const hits = [];

    const mockServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        hits.push(req.url);
        res.writeHead(201);
        res.end();
      });
    });

    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = mockServer.address().port;

    const makeSub = (suffix) => {
      const ec = crypto.createECDH('prime256v1');
      ec.generateKeys();
      return {
        endpoint: `http://127.0.0.1:${port}${suffix}`,
        keys: {
          p256dh: ec.getPublicKey().toString('base64url'),
          auth: crypto.randomBytes(16).toString('base64url'),
        },
      };
    };

    try {
      await api('/api/parent/push/subscribe', {
        method: 'POST',
        cookie: parentCookie,
        body: { actor_label: '아빠 폰', subscription: makeSub('/push/parent') },
      });
      await api(`/api/child/${childJiwoo.access_token}/push/subscribe`, {
        method: 'POST',
        body: { device_label: 'iPhone', subscription: makeSub('/push/jiwoo') },
      });
      await api(`/api/child/${childJunwoo.access_token}/push/subscribe`, {
        method: 'POST',
        body: { device_label: 'iPhone', subscription: makeSub('/push/junwoo') },
      });
      await api(`/api/tablet/${ipad.access_token}/push/subscribe`, {
        method: 'POST',
        body: { subscription: makeSub('/push/ipad') },
      });
      await api(`/api/tablet/${androidPad.access_token}/push/subscribe`, {
        method: 'POST',
        body: { subscription: makeSub('/push/android') },
      });

      // 1. Jiwoo only -> Jiwoo iPhone + Android Pad (NOT parent, junwoo, ipad)
      hits.length = 0;
      const jiwooRes = await api('/api/parent/push/test', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'child', child_id: childJiwoo.id },
      });
      assert.equal(jiwooRes.status, 200);
      assert.equal(jiwooRes.json.count, 2);
      assert.deepEqual([...hits].sort(), ['/push/android', '/push/jiwoo']);

      // 2. Parent only -> parent only
      hits.length = 0;
      const parentRes = await api('/api/parent/push/test', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'parent' },
      });
      assert.equal(parentRes.status, 200);
      assert.equal(parentRes.json.count, 1);
      assert.deepEqual(hits, ['/push/parent']);

      // 3. Specific tablet only -> ipad only
      hits.length = 0;
      const ipadRes = await api('/api/parent/push/test', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'tablet', tablet_id: ipad.id },
      });
      assert.equal(ipadRes.status, 200);
      assert.equal(ipadRes.json.count, 1);
      assert.deepEqual(hits, ['/push/ipad']);

      // 4. All -> all 5 devices
      hits.length = 0;
      const allRes = await api('/api/parent/push/test', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'all' },
      });
      assert.equal(allRes.status, 200);
      assert.equal(allRes.json.count, 5);
      assert.equal(hits.length, 5);
    } finally {
      dbMod.db.prepare('DELETE FROM push_subscriptions').run();
      mockServer.closeAllConnections?.();
      await new Promise((resolve) => mockServer.close(resolve));
    }
  });

  test('per-target HA Webhook URL overrides route test-webhook and dispatchEventAlerts cleanly', async () => {
    const received = [];
    const hookServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
      });
    });

    await new Promise((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const port = hookServer.address().port;
    const urlAll = `http://127.0.0.1:${port}/ha-all`;
    const urlParent = `http://127.0.0.1:${port}/ha-parent`;
    const urlJiwoo = `http://127.0.0.1:${port}/ha-jiwoo`;

    try {
      const saveRes = await api('/api/parent/settings', {
        method: 'PUT',
        cookie: parentCookie,
        body: {
          ha_webhook_enabled: true,
          ha_webhook_url: urlAll,
          ha_webhook_url_parent: urlParent,
          child_ha_webhooks: { [childJiwoo.id]: urlJiwoo, [childJunwoo.id]: '' },
        },
      });
      assert.equal(saveRes.status, 200);
      assert.equal(saveRes.json.overview.settings.ha_webhook_url_parent, urlParent);
      assert.equal(
        saveRes.json.overview.children.find((s) => s.child.id === childJiwoo.id).child.ha_webhook_url,
        urlJiwoo
      );

      // Dedicated URL for Jiwoo vs fallback to urlAll for Junwoo vs dedicated URL for Parent
      received.length = 0;
      const tJiwoo = await api('/api/parent/settings/test-webhook', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'child', child_id: childJiwoo.id },
      });
      assert.equal(tJiwoo.status, 200);
      assert.equal(tJiwoo.json.delivery_mode, 'dedicated_url');

      const tJunwoo = await api('/api/parent/settings/test-webhook', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'child', child_id: childJunwoo.id },
      });
      assert.equal(tJunwoo.status, 200);
      assert.equal(tJunwoo.json.delivery_mode, 'shared_url');

      const tParent = await api('/api/parent/settings/test-webhook', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'parent' },
      });
      assert.equal(tParent.status, 200);
      assert.equal(tParent.json.delivery_mode, 'dedicated_url');

      const tAll = await api('/api/parent/settings/test-webhook', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'all' },
      });
      assert.equal(tAll.status, 200);

      assert.deepEqual(
        received.map((r) => [r.path, r.body.target, r.body.child_name]),
        [
          ['/ha-jiwoo', 'child', '정지우'],
          ['/ha-all', 'child', '정준우'],
          ['/ha-parent', 'parent', ''],
          ['/ha-all', 'all', ''],
        ]
      );

      // Real dispatchEventAlerts routes child warning to dedicated child URL + dedicated parent URL
      received.length = 0;
      await pushMod.dispatchEventAlerts({
        childId: childJiwoo.id,
        childName: childJiwoo.name,
        eventType: 'warning_10m',
        title: '10분 전',
        body: '종료 10분 전입니다.',
        targetParents: true,
        targetChild: true,
        webhookPayload: { planned_minutes: 30 },
      });
      assert.equal(received.length, 2);
      const paths = received.map((r) => r.path).sort();
      assert.deepEqual(paths, ['/ha-jiwoo', '/ha-parent']);

      // Clear global urlAll and confirm 'all' test fans out to dedicated URLs
      received.length = 0;
      await api('/api/parent/settings', {
        method: 'PUT',
        cookie: parentCookie,
        body: { ha_webhook_url: '' },
      });
      const fanoutRes = await api('/api/parent/settings/test-webhook', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'all' },
      });
      assert.equal(fanoutRes.status, 200);
      assert.equal(fanoutRes.json.delivery_mode, 'dedicated_fanout');
      assert.equal(fanoutRes.json.dispatched_count, 2);
      assert.deepEqual(received.map((r) => r.path).sort(), ['/ha-jiwoo', '/ha-parent']);
    } finally {
      await api('/api/parent/settings', {
        method: 'PUT',
        cookie: parentCookie,
        body: {
          ha_webhook_enabled: false,
          ha_webhook_url: '',
          ha_webhook_url_parent: '',
          child_ha_webhooks: { [childJiwoo.id]: '', [childJunwoo.id]: '' },
        },
      });
      hookServer.closeAllConnections?.();
      await new Promise((resolve) => hookServer.close(resolve));
    }
  });
});

describe('Per-Member Notification & HA Sound (TTS) Controls (Parent-Only)', () => {
  let dadCookie = '';
  let momCookie = '';
  let childJiwoo = null;
  let childJunwoo = null;
  let ipad = null;
  let androidPad = null;

  before(async () => {
    const dadLogin = await api('/api/parent/auth/login-pin', {
      method: 'POST',
      body: { pin: '1234', actor_name: '아빠' },
    });
    assert.equal(dadLogin.status, 200);
    dadCookie = dadLogin.headers.get('set-cookie').split(';')[0];

    const momLogin = await api('/api/parent/auth/login-pin', {
      method: 'POST',
      body: { pin: '1234', actor_name: '엄마' },
    });
    assert.equal(momLogin.status, 200);
    momCookie = momLogin.headers.get('set-cookie').split(';')[0];

    const overview = await api('/api/parent/overview', { cookie: dadCookie });
    assert.equal(overview.status, 200);
    assert.equal(overview.json.parents.length, 2);
    childJiwoo = overview.json.children.find((c) => c.child.name === '정지우').child;
    childJunwoo = overview.json.children.find((c) => c.child.name === '정준우').child;
    ipad = overview.json.tablets.find((t) => t.name === '아이패드');
    androidPad = overview.json.tablets.find((t) => t.name === '안드로이드 패드');
  });

  test('only authenticated parents can configure member/tablet alert settings and child state hides HA config', async () => {
    const unauthParent = await api('/api/parent/parents/mom/settings', {
      method: 'PUT',
      body: { app_notify_enabled: false },
    });
    assert.equal(unauthParent.status, 401);

    const unauthChild = await api(`/api/parent/children/${childJiwoo.id}/settings`, {
      method: 'PUT',
      body: { ha_sound_enabled: false },
    });
    assert.equal(unauthChild.status, 401);

    const unauthTablet = await api(`/api/parent/tablets/${androidPad.id}/settings`, {
      method: 'PUT',
      body: { ha_notify_enabled: false },
    });
    assert.equal(unauthTablet.status, 401);

    const childState = await api(`/api/child/${childJiwoo.access_token}/state`);
    assert.equal(childState.status, 200);
    assert.equal(childState.json.child.sound_enabled, undefined);
    assert.equal(childState.json.child.ha_notify_enabled, undefined);
    assert.equal(childState.json.child.ha_webhook_url, undefined);
  });

  test('controls app_notify, ha_notify, and ha_sound independently across all 6 device targets', async () => {
    dbMod.db.prepare('DELETE FROM push_subscriptions').run();
    const pushHits = [];
    const hookHits = [];

    const mockServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        if (req.url.startsWith('/push/')) {
          pushHits.push(req.url);
          res.writeHead(201);
          res.end();
        } else {
          hookHits.push({ path: req.url, body: JSON.parse(raw.toString('utf8')) });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        }
      });
    });

    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = mockServer.address().port;

    const makeSub = (suffix) => {
      const ec = crypto.createECDH('prime256v1');
      ec.generateKeys();
      return {
        endpoint: `http://127.0.0.1:${port}${suffix}`,
        keys: {
          p256dh: ec.getPublicKey().toString('base64url'),
          auth: crypto.randomBytes(16).toString('base64url'),
        },
      };
    };

    try {
      // Register all 6 targets for Web Push: dad, mom, jiwoo phone, junwoo phone, ipad, android pad
      await api('/api/parent/push/subscribe', {
        method: 'POST',
        cookie: dadCookie,
        body: { actor_label: '아빠 (Android)', subscription: makeSub('/push/dad') },
      });
      const momSubRes = await api('/api/parent/push/subscribe', {
        method: 'POST',
        cookie: momCookie,
        body: { actor_label: '엄마 (iPhone)', subscription: makeSub('/push/mom') },
      });
      await api(`/api/child/${childJiwoo.access_token}/push/subscribe`, {
        method: 'POST',
        body: { device_label: 'iPhone', subscription: makeSub('/push/jiwoo') },
      });
      await api(`/api/tablet/${androidPad.access_token}/push/subscribe`, {
        method: 'POST',
        body: { subscription: makeSub('/push/android-pad') },
      });
      await api(`/api/child/${childJunwoo.access_token}/push/subscribe`, {
        method: 'POST',
        body: { device_label: 'iPhone', subscription: makeSub('/push/junwoo') },
      });
      await api(`/api/tablet/${ipad.access_token}/push/subscribe`, {
        method: 'POST',
        body: { subscription: makeSub('/push/ipad') },
      });

      // Verify actor reassignment
      pushHits.length = 0;
      const momTestRes = await api('/api/parent/push/test', {
        method: 'POST',
        cookie: dadCookie,
        body: { target: 'parent', actor_name: '엄마' },
      });
      assert.equal(momTestRes.status, 200);
      assert.equal(momTestRes.json.actor_name, '엄마');
      assert.deepEqual(pushHits, ['/push/mom']);

      await api(`/api/parent/push/${momSubRes.json.device.id}`, {
        method: 'PUT',
        cookie: dadCookie,
        body: { actor_name: '아빠' },
      });
      pushHits.length = 0;
      const dadAfterReassign = await api('/api/parent/push/test', {
        method: 'POST',
        cookie: dadCookie,
        body: { target: 'parent', actor_name: '아빠' },
      });
      assert.equal(dadAfterReassign.json.count, 2);
      assert.deepEqual([...pushHits].sort(), ['/push/dad', '/push/mom']);
      await api(`/api/parent/push/${momSubRes.json.device.id}`, {
        method: 'PUT',
        cookie: dadCookie,
        body: { actor_name: '엄마' },
      });

      // Configure global HA webhook URL + 3-channel isolation:
      // - 엄마: app_notify OFF, ha_notify ON, ha_sound OFF (HA silent banner only, no Web Push)
      // - 아빠: app_notify ON, ha_notify OFF, ha_sound ON (Web Push + HA sound-only without HA banner!)
      // - 정지우 폰: app_notify OFF, ha_notify ON, ha_sound OFF (no Web Push to jiwoo phone, HA silent)
      // - 안드로이드 패드: app_notify ON, ha_notify ON, ha_sound ON (both Web Push & HA sound ON!)
      await api('/api/parent/settings', {
        method: 'PUT',
        cookie: dadCookie,
        body: { ha_webhook_enabled: true, ha_webhook_url: `http://127.0.0.1:${port}/ha-global` },
      });
      await api('/api/parent/parents/mom/settings', {
        method: 'PUT',
        cookie: dadCookie,
        body: { app_notify_enabled: false, ha_notify_enabled: true, ha_sound_enabled: false },
      });
      await api('/api/parent/parents/dad/settings', {
        method: 'PUT',
        cookie: dadCookie,
        body: { app_notify_enabled: true, ha_notify_enabled: false, ha_sound_enabled: true },
      });
      await api(`/api/parent/children/${childJiwoo.id}/settings`, {
        method: 'PUT',
        cookie: dadCookie,
        body: { app_notify_enabled: false, ha_notify_enabled: true, ha_sound_enabled: false },
      });
      await api(`/api/parent/tablets/${androidPad.id}/settings`, {
        method: 'PUT',
        cookie: dadCookie,
        body: { app_notify_enabled: true, ha_notify_enabled: true, ha_sound_enabled: true },
      });

      // Child push/test blocked (403) when app_notify_enabled = false, while android-pad push/test succeeds
      const blockedChildTest = await api(`/api/child/${childJiwoo.access_token}/push/test`, {
        method: 'POST',
        body: {},
      });
      assert.equal(blockedChildTest.status, 403);
      const allowedPadTest = await api(`/api/tablet/${androidPad.access_token}/push/test`, {
        method: 'POST',
        body: {},
      });
      assert.equal(allowedPadTest.status, 200);

      pushHits.length = 0;
      hookHits.length = 0;
      await pushMod.dispatchEventAlerts({
        childId: childJiwoo.id,
        childName: childJiwoo.name,
        childToken: childJiwoo.access_token,
        eventType: 'warning_5m',
        title: '5분 전',
        body: '곧 끝납니다.',
        targetParents: true,
        targetChild: true,
        webhookPayload: { planned_minutes: 30 },
      });

      // Web Push reaches ONLY 아빠 + 안드로이드 패드 (NOT 엄마, NOT 정지우 폰, NOT 준우/아이패드)
      assert.deepEqual([...pushHits].sort(), ['/push/android-pad', '/push/dad']);

      // HA Webhook carries exact independent per-device flags across all 6 targets
      assert.equal(hookHits.length, 1);
      const hb = hookHits[0].body;
      assert.equal(hb.notify_dad, false);
      assert.equal(hb.sound_dad, true);
      assert.equal(hb.notify_mom, true);
      assert.equal(hb.sound_mom, false);
      assert.equal(hb.notify_jiwoo_phone, true);
      assert.equal(hb.sound_jiwoo_phone, false);
      assert.equal(hb.notify_junwoo_phone, false);
      assert.equal(hb.sound_junwoo_phone, false);
      assert.equal(hb.notify_android_pad, true);
      assert.equal(hb.sound_android_pad, true);
      assert.equal(hb.notify_ipad, false);
      assert.equal(hb.sound_ipad, false);

      // Test individual tablet HA test-webhook (아이패드 -> ONLY notify_ipad & sound_ipad true)
      hookHits.length = 0;
      const ipadTestHook = await api('/api/parent/settings/test-webhook', {
        method: 'POST',
        cookie: dadCookie,
        body: { target: 'tablet', tablet_id: ipad.id },
      });
      assert.equal(ipadTestHook.status, 200);
      assert.equal(ipadTestHook.json.tablet_name, '아이패드');
      assert.equal(hookHits.length, 1);
      assert.equal(hookHits[0].body.notify_ipad, true);
      assert.equal(hookHits[0].body.sound_ipad, true);
      assert.equal(hookHits[0].body.notify_android_pad, false);
      assert.equal(hookHits[0].body.notify_jiwoo_phone, false);
      assert.equal(hookHits[0].body.notify_dad, false);

      // Sound-only check: when app_notify=false AND ha_notify=false, ONLY ha_sound=true still dispatches HA webhook
      await api('/api/parent/parents/dad/settings', {
        method: 'PUT',
        cookie: dadCookie,
        body: { app_notify_enabled: false, ha_notify_enabled: false, ha_sound_enabled: true },
      });
      await api('/api/parent/parents/mom/settings', {
        method: 'PUT',
        cookie: dadCookie,
        body: { app_notify_enabled: false, ha_notify_enabled: false, ha_sound_enabled: false },
      });
      await api(`/api/parent/children/${childJiwoo.id}/settings`, {
        method: 'PUT',
        cookie: dadCookie,
        body: { app_notify_enabled: false, ha_notify_enabled: false, ha_sound_enabled: true },
      });
      await api(`/api/parent/tablets/${androidPad.id}/settings`, {
        method: 'PUT',
        cookie: dadCookie,
        body: { app_notify_enabled: false, ha_notify_enabled: false, ha_sound_enabled: false },
      });

      pushHits.length = 0;
      hookHits.length = 0;
      await pushMod.dispatchEventAlerts({
        childId: childJiwoo.id,
        childName: childJiwoo.name,
        eventType: 'warning_5m',
        title: '소리만 테스트',
        body: 'HA 알림 없이 소리만 전달',
        targetParents: true,
        targetChild: true,
        webhookPayload: { planned_minutes: 30 },
      });
      assert.equal(pushHits.length, 0);
      assert.equal(hookHits.length, 1);
      assert.equal(hookHits[0].body.notify_dad, false);
      assert.equal(hookHits[0].body.sound_dad, true);
      assert.equal(hookHits[0].body.notify_jiwoo_phone, false);
      assert.equal(hookHits[0].body.sound_jiwoo_phone, true);

      // When ALL relevant app_notify_enabled, ha_notify_enabled, and ha_sound_enabled are false, nothing is sent
      await api('/api/parent/parents/dad/settings', {
        method: 'PUT',
        cookie: dadCookie,
        body: { ha_sound_enabled: false },
      });
      await api(`/api/parent/children/${childJiwoo.id}/settings`, {
        method: 'PUT',
        cookie: dadCookie,
        body: { ha_sound_enabled: false },
      });

      pushHits.length = 0;
      hookHits.length = 0;
      await pushMod.dispatchEventAlerts({
        childId: childJiwoo.id,
        childName: childJiwoo.name,
        eventType: 'warning_5m',
        title: '모두 꺼짐',
        body: '발송되지 않아야 함',
        targetParents: true,
        targetChild: true,
        webhookPayload: { planned_minutes: 30 },
      });
      assert.equal(pushHits.length, 0);
      assert.equal(hookHits.length, 0);
    } finally {
      await api('/api/parent/parents/dad/settings', {
        method: 'PUT',
        cookie: dadCookie,
        body: { app_notify_enabled: true, ha_notify_enabled: true, ha_sound_enabled: true, ha_webhook_url: '' },
      });
      await api('/api/parent/parents/mom/settings', {
        method: 'PUT',
        cookie: dadCookie,
        body: { app_notify_enabled: true, ha_notify_enabled: true, ha_sound_enabled: true, ha_webhook_url: '' },
      });
      await api(`/api/parent/children/${childJiwoo.id}/settings`, {
        method: 'PUT',
        cookie: dadCookie,
        body: { app_notify_enabled: true, ha_notify_enabled: true, ha_sound_enabled: true },
      });
      await api(`/api/parent/tablets/${androidPad.id}/settings`, {
        method: 'PUT',
        cookie: dadCookie,
        body: { app_notify_enabled: true, ha_notify_enabled: true, ha_sound_enabled: true, ha_webhook_url: '' },
      });
      await api('/api/parent/settings', {
        method: 'PUT',
        cookie: dadCookie,
        body: {
          ha_webhook_enabled: false,
          ha_webhook_url: '',
          ha_webhook_url_parent: '',
          parent_ha_webhooks: { dad: '', mom: '' },
          child_ha_webhooks: { [childJiwoo.id]: '', [childJunwoo.id]: '' },
          tablet_ha_webhooks: { [ipad.id]: '', [androidPad.id]: '' },
        },
      });
      dbMod.db.prepare('DELETE FROM push_subscriptions').run();
      mockServer.closeAllConnections?.();
      await new Promise((resolve) => mockServer.close(resolve));
    }
  });
});

describe('8. Overtime 1-minute normal termination grace period', () => {
  test('allows up to 60s past scheduled end without overtime warning or badge, while sounding due alert', async () => {
    const formatMod = await import('../src/utils/format.js');

    // Pure boundary checks on both server and client helpers
    assert.equal(timeMod.OVERTIME_GRACE_SECONDS, 60);
    assert.equal(formatMod.OVERTIME_GRACE_SECONDS, 60);
    assert.equal(timeMod.computeOvertimeSeconds(1800, 30), 0);
    assert.equal(timeMod.computeOvertimeSeconds(1860, 30), 0);
    assert.equal(timeMod.computeOvertimeSeconds(1861, 30), 61);
    assert.equal(formatMod.computeOvertimeSeconds(600, 10), 0);
    assert.equal(formatMod.computeOvertimeSeconds(660, 10), 0);
    assert.equal(formatMod.computeOvertimeSeconds(661, 10), 61);

    const loginRes = await api('/api/parent/auth/login-pin', {
      method: 'POST',
      body: { pin: '1234', actor_name: '아빠' },
    });
    assert.equal(loginRes.status, 200);
    const parentCookie = loginRes.headers.get('set-cookie').split(';')[0];

    const overviewRes = await api('/api/parent/overview', { cookie: parentCookie });
    assert.equal(overviewRes.status, 200);
    const targetSnap = overviewRes.json.children.find((c) => c.child.name === '정준우') || overviewRes.json.children[0];
    const targetChild = targetSnap.child;
    const prevWeekdayOverride = Boolean(targetChild.allow_weekday_override);
    const prevInterval = Number(overviewRes.json.settings?.overtime_interval_minutes) || 5;

    try {
      await api(`/api/parent/children/${targetChild.id}/settings`, {
        method: 'PUT',
        cookie: parentCookie,
        body: { allow_weekday_override: true },
      });
      await api('/api/parent/settings', {
        method: 'PUT',
        cookie: parentCookie,
        body: { overtime_interval_minutes: 1 },
      });

      const startRes = await api(`/api/child/${targetChild.access_token}/sessions/start`, {
        method: 'POST',
        body: { category: 'media', planned_minutes: 10, planned_detail: '유예 테스트 영상' },
      });
      assert.equal(startRes.status, 201);
      const s1 = startRes.json.state.active_session;
      const tStart = s1.started_at;

      // Snapshots at T+10m (due), T+10m+60s (exact boundary), and T+10m+61s (overtime)
      const snapDue = dbMod.computeChildSnapshot(targetChild.id, tStart + 600 * 1000);
      assert.equal(snapDue.active_session.alert_phase, 'grace');
      assert.equal(snapDue.active_session.is_grace_period, true);
      assert.equal(snapDue.active_session.is_overtime, false);
      assert.equal(snapDue.active_session.overtime_seconds, 0);
      assert.equal(snapDue.active_session.grace_remaining_seconds, 60);

      const snapBoundary = dbMod.computeChildSnapshot(targetChild.id, tStart + 660 * 1000);
      assert.equal(snapBoundary.active_session.alert_phase, 'grace');
      assert.equal(snapBoundary.active_session.is_grace_period, true);
      assert.equal(snapBoundary.active_session.is_overtime, false);
      assert.equal(snapBoundary.active_session.overtime_seconds, 0);
      assert.equal(snapBoundary.active_session.grace_remaining_seconds, 0);

      const snapOver = dbMod.computeChildSnapshot(targetChild.id, tStart + 661 * 1000);
      assert.equal(snapOver.active_session.alert_phase, 'overtime');
      assert.equal(snapOver.active_session.is_grace_period, false);
      assert.equal(snapOver.active_session.is_overtime, true);
      assert.equal(snapOver.active_session.overtime_seconds, 61);

      // Scheduler: end alarm rings at T+10m with 1-minute grace guidance; repeat stays silent during <=60s grace
      const notifCountBefore = dbMod.db.prepare('SELECT MAX(id) AS m FROM notifications_log').get().m || 0;
      await schedMod.checkRunningSessions(tStart + 600 * 1000, null);
      const dueLogs = dbMod.db
        .prepare('SELECT * FROM notifications_log WHERE id > ? AND child_id = ?')
        .all(notifCountBefore, targetChild.id);
      assert.equal(dueLogs.length, 1);
      assert.equal(dueLogs[0].event_type, 'overtime_reached');
      assert.ok(dueLogs[0].title.includes('사용 종료 시간'));
      assert.ok(dueLogs[0].body.includes('1분 이내'));

      await schedMod.checkRunningSessions(tStart + 645 * 1000, null);
      await schedMod.checkRunningSessions(tStart + 660 * 1000, null);
      const graceRepeats = dbMod.db
        .prepare("SELECT COUNT(*) AS cnt FROM notifications_log WHERE id > ? AND child_id = ? AND event_type = 'overtime_repeat'")
        .get(notifCountBefore, targetChild.id).cnt;
      assert.equal(graceRepeats, 0);

      // Once strictly past 60s (T+10m+61s), repeat alert triggers
      await schedMod.checkRunningSessions(tStart + 661 * 1000, null);
      const pastGraceRepeats = dbMod.db
        .prepare("SELECT COUNT(*) AS cnt FROM notifications_log WHERE id > ? AND child_id = ? AND event_type = 'overtime_repeat'")
        .get(notifCountBefore, targetChild.id).cnt;
      assert.equal(pastGraceRepeats, 1);

      // Backdate session to end ~45s after planned end (inside 1m grace) -> normal termination
      const nowForGrace = Date.now();
      const graceStartedAt = nowForGrace - (10 * 60 + 45) * 1000;
      dbMod.db
        .prepare('UPDATE sessions SET started_at = ?, planned_end_at = ? WHERE id = ?')
        .run(graceStartedAt, graceStartedAt + 10 * 60 * 1000, s1.id);

      const graceEndMark = dbMod.db.prepare('SELECT MAX(id) AS m FROM notifications_log').get().m || 0;
      const graceEndRes = await api(`/api/child/${targetChild.access_token}/sessions/${s1.id}/end`, {
        method: 'POST',
        body: { category: 'media', detail: '유예 내 정상 종료' },
      });
      assert.equal(graceEndRes.status, 200);
      const endedGraceRow = graceEndRes.json.state.sessions.find((r) => r.id === s1.id);
      assert.equal(endedGraceRow.status, 'completed');
      assert.ok(endedGraceRow.duration_seconds >= 645 && endedGraceRow.duration_seconds <= 655);
      assert.equal(timeMod.computeOvertimeSeconds(endedGraceRow.duration_seconds, endedGraceRow.planned_minutes), 0);

      const graceEndLog = dbMod.db
        .prepare("SELECT * FROM notifications_log WHERE id > ? AND child_id = ? AND event_type = 'session_ended'")
        .get(graceEndMark, targetChild.id);
      assert.ok(graceEndLog);
      assert.equal(graceEndLog.body.includes('초과'), false);

      // Second session backdated to ~65s past planned end (strictly > 60s) -> overtime recorded
      const startRes2 = await api(`/api/child/${targetChild.access_token}/sessions/start`, {
        method: 'POST',
        body: { category: 'game', planned_minutes: 10, planned_detail: '유예 초과 테스트' },
      });
      assert.equal(startRes2.status, 201);
      const s2 = startRes2.json.state.active_session;
      const nowForOver = Date.now();
      const overStartedAt = nowForOver - (10 * 60 + 65) * 1000;
      dbMod.db
        .prepare('UPDATE sessions SET started_at = ?, planned_end_at = ? WHERE id = ?')
        .run(overStartedAt, overStartedAt + 10 * 60 * 1000, s2.id);

      const overEndMark = dbMod.db.prepare('SELECT MAX(id) AS m FROM notifications_log').get().m || 0;
      const overEndRes = await api(`/api/child/${targetChild.access_token}/sessions/${s2.id}/end`, {
        method: 'POST',
        body: { category: 'game', detail: '유예 초과 종료' },
      });
      assert.equal(overEndRes.status, 200);
      const endedOverRow = overEndRes.json.state.sessions.find((r) => r.id === s2.id);
      assert.ok(timeMod.computeOvertimeSeconds(endedOverRow.duration_seconds, endedOverRow.planned_minutes) >= 65);

      const overEndLog = dbMod.db
        .prepare("SELECT * FROM notifications_log WHERE id > ? AND child_id = ? AND event_type = 'session_ended'")
        .get(overEndMark, targetChild.id);
      assert.ok(overEndLog);
      assert.ok(overEndLog.body.includes('⚠️ 초과'));
    } finally {
      await api(`/api/parent/children/${targetChild.id}/settings`, {
        method: 'PUT',
        cookie: parentCookie,
        body: { allow_weekday_override: prevWeekdayOverride },
      });
      await api('/api/parent/settings', {
        method: 'PUT',
        cookie: parentCookie,
        body: { overtime_interval_minutes: Number(prevInterval) || 5 },
      });
    }
  });
});

describe('Web Push VAPID subject upgrade, endpoint hashes, and failure diagnostics', () => {
  test('validates VAPID subject and upgrades legacy .local subject in vapid.json without rotating keys', async () => {
    assert.equal(pushMod.isValidVapidSubject('mailto:family@kids-time.local'), false);
    assert.equal(pushMod.isValidVapidSubject('mailto:user@localhost'), false);
    assert.equal(pushMod.isValidVapidSubject('http://time.example.com'), false);
    assert.equal(pushMod.isValidVapidSubject('mailto:kids-time@users.noreply.github.com'), true);
    assert.equal(pushMod.isValidVapidSubject('https://time.example.com'), true);

    const jwt = pushMod.createVapidJwt('https://web.push.apple.com/Qtest-endpoint');
    const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(pushMod.isValidVapidSubject(claims.sub), true);

    // Simulate legacy data/vapid.json containing mailto:family@kids-time.local
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ktm-vapid-legacy-'));
    try {
      const ecdh = crypto.createECDH('prime256v1');
      ecdh.generateKeys();
      const origPub = ecdh.getPublicKey().toString('base64url');
      const origPriv = ecdh.getPrivateKey().toString('base64url');
      fs.writeFileSync(
        path.join(legacyDir, 'vapid.json'),
        JSON.stringify({ publicKey: origPub, privateKey: origPriv, subject: 'mailto:family@kids-time.local' })
      );

      const probeScript = `
        import fs from 'node:fs';
        import path from 'node:path';
        const mod = await import('./server/push.js');
        const jwt = mod.createVapidJwt('https://web.push.apple.com/abc');
        const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
        const saved = JSON.parse(fs.readFileSync(path.join(process.env.DATA_DIR, 'vapid.json'), 'utf8'));
        console.log(JSON.stringify({ pub: mod.getVapidPublicKey(), sub: claims.sub, savedSub: saved.subject }));
      `;
      const out = execFileSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', probeScript], {
        cwd: process.cwd(),
        env: { ...process.env, DATA_DIR: legacyDir, NODE_ENV: 'test', VAPID_SUBJECT: '' },
        encoding: 'utf8',
      });
      const parsed = JSON.parse(out.trim().split('\n').pop());
      assert.equal(parsed.pub, origPub);
      assert.equal(pushMod.isValidVapidSubject(parsed.sub), true);
      assert.equal(parsed.savedSub, parsed.sub);
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });

  test('push/test reports 403 reason, handles unreachable endpoints without 500, prunes 410, and exposes endpoint hashes safely', async () => {
    const loginRes = await api('/api/parent/auth/login-pin', {
      method: 'POST',
      body: { pin: '1234', actor_name: '아빠' },
    });
    assert.equal(loginRes.status, 200);
    const parentCookie = loginRes.headers.get('set-cookie').split(';')[0];
    const overviewInit = await api('/api/parent/overview', { cookie: parentCookie });
    assert.equal(overviewInit.status, 200);
    const jiwoo = overviewInit.json.children[0].child;

    const mockServer = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url === '/apple-403') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ reason: 'BadJwtToken' }));
        } else if (req.url === '/gone-410') {
          res.writeHead(410);
          res.end();
        } else {
          res.writeHead(201);
          res.end();
        }
      });
    });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = mockServer.address().port;

    // Reserve an unbound port for connection-refused network error check
    const closedSrv = http.createServer();
    await new Promise((resolve) => closedSrv.listen(0, '127.0.0.1', resolve));
    const deadPort = closedSrv.address().port;
    await new Promise((resolve) => closedSrv.close(resolve));

    const makeSub = (urlPath, customPort = port) => {
      const ua = crypto.createECDH('prime256v1');
      ua.generateKeys();
      return {
        endpoint: `http://127.0.0.1:${customPort}${urlPath}`,
        keys: {
          p256dh: ua.getPublicKey().toString('base64url'),
          auth: crypto.randomBytes(16).toString('base64url'),
        },
      };
    };

    try {
      dbMod.db.prepare('DELETE FROM push_subscriptions').run();

      const badEp = makeSub('/apple-403');
      await api('/api/parent/push/subscribe', {
        method: 'POST',
        cookie: parentCookie,
        body: { actor_label: '엄마 (iPhone)', subscription: badEp },
      });

      const ov = await api('/api/parent/overview', { cookie: parentCookie });
      assert.equal(ov.json.push_devices.length, 1);
      assert.equal(ov.json.push_devices[0].endpoint, undefined);
      const expectedHash = crypto.createHash('sha256').update(badEp.endpoint).digest('hex').slice(0, 16);
      assert.equal(ov.json.push_devices[0].endpoint_hash, expectedHash);

      // 403 BadJwtToken -> ok: false, delivered_count: 0, failed_count: 1, keeps subscription
      const failTest = await api('/api/parent/push/test', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'parent' },
      });
      assert.equal(failTest.status, 200);
      assert.equal(failTest.json.ok, false);
      assert.equal(failTest.json.delivered_count, 0);
      assert.equal(failTest.json.failed_count, 1);
      assert.equal(failTest.json.results[0].status, 403);
      assert.equal(failTest.json.results[0].error, 'BadJwtToken');
      assert.equal(dbMod.db.prepare('SELECT COUNT(*) AS cnt FROM push_subscriptions').get().cnt, 1);

      // Network error (connection refused) -> no 500 crash, returns status 0 failure cleanly
      await api('/api/parent/push/subscribe', {
        method: 'POST',
        cookie: parentCookie,
        body: { actor_label: '죽은엔드포인트', subscription: makeSub('/dead', deadPort) },
      });
      const netTest = await api('/api/parent/push/test', {
        method: 'POST',
        cookie: parentCookie,
        body: { target: 'parent' },
      });
      assert.equal(netTest.status, 200);
      assert.equal(netTest.json.ok, false);
      assert.equal(netTest.json.failed_count, 2);
      assert.ok(netTest.json.results.some((r) => r.status === 0 && r.error));

      // Child endpoint hash + 410 auto-pruning in /api/child/:token/push/test
      const goneSub = makeSub('/gone-410');
      await api(`/api/child/${jiwoo.access_token}/push/subscribe`, {
        method: 'POST',
        body: { subscription: goneSub },
      });
      const childState = await api(`/api/child/${jiwoo.access_token}/state`);
      assert.deepEqual(childState.json.push_endpoint_hashes, [
        crypto.createHash('sha256').update(goneSub.endpoint).digest('hex').slice(0, 16),
      ]);
      const childGoneRes = await api(`/api/child/${jiwoo.access_token}/push/test`, {
        method: 'POST',
        body: {},
      });
      assert.equal(childGoneRes.status, 200);
      assert.equal(childGoneRes.json.ok, false);
      assert.equal(childGoneRes.json.pruned_count, 1);

      const childStateAfter = await api(`/api/child/${jiwoo.access_token}/state`);
      assert.deepEqual(childStateAfter.json.push_endpoint_hashes, []);

      // Verify frontend feedback formatter
      const apiJs = await import('../src/utils/api.js');
      assert.equal(typeof apiJs.listenForPushDiag, 'function');
      assert.equal(typeof apiJs.sendLocalTestNotification, 'function');
      const zeroFeedback = apiJs.summarizePushTestFeedback(failTest.json);
      assert.equal(zeroFeedback.isError, true);
      assert.ok(zeroFeedback.message.includes('Apple JWT'));
      const okFeedback = apiJs.summarizePushTestFeedback(
        {
          count: 1,
          delivered_count: 1,
          failed_count: 0,
          results: [{ ok: true, status: 201 }],
        },
        '테스트 성공'
      );
      assert.equal(okFeedback.isError, false);
      assert.equal(okFeedback.message, '테스트 성공');
    } finally {
      dbMod.db.prepare('DELETE FROM push_subscriptions').run();
      mockServer.closeAllConnections?.();
      await new Promise((resolve) => mockServer.close(resolve));
    }
  });

  test('service worker emits KTM_PUSH_DIAG telemetry and falls back on showNotification option failure', async () => {
    const swCode = fs.readFileSync(path.join(process.cwd(), 'public', 'sw.js'), 'utf8');
    const listeners = {};
    const shownCalls = [];
    const clientMessages = [];
    let failFirst = false;

    const sandbox = {
      URL,
      Date,
      Number,
      String,
      Boolean,
      location: { origin: 'http://localhost' },
      caches: { open: async () => ({ addAll: async () => {} }), keys: async () => [] },
      addEventListener: (type, fn) => {
        listeners[type] = fn;
      },
      skipWaiting: () => {},
      clients: {
        claim: () => Promise.resolve(),
        matchAll: async () => [
          {
            postMessage: (msg) => clientMessages.push(msg),
          },
        ],
      },
      registration: {
        showNotification: async (title, opts) => {
          shownCalls.push({ title, opts });
          if (failFirst) {
            failFirst = false;
            throw new TypeError('invalid icon/options');
          }
        },
        getNotifications: async () => shownCalls,
      },
    };
    sandbox.self = sandbox;
    vm.runInNewContext(swCode, sandbox);
    assert.equal(typeof listeners.push, 'function');

    let waitPromise = null;
    listeners.push({
      data: {
        json: () => ({ title: '테스트', body: '본문', tag: 'tag-1', url: '/t/abc' }),
        text: () => '',
      },
      waitUntil: (p) => {
        waitPromise = p;
      },
    });
    await waitPromise;
    assert.equal(shownCalls.length, 1);
    assert.equal(shownCalls[0].opts.tag, 'tag-1');
    assert.ok(clientMessages.some((m) => m.type === 'KTM_PUSH_DIAG' && m.phase === 'received'));
    const shownMsg = clientMessages.find((m) => m.type === 'KTM_PUSH_DIAG' && m.phase === 'shown');
    assert.ok(shownMsg);
    assert.equal(shownMsg.ok, true);
    assert.equal(shownMsg.fallbackUsed, false);
    assert.equal(shownMsg.activeCount, 1);

    // Simulate ROM rejecting rich options -> SW retries minimal showNotification
    failFirst = true;
    clientMessages.length = 0;
    listeners.push({
      data: {
        json: () => ({ title: '폴백 테스트', body: '최소 옵션', tag: '', url: '/t/abc' }),
        text: () => '',
      },
      waitUntil: (p) => {
        waitPromise = p;
      },
    });
    await waitPromise;
    assert.equal(shownCalls.length, 3);
    const fbDiag = clientMessages.find((m) => m.type === 'KTM_PUSH_DIAG' && m.phase === 'shown');
    assert.ok(fbDiag);
    assert.equal(fbDiag.fallbackUsed, true);
  });

  test('supports 6 distinct design styles (including Smoked Broth and Warm Clay), Korean + Google Fonts, liquid color, 1↔6-week calendar helpers, and SVG dot-matrix clocks', async () => {
    const themeJs = await import('../src/utils/theme.js');
    const dotJs = await import('../src/utils/dotMatrix.js');
    const wcalJs = await import('../src/views/weeklyCalendar.js');

    assert.deepEqual(
      themeJs.DESIGN_STYLES.map((s) => s.id),
      ['liquid', 'puck', 'pop', 'dot', 'broth', 'clay']
    );
    assert.equal(themeJs.normalizeDesignStyle('linear'), 'puck');
    assert.equal(themeJs.normalizeDesignStyle('fintech'), 'pop');
    assert.equal(themeJs.normalizeDesignStyle('liquid'), 'liquid');
    assert.equal(themeJs.normalizeDesignStyle('dot'), 'dot');
    assert.equal(themeJs.normalizeDesignStyle('broth'), 'broth');
    assert.equal(themeJs.normalizeDesignStyle('clay'), 'clay');
    assert.equal(themeJs.normalizeDesignStyle('unknown-style'), 'liquid');

    assert.equal(themeJs.getThemeColorMetaValue('liquid', 'light'), '#dce9fc');
    assert.equal(themeJs.getThemeColorMetaValue('liquid', 'dark'), '#070b15');
    assert.equal(themeJs.getThemeColorMetaValue('puck', 'light'), '#e4e7ec');
    assert.equal(themeJs.getThemeColorMetaValue('pop', 'light'), '#fffbeb');
    assert.equal(themeJs.getThemeColorMetaValue('dot', 'light'), '#faf2e0');
    assert.equal(themeJs.getThemeColorMetaValue('dot', 'dark'), '#171412');
    assert.equal(themeJs.getThemeColorMetaValue('broth', 'light'), '#ede5da');
    assert.equal(themeJs.getThemeColorMetaValue('broth', 'dark'), '#120f0d');
    assert.equal(themeJs.getThemeColorMetaValue('clay', 'light'), '#dedede');
    assert.equal(themeJs.getThemeColorMetaValue('clay', 'dark'), '#1e1f1e');

    const pickerHtml = themeJs.renderDesignStylePicker('dot');
    assert.ok(pickerHtml.includes('data-val="liquid"'));
    assert.ok(pickerHtml.includes('data-val="puck"'));
    assert.ok(pickerHtml.includes('data-val="pop"'));
    assert.ok(pickerHtml.includes('data-val="broth"'));
    assert.ok(pickerHtml.includes('data-val="clay"'));
    assert.ok(pickerHtml.includes('style-option-card is-preview-dot active'));

    // Name-only Korean preset font picker + Google Fonts parser & input box
    assert.deepEqual(
      themeJs.KOREAN_FONTS.map((f) => f.id),
      ['pretendard', 'wanted', 'suite', 'nanumneo', 'gmarket']
    );
    assert.equal(themeJs.parseGoogleFontFamilyInput('gowun dodum'), 'Gowun Dodum');
    assert.equal(themeJs.parseGoogleFontFamilyInput('noto sans kr'), 'Noto Sans KR');
    assert.equal(themeJs.parseGoogleFontFamilyInput('고운돋움'), 'Gowun Dodum');
    assert.equal(themeJs.parseGoogleFontFamilyInput('주아'), 'Jua');
    assert.equal(
      themeJs.parseGoogleFontFamilyInput(
        'https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+KR:wght@400;700&display=swap'
      ),
      'IBM Plex Sans KR'
    );

    const fontPickerHtml = themeJs.renderFontFamilyPicker('wanted', '');
    assert.ok(fontPickerHtml.includes('class="font-name-btn active"'));
    assert.ok(fontPickerHtml.includes('data-val="wanted"'));
    assert.ok(!fontPickerHtml.includes('font-option-sample'));
    assert.ok(fontPickerHtml.includes('data-google-font-input="true"'));
    assert.ok(fontPickerHtml.includes('data-action="apply-google-font"'));

    const googleActiveHtml = themeJs.renderFontFamilyPicker('google', '고운돋움');
    assert.ok(googleActiveHtml.includes('google-font-box is-active'));
    assert.ok(googleActiveHtml.includes('구글 폰트 적용 중: <strong>Gowun Dodum</strong>'));

    // Smoked Broth liquid water color helpers & picker
    assert.equal(themeJs.normalizeLiquidColor('water'), '#38bdf8');
    assert.equal(themeJs.normalizeLiquidColor('#10B981'), '#10b981');
    assert.equal(themeJs.normalizeLiquidColor('invalid-color'), '#f59e0b');
    const liquidPickerHtml = themeJs.renderBrothLiquidColorPicker('#38bdf8');
    assert.ok(liquidPickerHtml.includes('data-liquid-input="true"'));
    assert.ok(liquidPickerHtml.includes('data-action="set-liquid-color"'));
    assert.ok(liquidPickerHtml.includes('오션 워터'));

    // Mon–Sun 1-week <-> 6-week calendar calculations & date status color classes
    assert.equal(wcalJs.getMondayWeekStart('2026-12-27'), '2026-12-21'); // Sunday -> Monday of that week
    assert.equal(wcalJs.getMondayWeekStart('2026-12-21'), '2026-12-21');
    const grid6 = wcalJs.buildMonthGrid6Weeks('2026-12-27');
    assert.equal(grid6.rows.length, 6);
    assert.equal(grid6.rows[0].length, 7);
    assert.equal(grid6.gridStart, '2026-11-30');
    assert.equal(grid6.gridEnd, '2027-01-10');
    assert.equal(wcalJs.formatRelativeDayKo('2026-12-27', '2026-12-27'), '오늘');
    assert.equal(wcalJs.formatRelativeDayKo('2026-12-28', '2026-12-27'), '내일');
    assert.equal(wcalJs.formatRelativeDayKo('2026-12-26', '2026-12-27'), '어제');
    assert.equal(wcalJs.resolveCalendarDayColorClass({ achieved_count: 2, missed_count: 0, settled_count: 0, total_count: 2 }), 'state-ok');
    assert.equal(wcalJs.resolveCalendarDayColorClass({ achieved_count: 0, missed_count: 1, settled_count: 0, total_count: 1 }), 'state-miss');
    assert.equal(wcalJs.resolveCalendarDayColorClass({ achieved_count: 1, missed_count: 1, settled_count: 0, total_count: 2 }), 'state-mixed');
    assert.equal(wcalJs.resolveCalendarDayColorClass({ achieved_count: 2, missed_count: 0, settled_count: 2, total_count: 2 }), 'state-settled');

    // Custom accent color picker + contrast ink + palette derivation
    assert.equal(themeJs.normalizeAccentColor('#2563EB'), 'cobalt');
    assert.equal(themeJs.normalizeAccentColor('#9333EA'), '#9333ea');
    assert.equal(themeJs.normalizeAccentColor('#abc'), '#aabbcc');
    assert.equal(themeJs.normalizeAccentColor('invalid'), 'cobalt');
    assert.equal(themeJs.resolveAccentHex('mint'), '#0d9488');
    assert.equal(themeJs.getAccentDisplayMeta('#9333ea').label, '바이올렛 퍼플');
    assert.equal(themeJs.getAccentDisplayMeta('#123456').label, '사용자 지정 색상');

    const brightTokens = themeJs.computeAccentTokens('#fde047', 'light');
    assert.equal(brightTokens['--accent-ink'], '#0f172a');
    const darkNavyTokens = themeJs.computeAccentTokens('#1e3a8a', 'dark');
    assert.equal(darkNavyTokens['--accent-ink'], '#ffffff');
    assert.notEqual(darkNavyTokens['--accent'], '#1e3a8a');

    const accentPickerHtml = themeJs.renderAccentColorPicker('#9333ea');
    assert.ok(accentPickerHtml.includes('type="color"'));
    assert.ok(accentPickerHtml.includes('data-accent-input="true"'));
    assert.ok(accentPickerHtml.includes('value="#9333ea"'));
    assert.ok(accentPickerHtml.includes('accent-swatch-chip active'));

    // Safe sanitization + crisp SVG circle matrix
    assert.equal(dotJs.sanitizeDotClockText('42:15'), '42:15');
    assert.equal(dotJs.sanitizeDotClockText('<script>12'), '::::::::12');
    const svgHtml = dotJs.renderDotClockMarkup('42:15', {
      size: 'lg',
      liveAttr: 'data-live-dot="weekly-remaining-clock"',
    });
    assert.ok(svgHtml.includes('data-live-dot="weekly-remaining-clock"'));
    assert.ok(svgHtml.includes('data-dot-val="42:15"'));
    assert.ok(svgHtml.includes('dot-clock-svg dot-clock-lg'));
    assert.ok(svgHtml.includes('dot-px-on'));
    assert.ok(svgHtml.includes('dot-px-accent'));
    assert.ok(svgHtml.includes('dot-px-off'));

    const readmeMd = fs.readFileSync(path.join(process.cwd(), 'README_SYNOLOGY.md'), 'utf8');
    const jiwooSec = readmeMd.split('# 3) 지우 핸드폰')[1].split('# 4) 준우 핸드폰')[0];
    const junwooSec = readmeMd.split('# 4) 준우 핸드폰')[1].split('# 5) 아이패드')[0];
    const momSec = readmeMd.split('# 2) 엄마')[1].split('# 3) 지우 핸드폰')[0];
    const ipadSec = readmeMd.split('# 5) 아이패드')[1].split('# 6) 안드로이드 패드')[0];
    assert.ok(jiwooSec.includes('critical: 1') && !jiwooSec.includes('is_urgent'));
    assert.ok(junwooSec.includes('critical: 1') && !junwooSec.includes('is_urgent'));
    assert.ok(momSec.includes('notify.mobile_app_eun_hoe_limyi_iphone'));
    assert.ok(momSec.includes('is_urgent and notify_mom'));
    assert.ok(ipadSec.includes('is_urgent and notify_ipad'));

    const parentViewJs = fs.readFileSync(path.join(process.cwd(), 'src', 'views', 'parentView.js'), 'utf8');
    assert.ok(parentViewJs.includes('class="card card-carryover"'));
    assert.ok(!parentViewJs.includes('#f8fbff') && !parentViewJs.includes('#1e3a8a'));

    const appCss = fs.readFileSync(path.join(process.cwd(), 'src', 'styles', 'app.css'), 'utf8');
    assert.ok(appCss.includes(":root[data-style='liquid'][data-theme='dark'] .rb-switch[aria-checked='true']"));
    assert.ok(appCss.includes(":root[data-style='pop'] .rb-switch[aria-checked='true']"));
    assert.ok(appCss.includes(".rb-checkbox-switch:checked"));
    assert.ok(appCss.includes(":root[data-style='puck'][data-theme='dark'] .card-carryover"));
    assert.ok(appCss.includes(":root[data-style='liquid'][data-theme='dark'] .card-carryover"));
    assert.ok(appCss.includes(":root[data-style='dot'][data-theme='dark'] .card"));
    assert.ok(appCss.includes(":root[data-style='dot'] .btn-primary:active:not(:disabled)"));
    assert.ok(appCss.includes(":root[data-style='dot'] .chip.active"));
    assert.ok(appCss.includes("var(--dot-bezel-inset)"));
    assert.ok(appCss.includes("var(--dot-puck-shadow)"));
    assert.ok(appCss.includes(":root[data-style='broth']"));
    assert.ok(appCss.includes(":root[data-style='clay']"));
    assert.ok(appCss.includes(":root[data-style='clay'] .dock-center-fab"));
    assert.ok(appCss.includes(":root[data-font='google']"));
    assert.ok(appCss.includes('.records-card-foot'));
    assert.ok(appCss.includes('.praise-ledger-head'));
    assert.ok(appCss.includes('.dock-legend-collapse'));
    assert.ok(appCss.includes('padding: 13px 16px;'));
    assert.ok(appCss.includes('touch-action: manipulation;'));

    assert.ok(parentViewJs.includes('우리 아이 약속 수첩 (부모)'));
    assert.ok(parentViewJs.includes('/api/parent/records/calendar'));
    assert.ok(parentViewJs.includes('지난주 총 사용'));
    assert.ok(parentViewJs.includes('toggle-praise-legend'));

    const versionJson = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'version.json'), 'utf8'));
    const pkgJson = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
    const releaseParts = String(versionJson.version || '').replace(/^v/, '').split('.');
    const assetVer = Number(versionJson.asset_version);
    assert.ok(releaseParts.length >= 1 && releaseParts.every((p) => /^\d+$/.test(p)));
    assert.ok(Number.isInteger(assetVer) && assetVer >= 39);
    assert.equal(versionJson.version, 'v1.9.10');
    const expectedPkg = [releaseParts[0], releaseParts[1] || '0', releaseParts[2] || '0'].join('.');
    assert.equal(pkgJson.version, expectedPkg);
    assert.ok(appCss.includes('color-scheme: dark;'));
    assert.ok(appCss.includes('select option'));
    assert.ok(appCss.includes('background-color: #10182a;'));

    const indexHtml = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
    const swCode = fs.readFileSync(path.join(process.cwd(), 'public', 'sw.js'), 'utf8');
    assert.ok(indexHtml.includes(`/src/styles/app.css?v=${assetVer}`));
    assert.ok(indexHtml.includes(`/src/main.js?v=${assetVer}`));
    assert.ok(indexHtml.includes("st !== 'clay'"));
    assert.ok(swCode.includes(`ktm-assets-v${assetVer}`));
    assert.ok(parentViewJs.includes('renderVersionPill'));
    assert.ok(parentViewJs.includes('check-app-version'));

    const childViewJs = fs.readFileSync(path.join(process.cwd(), 'src', 'views', 'childView.js'), 'utf8');
    const tabletViewJs = fs.readFileSync(path.join(process.cwd(), 'src', 'views', 'tabletView.js'), 'utf8');
    const parentPraiseJs = fs.readFileSync(path.join(process.cwd(), 'src', 'views', 'parentPraiseView.js'), 'utf8');
    const childPraiseJs = fs.readFileSync(path.join(process.cwd(), 'src', 'views', 'childPraiseView.js'), 'utf8');
    const praiseUtilsJs = fs.readFileSync(path.join(process.cwd(), 'src', 'views', 'praiseUtils.js'), 'utf8');
    assert.ok(childViewJs.includes('renderVersionPill'));
    assert.ok(tabletViewJs.includes('renderVersionPill'));
    assert.ok(childPraiseJs.includes('is-slim-card'));
    assert.ok(childPraiseJs.includes('praise-item-meta-line'));
    assert.ok(childPraiseJs.includes('praise-item-title-line'));
    assert.ok(appCss.includes('.card.praise-item-card.is-slim-card'));
    assert.ok(parentViewJs.includes('rec-wcal-kpi-wrap'));
    assert.ok(parentViewJs.includes('rec-mobile-card-list'));
    assert.ok(appCss.includes('.rec-mobile-card-list'));
    assert.ok(parentViewJs.includes('6가지 중 선택'));
    assert.ok(childViewJs.includes('6가지 중 선택'));
    assert.ok(tabletViewJs.includes('6가지 중 선택'));
    assert.ok(parentPraiseJs.includes('praise-hist-row'));
    assert.ok(appCss.includes('.praise-parent-day-row.praise-hist-row'));
    assert.ok(parentPraiseJs.includes('praise-sum-mode-bar'));
    assert.ok(appCss.includes('.praise-sum-mode-bar'));
    assert.ok(praiseUtilsJs.includes('DIFF_FIELD_LABELS'));
    assert.ok(praiseUtilsJs.includes('HIDDEN_DIFF_FIELDS'));
    assert.ok(praiseUtilsJs.includes('renderAuditSummary'));
    assert.ok(parentPraiseJs.includes('renderAuditSummary'));
    assert.ok(praiseUtilsJs.includes('formatCycleLabel'));
    assert.ok(parentPraiseJs.includes('pp-item-target'));
    assert.ok(childPraiseJs.includes('cp-req-target'));
    assert.ok(parentPraiseJs.includes('pp-exec-settle'));
    assert.ok(parentPraiseJs.includes('praise-settle-group'));
    assert.ok(!parentPraiseJs.includes('자동승인·정산요청'));
    assert.ok(appCss.includes('.praise-inbox-grid > .card'));
    assert.ok(appCss.includes('.praise-card-grid > .card'));
    assert.ok(parentPraiseJs.includes('pp-undo-settle'));
    assert.ok(parentPraiseJs.includes('pp-unsettle-entry'));
    assert.ok(appCss.includes('.praise-settle-group'));
    assert.ok(!parentPraiseJs.includes('praise-cancel-mini'));
    assert.ok(parentPraiseJs.includes('praise-inline-del'));
    assert.ok(appCss.includes('.praise-inline-del'));
    assert.ok(!parentPraiseJs.includes('renderReminderBar'));
    assert.ok(!parentPraiseJs.includes('pp-toggle-remind'));
    assert.ok(parentViewJs.includes('toggle-praise-remind'));
    assert.ok(parentViewJs.includes('save-praise-remind'));
    assert.ok(parentViewJs.includes('praise-remind-quiet-start'));

    // Tab & submenu localStorage persistence across reloads
    assert.ok(parentViewJs.includes('ktm_parent_app_mode'));
    assert.ok(parentViewJs.includes('ktm_parent_timer_tab'));
    assert.ok(parentViewJs.includes('ktm_parent_records_mode'));
    assert.ok(parentViewJs.includes("saveNavPref('ktm_settings_subtab'"));
    assert.ok(parentPraiseJs.includes('ktm_parent_praise_subtab'));
    assert.ok(parentPraiseJs.includes('ktm_parent_praise_inbox_mode'));
    assert.ok(parentPraiseJs.includes('ktm_parent_praise_history_mode'));
    assert.ok(childViewJs.includes('ktm_child_app_mode_'));
    assert.ok(childViewJs.includes('ktm_child_timer_tab_'));
    assert.ok(childViewJs.includes('ktm_child_praise_section_'));
    assert.ok(tabletViewJs.includes('ktm_tablet_app_mode_'));
    assert.ok(tabletViewJs.includes('ktm_tablet_timer_tab_'));
    assert.ok(tabletViewJs.includes('ktm_tablet_praise_section_'));
    assert.ok(childPraiseJs.includes('sectionStorageKey'));
    assert.ok(parentPraiseJs.includes('persistentXlsxInput'));

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.version, versionJson.version);
    assert.ok(healthJson.display_version.includes(versionJson.version));

    const parentHtmlRes = await fetch(`${baseUrl}/parent`);
    assert.equal(parentHtmlRes.status, 200);
    const parentHtml = await parentHtmlRes.text();
    assert.ok(parentHtml.includes(`"version":"${versionJson.version}"`));
  });
});

describe('Time Management audit regressions (holiday_date, praise breakdown, sub-minute guard, actor exclusion)', () => {
  test('calendar records bucket future holidays by holiday_date instead of created_at and protect praise adjustments', async () => {
    const loginRes = await api('/api/parent/auth/login-pin', {
      method: 'POST',
      body: { pin: '1234', actor_name: '아빠' },
    });
    assert.equal(loginRes.status, 200);
    const rawCookie = loginRes.headers.get('set-cookie');
    const cookie = rawCookie.split(';')[0];

    const children = dbMod.getAllChildren();
    const child = children[0];

    // Insert a holiday whose created_at is in 2026-12 while holiday_date is 2027-03-01
    const decCreatedAt = Date.parse('2026-12-30T15:00:00+09:00');
    const futureHolidayDate = '2027-03-01';
    const holInfo = dbMod.db
      .prepare(
        `INSERT INTO holidays (child_id, week_start, holiday_date, title, bonus_minutes, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, '아빠', ?)`
      )
      .run(child.id, timeMod.getWeekStart(futureHolidayDate), futureHolidayDate, '삼일절', 60, decCreatedAt);

    try {
      const calRes = await api(`/api/parent/records/calendar?from=2027-03-01&to=2027-03-07&child_id=${child.id}`, {
        cookie,
      });
      assert.equal(calRes.status, 200);
      assert.equal(calRes.json.holidays.length, 1);
      assert.equal(calRes.json.holidays[0].holiday_date, futureHolidayDate);
      const dayBucket = calRes.json.days.find((d) => d.check_date === futureHolidayDate);
      assert.ok(dayBucket, 'Holiday should be bucketed on holiday_date 2027-03-01');
      assert.equal(dayBucket.adjust_count, 1);
    } finally {
      dbMod.db.prepare('DELETE FROM holidays WHERE id = ?').run(holInfo.lastInsertRowid);
    }

    // Praise vs manual adjustment breakdown & deletion protection
    const nowWeek = timeMod.getWeekStart(Date.now());
    dbMod.ensureWeekLedger(child.id, nowWeek, Date.now());
    const praiseAdjInfo = dbMod.db
      .prepare(
        `INSERT INTO adjustments (child_id, week_start, delta_minutes, reason, kind, created_by, created_at)
         VALUES (?, ?, 15, '칭찬 정산 테스트', 'praise', '엄마', ?)`
      )
      .run(child.id, nowWeek, Date.now());
    const manualAdjInfo = dbMod.db
      .prepare(
        `INSERT INTO adjustments (child_id, week_start, delta_minutes, reason, kind, created_by, created_at)
         VALUES (?, ?, -10, '수동 차감 테스트', 'manual', '아빠', ?)`
      )
      .run(child.id, nowWeek, Date.now());

    try {
      const snap = dbMod.computeChildSnapshot(child.id, Date.now());
      assert.ok(typeof snap.week.praise_adjustment_minutes === 'number');
      assert.ok(typeof snap.week.manual_only_minutes === 'number');
      assert.equal(
        snap.week.manual_only_minutes + snap.week.praise_adjustment_minutes,
        snap.week.manual_adjustment_minutes
      );

      // Deleting praise adjustment via API must be blocked with 400
      const delPraiseRes = await api(`/api/parent/adjustments/${praiseAdjInfo.lastInsertRowid}`, {
        method: 'DELETE',
        cookie,
      });
      assert.equal(delPraiseRes.status, 400);

      // Deleting manual adjustment via API succeeds
      const delManualRes = await api(`/api/parent/adjustments/${manualAdjInfo.lastInsertRowid}`, {
        method: 'DELETE',
        cookie,
      });
      assert.equal(delManualRes.status, 200);
    } finally {
      dbMod.db.prepare('DELETE FROM adjustments WHERE id IN (?, ?)').run(
        praiseAdjInfo.lastInsertRowid,
        manualAdjInfo.lastInsertRowid
      );
    }
  });

  test('blocks starting a 1-minute session when remaining weekly time is between 1 and 59 seconds', async () => {
    const child = dbMod.getAllChildren()[1];
    const origWeekday = child.weekday_allowed;
    const now = Date.now();
    const weekStart = timeMod.getWeekStart(now);
    const ledger = dbMod.ensureWeekLedger(child.id, weekStart, now);
    const beforeSnap = dbMod.computeChildSnapshot(child.id, now);
    // Leave exactly 30 seconds remaining by inserting a completed dummy session
    const consumeSec = beforeSnap.week.remaining_seconds - 30;
    let dummySessionId = null;

    try {
      dbMod.db.prepare('UPDATE children SET weekday_allowed = 1 WHERE id = ?').run(child.id);
      if (consumeSec > 0) {
        const ins = dbMod.db
          .prepare(
            `INSERT INTO sessions (child_id, week_start, category, planned_minutes, planned_detail, started_at, planned_end_at, ended_at, duration_seconds, status)
             VALUES (?, ?, 'game', 1, '잔여 30초 테스트', ?, ?, ?, ?, 'completed')`
          )
          .run(child.id, weekStart, now - 120000, now - 60000, now - 60000, consumeSec);
        dummySessionId = ins.lastInsertRowid;
      }

      const subMinSnap = dbMod.computeChildSnapshot(child.id, now);
      assert.equal(subMinSnap.week.remaining_seconds, 30);
      assert.equal(subMinSnap.availability.can_start, false);
      assert.ok(String(subMinSnap.availability.block_reason || '').includes('1분 미만'));

      const freshChild = dbMod.getChildById(child.id);
      const startRes = await api(`/api/child/${freshChild.access_token}/sessions/start`, {
        method: 'POST',
        body: { category: 'game', planned_minutes: 1, planned_detail: '1분 시작 시도' },
      });
      assert.equal(startRes.status, 403);
    } finally {
      if (dummySessionId) {
        dbMod.db.prepare('DELETE FROM sessions WHERE id = ?').run(dummySessionId);
      }
      dbMod.db.prepare('UPDATE children SET weekday_allowed = ? WHERE id = ?').run(origWeekday, child.id);
      void ledger;
    }
  });

  test('parent manual adjustment alert excludes acting parent subscription while notifying other parent', async () => {
    const deliveredActors = [];
    const mockPushServer = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        deliveredActors.push(req.url);
        res.writeHead(201);
        res.end();
      });
    });
    await new Promise((resolve) => mockPushServer.listen(0, '127.0.0.1', resolve));
    const port = mockPushServer.address().port;

    const makeSub = (actorName, pathUrl) => {
      const ua = crypto.createECDH('prime256v1');
      ua.generateKeys();
      return dbMod.db
        .prepare(
          `INSERT INTO push_subscriptions (role, child_id, actor_name, actor_label, endpoint, p256dh, auth, user_agent, created_at, last_used_at)
           VALUES ('parent', NULL, ?, ?, ?, ?, ?, 'test', ?, ?)`
        )
        .run(
          actorName,
          `${actorName} 폰`,
          `http://127.0.0.1:${port}${pathUrl}`,
          ua.getPublicKey().toString('base64url'),
          crypto.randomBytes(16).toString('base64url'),
          Date.now(),
          Date.now()
        ).lastInsertRowid;
    };

    const dadSubId = makeSub('아빠', '/dad-push');
    const momSubId = makeSub('엄마', '/mom-push');

    try {
      const loginRes = await api('/api/parent/auth/login-pin', {
        method: 'POST',
        body: { pin: '1234', actor_name: '아빠' },
      });
      const cookie = loginRes.headers.get('set-cookie').split(';')[0];
      const child = dbMod.getAllChildren()[0];

      const adjRes = await api('/api/parent/adjustments', {
        method: 'POST',
        cookie,
        body: { child_id: child.id, delta_minutes: 10, reason: '본인 알림 제외 검증' },
      });
      assert.equal(adjRes.status, 201);
      assert.ok(!deliveredActors.includes('/dad-push'), 'Acting parent (아빠) should not receive self-push');
      assert.ok(deliveredActors.includes('/mom-push'), 'Other parent (엄마) should receive push');

      // Clean up the inserted manual adjustment
      dbMod.db.prepare("DELETE FROM adjustments WHERE child_id = ? AND reason = '본인 알림 제외 검증'").run(child.id);
    } finally {
      dbMod.db.prepare('DELETE FROM push_subscriptions WHERE id IN (?, ?)').run(dadSubId, momSubId);
      await new Promise((resolve) => mockPushServer.close(resolve));
    }
  });
});

describe('Korean public holidays auto-unlock & 0-minute rest-day registration', () => {
  test('public holidays unlock weekday usage automatically without extra minutes, and 0-minute rest days are accepted', async () => {
    const krMod = await import('../server/krHolidays.js');
    const prev = process.env.KTM_AUTO_PUBLIC_HOLIDAYS;
    process.env.KTM_AUTO_PUBLIC_HOLIDAYS = '1';
    try {
      const kids = dbMod.getAllChildren();
      const kid = kids[0];
      // Earlier tests register a manual holiday on the real 'today' (e.g. 2027-01-02 in the same week as 2027-01-01); isolate the fixed dates/week used here
      dbMod.db.prepare("DELETE FROM holidays WHERE holiday_date IN ('2027-01-01', '2027-02-09', '2027-01-05', '2027-01-06') OR week_start = '2026-12-28'").run();

      assert.equal(krMod.getKrPublicHoliday('2027-01-01'), '신정');
      assert.equal(krMod.getKrPublicHoliday('2027-02-09'), '대체공휴일(설날)');
      assert.equal(krMod.getKrPublicHoliday('2026-07-17'), '제헌절');
      assert.equal(krMod.getKrPublicHoliday('2027-01-04'), null);

      // 2027-01-01 (Fri, 신정): unlocked automatically, title exposed, no bonus minutes added
      const newYear = dbMod.computeChildSnapshot(kid.id, Date.parse('2027-01-01T10:00:00+09:00'));
      assert.equal(newYear.availability.is_weekend, false);
      assert.equal(newYear.availability.is_holiday_today, true);
      assert.equal(newYear.availability.today_public_holiday, '신정');
      assert.equal(newYear.availability.today_holiday_title, '신정');
      assert.equal(newYear.week.holiday_bonus_minutes, 0);
      assert.ok(newYear.public_holidays.some((h) => h.holiday_date === '2027-01-01' && h.title === '신정'));
      assert.notEqual(newYear.availability.block_reason, '평일에는 사용할 수 없어요 (주말 · 공휴일에만 시작 가능)');

      // 2027-02-09 (Tue, 설날 대체공휴일) also unlocked; 2027-01-05 (Tue, normal) stays locked
      const subHoliday = dbMod.computeChildSnapshot(kid.id, Date.parse('2027-02-09T10:00:00+09:00'));
      assert.equal(subHoliday.availability.is_holiday_today, true);
      const normalTue = dbMod.computeChildSnapshot(kid.id, Date.parse('2027-01-05T10:00:00+09:00'));
      assert.equal(normalTue.availability.is_holiday_today, false);
      if (!normalTue.availability.weekday_allowed) assert.equal(normalTue.availability.can_start, false);

      // Praise settlement window: holiday early-open follows public holidays too (Fri 신정 10:00 < default 17:00 open)
      const praiseMod = await import('../server/praise.js');
      const win = praiseMod.getSettlementWindowStatus(kid.id, Date.parse('2027-01-01T10:00:00+09:00'));
      assert.equal(win.allowed, true);
      assert.equal(win.is_holiday_early_open, true);
      assert.ok(win.label.includes('신정'));

      // Env switch OFF disables auto recognition
      process.env.KTM_AUTO_PUBLIC_HOLIDAYS = '0';
      const off = dbMod.computeChildSnapshot(kid.id, Date.parse('2027-01-01T10:00:00+09:00'));
      assert.equal(off.availability.is_holiday_today, false);
      process.env.KTM_AUTO_PUBLIC_HOLIDAYS = '1';

      // B) Rest day with 0 extra minutes is accepted; negatives rejected
      const loginRes = await api('/api/parent/auth/login-pin', {
        method: 'POST',
        body: { pin: '1234', actor_name: '아빠' },
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get('set-cookie').split(';')[0];
      const bad = await api('/api/parent/holidays', {
        method: 'POST',
        cookie,
        body: { child_ids: [kid.id], holiday_date: '2027-01-06', title: '음수', bonus_minutes: -5 },
      });
      assert.equal(bad.status, 400);
      const zero = await api('/api/parent/holidays', {
        method: 'POST',
        cookie,
        body: { child_ids: [kid.id], holiday_date: '2027-01-06', title: '학교 재량휴업일', bonus_minutes: 0 },
      });
      assert.equal(zero.status, 201);
      const rest = dbMod.computeChildSnapshot(kid.id, Date.parse('2027-01-06T10:00:00+09:00'));
      assert.equal(rest.availability.is_holiday_today, true);
      assert.equal(rest.availability.today_holiday_title, '학교 재량휴업일');
      assert.equal(rest.week.holiday_bonus_minutes, 0);
      dbMod.db.prepare("DELETE FROM holidays WHERE holiday_date = '2027-01-06'").run();
    } finally {
      if (prev === undefined) delete process.env.KTM_AUTO_PUBLIC_HOLIDAYS;
      else process.env.KTM_AUTO_PUBLIC_HOLIDAYS = prev;
    }
  });
});
