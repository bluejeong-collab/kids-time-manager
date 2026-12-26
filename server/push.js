import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DATA_DIR,
  db,
  getChildById,
  getSettings,
  getPushSubscriptions,
  getTargetPushSubscriptionsForChildAlert,
  isValidHttpUrl,
  logNotification,
} from './db.js';

const VAPID_PATH = path.join(DATA_DIR, 'vapid.json');

function loadOrCreateVapidKeys() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return {
      publicKey: process.env.VAPID_PUBLIC_KEY.trim(),
      privateKey: process.env.VAPID_PRIVATE_KEY.trim(),
      subject: process.env.VAPID_SUBJECT || 'mailto:family@kids-time.local',
    };
  }

  if (fs.existsSync(VAPID_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(VAPID_PATH, 'utf8'));
      if (parsed.publicKey && parsed.privateKey) {
        return {
          publicKey: parsed.publicKey,
          privateKey: parsed.privateKey,
          subject: process.env.VAPID_SUBJECT || parsed.subject || 'mailto:family@kids-time.local',
        };
      }
    } catch {
      // regenerate
    }
  }

  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const keys = {
    publicKey: ecdh.getPublicKey().toString('base64url'), // 65 bytes uncompressed
    privateKey: ecdh.getPrivateKey().toString('base64url'), // 32 bytes scalar
    subject: process.env.VAPID_SUBJECT || 'mailto:family@kids-time.local',
  };
  fs.writeFileSync(VAPID_PATH, JSON.stringify(keys, null, 2), { mode: 0o600 });
  return keys;
}

const VAPID = loadOrCreateVapidKeys();

export function getVapidPublicKey() {
  return VAPID.publicKey;
}

// Build PrivateKey KeyObject from raw 32-byte private scalar + 65-byte public point using JWK
function getVapidPrivateKeyObject() {
  const pubBuf = Buffer.from(VAPID.publicKey, 'base64url');
  const x = pubBuf.subarray(1, 33).toString('base64url');
  const y = pubBuf.subarray(33, 65).toString('base64url');
  return crypto.createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x,
      y,
      d: VAPID.privateKey,
    },
    format: 'jwk',
  });
}

const VAPID_PRIVATE_KEY_OBJ = getVapidPrivateKeyObject();

export function createVapidJwt(endpointUrl) {
  const origin = new URL(endpointUrl).origin;
  const headerB64 = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const payloadB64 = Buffer.from(
    JSON.stringify({
      aud: origin,
      exp,
      sub: VAPID.subject,
    })
  ).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: VAPID_PRIVATE_KEY_OBJ,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${sig.toString('base64url')}`;
}

// RFC 8291 Web Push payload encryption (aes128gcm)
export function encryptWebPushPayload(p256dhB64Url, authB64Url, payloadObjOrString) {
  const uaPublic = Buffer.from(p256dhB64Url, 'base64url');
  const authSecret = Buffer.from(authB64Url, 'base64url');
  const payloadBytes = Buffer.isBuffer(payloadObjOrString)
    ? payloadObjOrString
    : Buffer.from(
        typeof payloadObjOrString === 'string' ? payloadObjOrString : JSON.stringify(payloadObjOrString),
        'utf8'
      );

  const asEcdh = crypto.createECDH('prime256v1');
  asEcdh.generateKeys();
  const asPublic = asEcdh.getPublicKey(); // 65 bytes
  const ecdhSecret = asEcdh.computeSecret(uaPublic);

  const salt = crypto.randomBytes(16);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));

  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

  const plaintext = Buffer.concat([payloadBytes, Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const rsBuf = Buffer.alloc(4);
  rsBuf.writeUInt32BE(4096, 0);
  const idLenBuf = Buffer.from([asPublic.length]);

  return Buffer.concat([salt, rsBuf, idLenBuf, asPublic, encrypted]);
}

export async function sendWebPush(sub, payload) {
  const body = encryptWebPushPayload(sub.p256dh, sub.auth, payload);
  const jwt = createVapidJwt(sub.endpoint);

  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: `vapid t=${jwt}, k=${VAPID.publicKey}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '3600',
      Urgency: 'high',
    },
    body,
    signal: AbortSignal.timeout(8000),
  });

  if (res.status === 404 || res.status === 410) {
    db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id);
    return { ok: false, status: res.status, pruned: true };
  }
  return { ok: res.ok, status: res.status };
}

export async function notifySubscriptions(subs, payload) {
  const results = await Promise.allSettled(subs.map((sub) => sendWebPush(sub, payload)));
  return results.map((r) => (r.status === 'fulfilled' ? r.value : { ok: false, error: r.reason?.message }));
}

export async function triggerHomeAssistantWebhook(payload, overrideUrl = null) {
  const settings = getSettings();
  const url = String(overrideUrl || settings?.ha_webhook_url || '').trim();
  if (!settings || !settings.ha_webhook_enabled || !url) {
    return { skipped: true };
  }
  if (!isValidHttpUrl(url)) {
    return { ok: false, error: '유효하지 않은 Webhook URL' };
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export async function dispatchEventAlerts({
  childId = null,
  childName = '',
  startedTabletId = null,
  eventType,
  title,
  body,
  targetParents = true,
  targetChild = false,
  tag = 'kids-time-alert',
  parentUrl = '/parent',
  childToken = null,
  webhookPayload = null,
}) {
  logNotification(childId, eventType, title, body);

  const eventTimestampMs = Date.now();
  const tasks = [];

  if (targetParents) {
    const parentSubs = getPushSubscriptions('parent');
    if (parentSubs.length > 0) {
      tasks.push(
        notifySubscriptions(parentSubs, {
          title,
          body,
          tag: `${tag}-parent`,
          url: parentUrl,
          icon: '/icons/parent-192.png',
          badge: '/icons/parent-192.png',
          timestamp: eventTimestampMs,
          requireInteraction: eventType === 'overtime_reached' || eventType === 'overtime_repeat',
          eventType,
          childId,
        })
      );
    }
  }

  if (targetChild && childId != null) {
    const targetSubs = getTargetPushSubscriptionsForChildAlert(childId, startedTabletId);
    if (targetSubs.length > 0) {
      const childUrl = childToken ? `/c/${childToken}` : '/';
      tasks.push(
        Promise.allSettled(
          targetSubs.map((sub) => {
            const isTablet = sub.role === 'tablet' && sub.tablet_token;
            const targetUrl = isTablet
              ? sub.tablet_default_child_id === childId
                ? `/t/${sub.tablet_token}`
                : `/t/${sub.tablet_token}?child=${childId}`
              : childUrl;
            const targetTag = isTablet ? `${tag}-tablet-${sub.tablet_id}-c${childId}` : `${tag}-child-${childId}`;
            return sendWebPush(sub, {
              title,
              body,
              tag: targetTag,
              url: targetUrl,
              icon: '/icons/child-192.png',
              badge: '/icons/child-192.png',
              timestamp: eventTimestampMs,
              requireInteraction: eventType === 'overtime_reached' || eventType === 'overtime_repeat',
              eventType,
              childId,
            });
          })
        )
      );
    }
  }

  if (webhookPayload) {
    const settings = getSettings();
    if (settings?.ha_webhook_enabled) {
      const globalUrl = String(settings.ha_webhook_url || '').trim();
      const dedicatedParentUrl = String(settings.ha_webhook_url_parent || '').trim();
      const child = childId != null ? getChildById(childId) : null;
      const dedicatedChildUrl = String(child?.ha_webhook_url || '').trim();

      const baseBody = {
        event: eventType,
        target: childId != null ? 'child' : 'parent',
        child_id: childId,
        child_name: childName,
        notify_parents: Boolean(targetParents),
        notify_child: Boolean(targetChild && childId != null),
        title,
        message: body,
        timestamp: new Date().toISOString(),
        ...webhookPayload,
      };

      const deliveries = new Map();
      if (childId == null) {
        const dest = dedicatedParentUrl || globalUrl;
        if (dest) deliveries.set(dest, baseBody);
      } else {
        if (targetChild) {
          const destChild = dedicatedChildUrl || globalUrl;
          if (destChild) deliveries.set(destChild, { ...baseBody, target: 'child' });
        }
        if (targetParents) {
          const destParent = dedicatedParentUrl || globalUrl;
          if (destParent && !deliveries.has(destParent)) {
            deliveries.set(destParent, {
              ...baseBody,
              target: targetChild ? 'parent' : 'child',
            });
          }
        }
      }

      for (const [destUrl, payloadObj] of deliveries.entries()) {
        tasks.push(triggerHomeAssistantWebhook(payloadObj, destUrl));
      }
    }
  }

  await Promise.allSettled(tasks);
}
