const CACHE_NAME = 'ivritlens-v4';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './words.json',
  './manifest.json',
  './icon.svg',
  './icon-192.png',
  './icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Network-First с fallback на кэш: онлайн сразу подхватывает обновления, офлайн работает автономно
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(request.mode === 'navigate' ? './index.html' : request, copy);
          });
        }
        return response;
      })
      .catch(() => caches.match(request.mode === 'navigate' ? './index.html' : request))
  );
});
