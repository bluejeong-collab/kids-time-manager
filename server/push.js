import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DATA_DIR,
  db,
  getAllChildren,
  getAllParentMembers,
  getAllTablets,
  getChildById,
  getRelevantTabletsForChild,
  getSettings,
  getTargetPushSubscriptionsForParentAlert,
  getTargetPushSubscriptionsForChildAlert,
  isValidHttpUrl,
  logNotification,
  normalizeParentActorName,
} from './db.js';
import { buildSpeechText } from './speech.js';

const VAPID_PATH = path.join(DATA_DIR, 'vapid.json');
const DEFAULT_VAPID_SUBJECT = 'mailto:kids-time@users.noreply.github.com';

export function isValidVapidSubject(subject) {
  const raw = String(subject || '').trim();
  if (!raw) return false;
  if (raw.startsWith('mailto:')) {
    const addr = raw.slice('mailto:'.length).trim();
    const atIdx = addr.lastIndexOf('@');
    if (atIdx <= 0 || atIdx === addr.length - 1) return false;
    const domain = addr.slice(atIdx + 1).toLowerCase();
    if (!domain.includes('.')) return false;
    if (
      domain === 'localhost' ||
      domain.endsWith('.localhost') ||
      domain.endsWith('.local') ||
      domain.endsWith('.internal') ||
      domain.endsWith('.lan')
    ) {
      return false;
    }
    return true;
  }
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (!host.includes('.')) return false;
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.lan')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function resolveVapidSubject(savedSubject = '') {
  if (isValidVapidSubject(process.env.VAPID_SUBJECT)) {
    return process.env.VAPID_SUBJECT.trim();
  }
  if (isValidVapidSubject(savedSubject)) {
    return String(savedSubject).trim();
  }
  if (isValidVapidSubject(process.env.APP_ORIGIN)) {
    return process.env.APP_ORIGIN.trim();
  }
  return DEFAULT_VAPID_SUBJECT;
}

function loadOrCreateVapidKeys() {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    return {
      publicKey: process.env.VAPID_PUBLIC_KEY.trim(),
      privateKey: process.env.VAPID_PRIVATE_KEY.trim(),
      subject: resolveVapidSubject(''),
    };
  }

  if (fs.existsSync(VAPID_PATH)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(VAPID_PATH, 'utf8'));
      if (parsed.publicKey && parsed.privateKey) {
        const subject = resolveVapidSubject(parsed.subject);
        if (parsed.subject !== subject) {
          const updated = { ...parsed, subject };
          try {
            fs.writeFileSync(VAPID_PATH, JSON.stringify(updated, null, 2), { mode: 0o600 });
          } catch {
            // ignore read-only error
          }
        }
        return {
          publicKey: parsed.publicKey,
          privateKey: parsed.privateKey,
          subject,
        };
      }
    } catch {
      // regenerate
    }
  }

  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const privRaw = ecdh.getPrivateKey();
  const privPadded = privRaw.length === 32 ? privRaw : Buffer.concat([Buffer.alloc(Math.max(0, 32 - privRaw.length)), privRaw]);
  const keys = {
    publicKey: ecdh.getPublicKey().toString('base64url'), // 65 bytes uncompressed
    privateKey: privPadded.toString('base64url'), // 32 bytes scalar
    subject: resolveVapidSubject(''),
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
  const privRaw = Buffer.from(VAPID.privateKey, 'base64url');
  const privPadded = privRaw.length === 32 ? privRaw : Buffer.concat([Buffer.alloc(Math.max(0, 32 - privRaw.length)), privRaw]);
  return crypto.createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x,
      y,
      d: privPadded.toString('base64url'),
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

function extractPushHost(endpoint) {
  try {
    return new URL(endpoint).host || 'unknown';
  } catch {
    return 'unknown';
  }
}

function parsePushErrorReason(rawText = '') {
  const txt = String(rawText || '').trim();
  if (!txt) return '';
  try {
    const parsed = JSON.parse(txt);
    const reason = parsed?.reason || parsed?.message || parsed?.error?.message || parsed?.error || '';
    if (reason) return String(reason).slice(0, 140);
  } catch {
    // plain text body
  }
  return txt.slice(0, 140);
}

export async function sendWebPush(sub, payload) {
  const host = extractPushHost(sub?.endpoint);
  try {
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
      const reason = parsePushErrorReason(await res.text().catch(() => ''));
      db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(sub.id);
      console.warn(`[WebPush] Pruned expired subscription (${res.status}) host=${host}${reason ? ` reason=${reason}` : ''}`);
      return { ok: false, status: res.status, pruned: true, host, error: reason || '만료된 알림 구독(자동 정리됨)' };
    }

    if (!res.ok) {
      const reason = parsePushErrorReason(await res.text().catch(() => ''));
      console.error(`[WebPush] Delivery failed (${res.status}) host=${host}${reason ? ` reason=${reason}` : ''}`);
      return { ok: false, status: res.status, host, error: reason || `HTTP ${res.status}` };
    }

    return { ok: true, status: res.status, host };
  } catch (err) {
    const reason = err?.name === 'TimeoutError' ? '푸시 서버 연결 시간 초과(8초)' : err?.message || '푸시 전송 오류';
    console.error(`[WebPush] Error host=${host}: ${reason}`);
    return { ok: false, status: 0, host, error: reason };
  }
}

export async function notifySubscriptions(subs, payload) {
  const results = await Promise.allSettled(subs.map((sub) => sendWebPush(sub, payload)));
  return results.map((r) => (r.status === 'fulfilled' ? r.value : { ok: false, error: r.reason?.message }));
}

/**
 * HA 웹훅 payload에 TTS 전용 문구(`tts_message`)가 없으면 title/message로부터 만들어 붙인다.
 * 배너용 `title` · `message`는 그대로 두고, 안드로이드 TTS는 `tts_message`를 읽는다.
 */
export function withSpeechText(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  if (String(payload.tts_message || '').trim()) return payload;
  return {
    ...payload,
    tts_message: buildSpeechText({
      childName: payload.child_name,
      title: payload.title,
      body: payload.message,
    }),
  };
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
      body: JSON.stringify(withSpeechText(payload)),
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
  speech = '',
  targetParents = true,
  excludeParentActor = null,
  targetChild = false,
  tag = 'kids-time-alert',
  parentUrl = '/parent',
  childToken = null,
  childQuery = '',
  webhookPayload = null,
}) {
  logNotification(childId, eventType, title, body);

  const parents = getAllParentMembers();
  const dad = parents.find((p) => p.actor_key === 'dad') || null;
  const mom = parents.find((p) => p.actor_key === 'mom') || null;
  const child = childId != null ? getChildById(childId) : null;
  const excludedParentName = normalizeParentActorName(excludeParentActor);
  const dadExcluded = excludedParentName === '아빠';
  const momExcluded = excludedParentName === '엄마';

  const eventTimestampMs = Date.now();
  const tasks = [];

  // 1. Web Push (앱 알림): controlled independently per target via app_notify_enabled
  if (targetParents) {
    const parentSubs = getTargetPushSubscriptionsForParentAlert(null, excludedParentName || null);
    if (parentSubs.length > 0) {
      tasks.push(
        notifySubscriptions(parentSubs, {
          title,
          body,
          tag: `${tag}-parent`,
          url: parentUrl,
          icon: '/icons/parent-192.png?v=26',
          badge: '/icons/parent-192.png?v=26',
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
      const cleanChildQuery = String(childQuery || '').replace(/^\?/, '');
      const childUrl = childToken ? `/c/${childToken}${cleanChildQuery ? `?${cleanChildQuery}` : ''}` : '/';
      tasks.push(
        Promise.allSettled(
          targetSubs.map((sub) => {
            const isTablet = sub.role === 'tablet' && sub.tablet_token;
            let targetUrl = childUrl;
            if (isTablet) {
              const params = new URLSearchParams(cleanChildQuery);
              if (sub.tablet_default_child_id !== childId) {
                params.set('child', String(childId));
              }
              const qs = params.toString();
              targetUrl = qs ? `/t/${sub.tablet_token}?${qs}` : `/t/${sub.tablet_token}`;
            }
            const targetTag = isTablet ? `${tag}-tablet-${sub.tablet_id}-c${childId}` : `${tag}-child-${childId}`;
            return sendWebPush(sub, {
              title,
              body,
              tag: targetTag,
              url: targetUrl,
              icon: '/icons/child-192.png?v=26',
              badge: '/icons/child-192.png?v=26',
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

  // 2. Home Assistant Webhook (HA 알림 + HA 소리): all 3 channels are completely independent
  const dadHaNotify = Boolean(targetParents && !dadExcluded && (dad ? dad.ha_notify_enabled : true));
  const momHaNotify = Boolean(targetParents && !momExcluded && (mom ? mom.ha_notify_enabled : true));
  const dadHaSound = Boolean(targetParents && !dadExcluded && (dad ? dad.ha_sound_enabled : true));
  const momHaSound = Boolean(targetParents && !momExcluded && (mom ? mom.ha_sound_enabled : true));
  const dadHaActive = dadHaNotify || dadHaSound;
  const momHaActive = momHaNotify || momHaSound;
  const effectiveHaParents = dadHaNotify || momHaNotify;
  const effectiveHaSoundParents = dadHaSound || momHaSound;
  const anyParentHaActive = dadHaActive || momHaActive;

  const allChildren = getAllChildren();
  const jiwooChild = allChildren.find((c) => c.name.includes('지우')) || allChildren[0] || null;
  const junwooChild = allChildren.find((c) => c.name.includes('준우')) || (allChildren.length > 1 ? allChildren[1] : null);

  const childHaNotify = Boolean(targetChild && childId != null && (child ? child.ha_notify_enabled : true));
  const childHaSound = Boolean(targetChild && childId != null && (child ? child.ha_sound_enabled : true));
  const childHaActive = childHaNotify || childHaSound;
  const jiwooPhoneNotify = Boolean(childHaNotify && jiwooChild && childId === jiwooChild.id);
  const jiwooPhoneSound = Boolean(childHaSound && jiwooChild && childId === jiwooChild.id);
  const junwooPhoneNotify = Boolean(childHaNotify && junwooChild && childId === junwooChild.id);
  const junwooPhoneSound = Boolean(childHaSound && junwooChild && childId === junwooChild.id);

  const relevantTablets =
    targetChild && childId != null ? getRelevantTabletsForChild(childId, startedTabletId) : [];
  const relevantTabletIds = new Set(relevantTablets.map((t) => t.id));
  const allTablets = getAllTablets();
  const tabletTargets = allTablets.map((t) => {
    const isRel = relevantTabletIds.has(t.id);
    const notify = Boolean(isRel && t.ha_notify_enabled);
    const sound = Boolean(isRel && t.ha_sound_enabled);
    return {
      id: t.id,
      name: t.name,
      device_type: t.device_type,
      ha_webhook_url: t.ha_webhook_url || '',
      notify,
      sound,
    };
  });

  const ipadTarget = tabletTargets.find((t) => t.device_type === 'ipad' || t.name.includes('아이패드')) || null;
  const androidPadTarget =
    tabletTargets.find((t) => t.device_type === 'android' || t.name.includes('안드로이드')) || null;
  const ipadNotify = Boolean(ipadTarget?.notify);
  const ipadSound = Boolean(ipadTarget?.sound);
  const androidPadNotify = Boolean(androidPadTarget?.notify);
  const androidPadSound = Boolean(androidPadTarget?.sound);
  const anyTabletHaNotify = tabletTargets.some((t) => t.notify);
  const anyTabletHaSound = tabletTargets.some((t) => t.sound);
  const anyTabletHaActive = anyTabletHaNotify || anyTabletHaSound;

  if (webhookPayload && (anyParentHaActive || childHaActive || anyTabletHaActive)) {
    const settings = getSettings();
    if (settings?.ha_webhook_enabled) {
      const globalUrl = String(settings.ha_webhook_url || '').trim();
      const sharedParentUrl = String(settings.ha_webhook_url_parent || '').trim();
      const dadDedicatedUrl = String(dad?.ha_webhook_url || '').trim();
      const momDedicatedUrl = String(mom?.ha_webhook_url || '').trim();
      const dedicatedChildUrl = String(child?.ha_webhook_url || '').trim();

      const dadUrl = dadDedicatedUrl || sharedParentUrl || globalUrl;
      const momUrl = momDedicatedUrl || sharedParentUrl || globalUrl;
      const childDestUrl = dedicatedChildUrl || globalUrl;

      const baseBody = {
        event: eventType,
        target: childId != null ? 'child' : 'parent',
        child_id: childId,
        child_name: childName,
        notify_dad: dadHaNotify,
        sound_dad: dadHaSound,
        notify_mom: momHaNotify,
        sound_mom: momHaSound,
        notify_jiwoo_phone: jiwooPhoneNotify,
        sound_jiwoo_phone: jiwooPhoneSound,
        notify_junwoo_phone: junwooPhoneNotify,
        sound_junwoo_phone: junwooPhoneSound,
        notify_ipad: ipadNotify,
        sound_ipad: ipadSound,
        notify_android_pad: androidPadNotify,
        sound_android_pad: androidPadSound,
        target_tablets: tabletTargets.map(({ id, name, device_type, notify, sound }) => ({
          id,
          name,
          device_type,
          notify,
          sound,
        })),
        notify_parents: effectiveHaParents,
        sound_parents: effectiveHaSoundParents,
        notify_child: childHaNotify,
        sound_child: childHaSound,
        sound_enabled: Boolean(effectiveHaSoundParents || childHaSound || anyTabletHaSound),
        title,
        message: body,
        tts_message: String(speech || '').trim() || buildSpeechText({ childName, title, body }),
        timestamp: new Date().toISOString(),
        ...webhookPayload,
      };

      const deliveries = new Map();
      const addDelivery = (destUrl, payloadObj) => {
        if (!destUrl) return;
        const existing = deliveries.get(destUrl);
        if (!existing) {
          deliveries.set(destUrl, payloadObj);
        } else {
          existing.sound_enabled = Boolean(existing.sound_enabled || payloadObj.sound_enabled);
        }
      };

      if (childId != null && childHaActive && childDestUrl) {
        addDelivery(childDestUrl, {
          ...baseBody,
          target: 'child',
          sound_enabled: childHaSound,
        });
      }

      if (childId != null && anyTabletHaActive) {
        for (const t of tabletTargets) {
          if (!t.notify && !t.sound) continue;
          const tDestUrl =
            String(t.ha_webhook_url || '').trim() || (childHaActive && childDestUrl ? '' : globalUrl);
          if (tDestUrl) {
            addDelivery(tDestUrl, {
              ...baseBody,
              target: t.ha_webhook_url ? 'tablet' : 'child',
              ...(t.ha_webhook_url ? { target_tablet: t.name, tablet_id: t.id } : {}),
              sound_enabled: t.sound,
            });
          }
        }
      }

      if (anyParentHaActive) {
        const sameParentDest = dadHaActive && momHaActive && dadUrl && dadUrl === momUrl;
        if (sameParentDest) {
          const parentTarget =
            childId == null ? 'parent' : dadUrl !== globalUrl || targetChild ? 'parent' : 'child';
          addDelivery(dadUrl, {
            ...baseBody,
            target: parentTarget,
            sound_enabled: effectiveHaSoundParents,
          });
        } else {
          if (dadHaActive && dadUrl) {
            const dadIsOwnDedicated = Boolean(dadDedicatedUrl && dadDedicatedUrl !== momDedicatedUrl);
            const dadTarget =
              childId == null ? 'parent' : dadUrl !== globalUrl || targetChild ? 'parent' : 'child';
            addDelivery(dadUrl, {
              ...baseBody,
              target: dadTarget,
              ...(dadIsOwnDedicated ? { target_actor: '아빠', actor_key: 'dad' } : {}),
              sound_enabled: dadHaSound,
            });
          }
          if (momHaActive && momUrl) {
            const momIsOwnDedicated = Boolean(momDedicatedUrl && momDedicatedUrl !== dadDedicatedUrl);
            const momTarget =
              childId == null ? 'parent' : momUrl !== globalUrl || targetChild ? 'parent' : 'child';
            addDelivery(momUrl, {
              ...baseBody,
              target: momTarget,
              ...(momIsOwnDedicated ? { target_actor: '엄마', actor_key: 'mom' } : {}),
              sound_enabled: momHaSound,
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

