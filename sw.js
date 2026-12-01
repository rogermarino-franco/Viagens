const CACHE = 'roteiro-public-v13';
const FILES = ['./', './index.html', './app.js?v=13', './manifest.json'];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(FILES)));
  self.skipWaiting();
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key)))));
  self.clients.claim();
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.hostname === 'cdn.jsdelivr.net') {
    event.respondWith(caches.open(CACHE).then(async cache => {
      const cached = await cache.match(event.request); if (cached) return cached;
      const response = await fetch(event.request); if (response.ok || response.type === 'opaque') await cache.put(event.request, response.clone()); return response;
    })); return;
  }
  if (url.origin !== self.location.origin) return;
  const refreshable = /\.(?:html|js|json)$/.test(url.pathname);
  if (refreshable) {
    event.respondWith(fetch(event.request).then(response => {
      if (response.ok) caches.open(CACHE).then(cache => cache.put(event.request, response.clone()));
      return response;
    }).catch(() => caches.match(event.request).then(cached => cached || caches.match('./index.html'))));
  } else {
    event.respondWith(caches.match(event.request).then(cached => cached || fetch(event.request).then(response => {
      if (response.ok) caches.open(CACHE).then(cache => cache.put(event.request, response.clone()));
      return response;
    })));
  }
});
