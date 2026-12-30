const CACHE = 'xq-assistant-1.5.3-beta.3';

function isolate(response) {
  if (!response || response.redirected || response.status === 0) return response;
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const SHELL = [
  '/',
  '/index.html',
  '/licenses.html',
  '/styles.css',
  '/app.js',
  '/domain.js',
  '/engine-client.js',
  '/analysis-worker.js',
  '/model-tracking.js',
  '/recognition.js',
  '/vision.js',
  '/vision-core.js',
  '/vision-pixels.js',
  '/vision-learning.js',
  '/arrow-geometry.js',
  '/favicon.svg',
  '/manifest.webmanifest',
  '/rules/ffish.js',
  '/rules/ffish.wasm',
];

self.addEventListener('install', event =>
  event.waitUntil(
    caches
      .open(CACHE)
      .then(cache => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  )
);

self.addEventListener('activate', event =>
  event.waitUntil(
    caches
      .keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('xq-assistant-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  )
);

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET') return;
  const allowed = SHELL.includes(url.pathname) || /^\/(engine|ocr)\//.test(url.pathname);
  if (!allowed) return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      if (/^\/(engine|ocr)\//.test(url.pathname)) {
        const saved = await cache.match(event.request);
        if (saved) return isolate(saved);
      }
      try {
        const response = await fetch(event.request);
        if (response.ok && !response.redirected) {
          await cache.put(event.request, response.clone());
        }
        return isolate(response);
      } catch (e) {
        const cached =
          (await cache.match(event.request)) || (event.request.mode === 'navigate' && (await cache.match('/')));
        if (cached) return isolate(cached);
        throw e;
      }
    })()
  );
});
