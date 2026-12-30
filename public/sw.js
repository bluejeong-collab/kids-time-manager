const CACHE_NAME = 'ktm-assets-v45';
const STATIC_ASSETS = [
  '/src/styles/app.css',
  '/src/utils/dotMatrix.js',
  '/icons/parent-180.png?v=26',
  '/icons/parent-192.png?v=26',
  '/icons/child-180.png?v=26',
  '/icons/child-192.png?v=26',
];

async function broadcastPushDiag(payload) {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel('ktm-push-diag');
      ch.postMessage(payload);
      ch.close();
    }
  } catch {
    // ignore BroadcastChannel failures
  }
  try {
    const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientList) {
      client.postMessage(payload);
    }
  } catch {
    // ignore client postMessage failures
  }
}

async function showNotificationWithFallback(title, options) {
  let fallbackUsed = false;
  try {
    await self.registration.showNotification(title, options);
  } catch (primaryErr) {
    fallbackUsed = true;
    await self.registration
      .showNotification(title, {
        body: options?.body || '',
        data: options?.data || { url: '/' },
      })
      .catch(() => {
        throw primaryErr;
      });
  }
  const activeList = await self.registration.getNotifications().catch(() => []);
  return {
    fallbackUsed,
    activeCount: Array.isArray(activeList) ? activeList.length : 0,
  };
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET' || url.pathname.startsWith('/api/')) {
    return;
  }

  // Always network-first (bypassing HTTP cache) for HTML, JS, and CSS so NAS updates apply immediately
  if (event.request.mode === 'navigate' || url.pathname.endsWith('.js') || url.pathname.endsWith('.css')) {
    event.respondWith(
      fetch(event.request, { cache: 'no-cache' })
        .then((res) => {
          if (res.ok && (url.pathname.endsWith('.css') || url.pathname.endsWith('.js'))) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(event.request, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(event.request))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});

self.addEventListener('push', (event) => {
  let data = {
    title: '우리 아이 약속 수첩 알림',
    body: '새로운 상태 변경이 있습니다.',
    url: '/',
    icon: '/icons/parent-192.png?v=26',
    badge: '/icons/parent-192.png?v=26',
    tag: 'kids-time-alert',
    timestamp: Date.now(),
    requireInteraction: false,
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === 'object') {
        data = { ...data, ...parsed };
      } else {
        data.body = String(parsed);
      }
    } catch {
      data.body = event.data.text();
    }
  }

  const notifTitle = String(data.title || '우리 아이 약속 수첩 알림');
  const notifTag = String(data.tag || 'kids-time-alert').trim() || 'kids-time-alert';
  const notifTimestamp = Number(data.timestamp) || Date.now();

  event.waitUntil(
    (async () => {
      await broadcastPushDiag({
        type: 'KTM_PUSH_DIAG',
        phase: 'received',
        title: notifTitle,
        tag: notifTag,
        ts: Date.now(),
      });
      try {
        const res = await showNotificationWithFallback(notifTitle, {
          body: String(data.body || ''),
          icon: data.icon,
          badge: data.badge,
          tag: notifTag,
          timestamp: notifTimestamp,
          renotify: true,
          requireInteraction: Boolean(data.requireInteraction),
          vibrate: data.requireInteraction ? [250, 100, 250, 100, 350] : [180, 80, 180],
          data: { url: data.url || '/' },
        });
        await broadcastPushDiag({
          type: 'KTM_PUSH_DIAG',
          phase: 'shown',
          ok: true,
          fallbackUsed: res.fallbackUsed,
          activeCount: res.activeCount,
          title: notifTitle,
          tag: notifTag,
          ts: Date.now(),
        });
      } catch (err) {
        await broadcastPushDiag({
          type: 'KTM_PUSH_DIAG',
          phase: 'error',
          ok: false,
          error: err?.message || String(err || '알림 표시 오류'),
          title: notifTitle,
          tag: notifTag,
          ts: Date.now(),
        });
      }
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/';
  const targetObj = new URL(targetUrl, self.location.origin);

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          const clientObj = new URL(client.url);
          if (clientObj.pathname === targetObj.pathname || targetObj.pathname === '/') {
            await client.focus();
            client.postMessage({ type: 'KTM_OPEN_URL', url: targetUrl });
            return client;
          }
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
