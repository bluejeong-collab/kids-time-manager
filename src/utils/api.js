export async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
    body: options.body != null && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `요청 오류 (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export function isStandalonePwa() {
  return (
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    window.navigator.standalone === true
  );
}

export function isIpadDevice() {
  const ua = navigator.userAgent || '';
  return /ipad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function isIosDevice() {
  const ua = navigator.userAgent || '';
  return /iphone|ipad|ipod/i.test(ua) || isIpadDevice();
}

export function detectDeviceType() {
  const ua = navigator.userAgent || '';
  if (/iphone|ipod/i.test(ua)) return 'iPhone';
  if (isIpadDevice()) return 'iPad';
  if (/android/i.test(ua)) {
    const minDim = Math.min(window.screen?.width || 0, window.screen?.height || 0);
    return !/mobile/i.test(ua) || minDim >= 600 ? 'Android 패드' : 'Android';
  }
  return '브라우저';
}

export function detectDeviceLabel(actor) {
  return `${actor} (${detectDeviceType()})`;
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
  return output;
}

function bufferToB64Url(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64UrlToUint8Array(b64url) {
  return urlBase64ToUint8Array(b64url);
}

function uint8Equal(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function hashEndpointClient(endpoint) {
  try {
    if (!endpoint || !window.crypto?.subtle) return null;
    const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(endpoint)));
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
      .slice(0, 16);
  } catch {
    return null;
  }
}

export async function ensureServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  reg.update?.().catch(() => {});
  return reg;
}

export function listenForPushDiag(onEvent) {
  if (typeof onEvent !== 'function') return () => {};
  const cleanups = [];

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel('ktm-push-diag');
      const onCh = (event) => {
        if (event?.data?.type === 'KTM_PUSH_DIAG') onEvent(event.data);
      };
      ch.addEventListener('message', onCh);
      cleanups.push(() => {
        ch.removeEventListener('message', onCh);
        ch.close();
      });
    } catch {
      // ignore BroadcastChannel failures
    }
  }

  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    const onSw = (event) => {
      if (event?.data?.type === 'KTM_PUSH_DIAG') onEvent(event.data);
    };
    navigator.serviceWorker.addEventListener?.('message', onSw);
    cleanups.push(() => navigator.serviceWorker.removeEventListener?.('message', onSw));
  }

  return () => {
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };
}

export async function sendLocalTestNotification(label = '이 기기') {
  if (!('Notification' in window) || !('serviceWorker' in navigator)) {
    throw new Error('이 브라우저는 서비스 워커 알림을 지원하지 않습니다.');
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('알림 권한이 거부되었습니다. 기기 설정에서 알림을 허용해 주세요.');
  }
  const reg = await ensureServiceWorker();
  await navigator.serviceWorker.ready;
  if (!reg) {
    throw new Error('서비스 워커를 찾을 수 없습니다.');
  }

  const title = `🔔 ${label} 직접 알림 테스트`;
  const tag = `ktm-local-${Date.now()}`;
  let fallbackUsed = false;
  try {
    await reg.showNotification(title, {
      body: '이 알림이 상단 알림창에 보이면 브라우저/OS 차단은 없습니다.',
      tag,
      renotify: true,
      vibrate: [180, 80, 180],
      icon: '/icons/child-192.png?v=26',
      badge: '/icons/child-192.png?v=26',
      data: { url: window.location.pathname || '/' },
    });
  } catch (err) {
    fallbackUsed = true;
    await reg
      .showNotification(title, {
        body: '이 알림이 상단 알림창에 보이면 브라우저/OS 차단은 없습니다.',
        data: { url: window.location.pathname || '/' },
      })
      .catch(() => {
        throw err;
      });
  }

  const activeList = await reg.getNotifications().catch(() => []);
  return {
    ok: true,
    fallbackUsed,
    scope: reg.scope || '/',
    permission: Notification.permission,
    standalone: isStandalonePwa(),
    activeCount: Array.isArray(activeList) ? activeList.length : 0,
  };
}

export async function getCurrentPushStatus(registeredEndpointHashes = null) {
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    return {
      supported: false,
      permission: 'unsupported',
      subscribed: false,
      hasBrowserSub: false,
      keyMismatch: false,
      registeredOnServer: false,
    };
  }
  const permission = Notification.permission;
  const reg =
    (await navigator.serviceWorker.getRegistration('/').catch(() => null)) ||
    (await navigator.serviceWorker.ready.catch(() => null));
  const sub = reg ? await reg.pushManager.getSubscription().catch(() => null) : null;

  let keyMismatch = false;
  let registeredOnServer = true;

  if (sub) {
    try {
      const existingRaw = sub.options?.applicationServerKey;
      if (existingRaw) {
        const { publicKey } = await apiFetch('/api/push/vapid-key');
        if (publicKey) {
          keyMismatch = !uint8Equal(new Uint8Array(existingRaw), urlBase64ToUint8Array(publicKey));
        }
      }
    } catch {
      // ignore transient network check error
    }

    if (Array.isArray(registeredEndpointHashes)) {
      const epHash = await hashEndpointClient(sub.endpoint);
      if (epHash) {
        registeredOnServer = registeredEndpointHashes.includes(epHash);
      }
    }
  } else {
    registeredOnServer = false;
  }

  return {
    supported: true,
    permission,
    subscribed: Boolean(sub && !keyMismatch && registeredOnServer),
    hasBrowserSub: Boolean(sub),
    keyMismatch,
    registeredOnServer,
  };
}

export async function subscribeWebPush(subscribeEndpoint, extraBody = {}) {
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new Error(
      isIosDevice() && !isStandalonePwa()
        ? '아이폰에서는 사파리 공유 버튼 → [홈 화면에 추가] 후 홈 화면 아이콘에서 열어야 알림을 켤 수 있습니다.'
        : '이 브라우저는 푸시 알림을 지원하지 않습니다.'
    );
  }

  const { forceResubscribe = false, ...restBody } = extraBody || {};

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('알림 권한이 거부되었습니다. 기기 설정에서 알림을 허용해 주세요.');
  }

  const reg = await ensureServiceWorker();
  await navigator.serviceWorker.ready;

  const { publicKey } = await apiFetch('/api/push/vapid-key');
  const serverKeyBytes = urlBase64ToUint8Array(publicKey);
  let subscription = await reg.pushManager.getSubscription();
  if (subscription) {
    const existingRaw = subscription.options?.applicationServerKey;
    const mismatch = existingRaw ? !uint8Equal(new Uint8Array(existingRaw), serverKeyBytes) : false;
    if (forceResubscribe || mismatch) {
      await subscription.unsubscribe().catch(() => {});
      subscription = null;
    }
  }
  if (!subscription) {
    subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: serverKeyBytes,
    });
  }

  await apiFetch(subscribeEndpoint, {
    method: 'POST',
    body: {
      subscription: subscription.toJSON(),
      ...restBody,
    },
  });

  return subscription;
}

export function describePushFailure(item) {
  if (!item) return '알 수 없는 오류';
  if (item.pruned) return '만료 구독 자동 정리됨(다시 연결 필요)';
  const errTxt = String(item.error || '');
  if (/BadJwtToken/i.test(errTxt)) return 'Apple JWT 거절(VAPID 설정 확인 필요)';
  if (/VapidPkHashMismatch|UnauthorizedRegistration/i.test(errTxt) || item.status === 401) {
    return 'VAPID 키 불일치(해당 기기에서 알림 재연결 필요)';
  }
  if (item.status === 403) return `푸시 서버 거절(403${errTxt ? `: ${errTxt}` : ''})`;
  if (item.status === 0) return errTxt || '네트워크/연결 시간 초과';
  return errTxt || `HTTP ${item.status}`;
}

export function summarizePushTestFeedback(res, successPrefix = '테스트 알림을 보냈습니다') {
  const results = Array.isArray(res?.results) ? res.results : [];
  const total = Number(res?.count ?? results.length) || 0;
  const delivered =
    res?.delivered_count != null ? Number(res.delivered_count) : results.filter((r) => r?.ok).length;
  const failed = res?.failed_count != null ? Number(res.failed_count) : Math.max(0, total - delivered);

  const failedItems = results.filter((r) => !r?.ok);
  const failDetails = failedItems
    .slice(0, 2)
    .map((r) => `${r.label ? `${r.label}: ` : ''}${describePushFailure(r)}`)
    .join(', ');
  const moreSuffix = failedItems.length > 2 ? ` 외 ${failedItems.length - 2}대` : '';

  if (delivered === 0) {
    return {
      isError: true,
      message: `푸시 전송 실패 (${failed || total}대): ${failDetails || '응답 없음'}${moreSuffix}`,
    };
  }
  if (failed > 0) {
    return {
      isError: true,
      message: `일부만 전송 (${delivered}대 성공 · ${failed}대 실패 — ${failDetails}${moreSuffix})`,
    };
  }
  return {
    isError: false,
    message: successPrefix,
  };
}

// ============================================================
// WebAuthn (Passkey - Fingerprint / Face ID) Browser Client
// ============================================================

export function isWebAuthnSupported() {
  return Boolean(window.PublicKeyCredential && navigator.credentials?.create && navigator.credentials?.get);
}

export async function registerPasskeyBiometric(actorName, deviceLabel) {
  if (!isWebAuthnSupported()) {
    throw new Error('이 기기/브라우저에서는 지문·Face ID(Passkey)를 지원하지 않습니다.');
  }

  const options = await apiFetch('/api/parent/webauthn/register/options', {
    method: 'POST',
    body: { actor_name: actorName, device_label: deviceLabel },
  });

  const publicKey = {
    ...options,
    challenge: b64UrlToUint8Array(options.challenge),
    user: {
      ...options.user,
      id: b64UrlToUint8Array(options.user.id),
    },
    excludeCredentials: (options.excludeCredentials || []).map((c) => ({
      ...c,
      id: b64UrlToUint8Array(c.id),
    })),
  };

  const cred = await navigator.credentials.create({ publicKey });
  if (!cred) throw new Error('생체 인증 등록이 취소되었습니다.');

  const payload = {
    id: cred.id,
    rawId: bufferToB64Url(cred.rawId),
    type: cred.type,
    device_label: deviceLabel,
    response: {
      clientDataJSON: bufferToB64Url(cred.response.clientDataJSON),
      attestationObject: bufferToB64Url(cred.response.attestationObject),
      transports: cred.response.getTransports ? cred.response.getTransports() : ['internal'],
    },
  };

  return apiFetch('/api/parent/webauthn/register/verify', {
    method: 'POST',
    body: payload,
  });
}

export async function loginWithPasskeyBiometric() {
  if (!isWebAuthnSupported()) {
    throw new Error('이 기기/브라우저에서는 지문·Face ID(Passkey)를 지원하지 않습니다.');
  }

  const options = await apiFetch('/api/parent/webauthn/login/options', {
    method: 'POST',
    body: {},
  });

  const publicKey = {
    ...options,
    challenge: b64UrlToUint8Array(options.challenge),
    allowCredentials: (options.allowCredentials || []).map((c) => ({
      ...c,
      id: b64UrlToUint8Array(c.id),
    })),
  };

  const assertion = await navigator.credentials.get({ publicKey });
  if (!assertion) throw new Error('생체 인증이 취소되었습니다.');

  const payload = {
    id: assertion.id,
    rawId: bufferToB64Url(assertion.rawId),
    type: assertion.type,
    response: {
      clientDataJSON: bufferToB64Url(assertion.response.clientDataJSON),
      authenticatorData: bufferToB64Url(assertion.response.authenticatorData),
      signature: bufferToB64Url(assertion.response.signature),
      userHandle: assertion.response.userHandle ? bufferToB64Url(assertion.response.userHandle) : null,
    },
  };

  return apiFetch('/api/parent/webauthn/login/verify', {
    method: 'POST',
    body: payload,
  });
}
