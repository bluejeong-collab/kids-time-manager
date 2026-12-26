const CACHE_NAME = 'ktm-assets-v15';
const STATIC_ASSETS = [
  '/src/styles/app.css',
  '/icons/parent-180.png',
  '/icons/parent-192.png',
  '/icons/child-180.png',
  '/icons/child-192.png',
];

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
  if (event.request.method !== 'GET' || url.pathname.startsWith('/api/')) {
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
    title: '주말 시간 관리 알림',
    body: '새로운 상태 변경이 있습니다.',
    url: '/',
    icon: '/icons/parent-192.png',
    badge: '/icons/parent-192.png',
    tag: 'kids-time-alert',
    timestamp: Date.now(),
    requireInteraction: false,
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      data = { ...data, ...parsed };
    } catch {
      data.body = event.data.text();
    }
  }

  const notifTimestamp = Number(data.timestamp) || Date.now();

  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: data.icon,
      badge: data.badge,
      tag: data.tag,
      timestamp: notifTimestamp,
      renotify: true,
      requireInteraction: Boolean(data.requireInteraction),
      vibrate: data.requireInteraction ? [250, 100, 250, 100, 350] : [180, 80, 180],
      data: { url: data.url || '/' },
    })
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
