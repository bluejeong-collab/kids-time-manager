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

export async function ensureServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  return navigator.serviceWorker.register('/sw.js', { scope: '/' });
}

export async function getCurrentPushStatus() {
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    return { supported: false, permission: 'unsupported', subscribed: false };
  }
  const permission = Notification.permission;
  const reg = await navigator.serviceWorker.ready.catch(() => null);
  const sub = reg ? await reg.pushManager.getSubscription().catch(() => null) : null;
  return { supported: true, permission, subscribed: Boolean(sub) };
}

export async function subscribeWebPush(subscribeEndpoint, extraBody = {}) {
  if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    throw new Error(
      isIosDevice() && !isStandalonePwa()
        ? '아이폰에서는 사파리 공유 버튼 → [홈 화면에 추가] 후 홈 화면 아이콘에서 열어야 알림을 켤 수 있습니다.'
        : '이 브라우저는 푸시 알림을 지원하지 않습니다.'
    );
  }

  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('알림 권한이 거부되었습니다. 기기 설정에서 알림을 허용해 주세요.');
  }

  const reg = await ensureServiceWorker();
  await navigator.serviceWorker.ready;

  const { publicKey } = await apiFetch('/api/push/vapid-key');
  let subscription = await reg.pushManager.getSubscription();
  if (!subscription) {
    subscription = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
  }

  await apiFetch(subscribeEndpoint, {
    method: 'POST',
    body: {
      subscription: subscription.toJSON(),
      ...extraBody,
    },
  });

  return subscription;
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
