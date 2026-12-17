const CACHE_PREFIX = 'offersignal-';
const CACHE = `${CACHE_PREFIX}v10`;
const ASSETS = [
  './',
  './index.html',
  './config.js',
  './styles.css',
  './app.js',
  './logic.js',
  './team-api.js',
  './manifest.webmanifest',
  './assets/offersignal-bg.svg',
  './assets/icon-192.png',
  './assets/icon-512.png',
];

const APP_ORIGIN = self.location.origin;
const ASSET_PATHS = new Set(
  ASSETS.map((asset) => new URL(asset, self.location.href).pathname),
);
const SHELL_PATHS = new Set([
  new URL('./', self.location.href).pathname,
  new URL('./index.html', self.location.href).pathname,
]);

function isAppRequest(request) {
  const url = new URL(request.url);
  return (
    url.origin === APP_ORIGIN
    && (url.protocol === 'http:' || url.protocol === 'https:')
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => {
        self.skipWaiting();
      }),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE)
          .map((key) => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET' || !isAppRequest(event.request)) {
    return;
  }

  const url = new URL(event.request.url);
  const isStaticAsset = ASSET_PATHS.has(url.pathname);
  const isAppNavigation = event.request.mode === 'navigate'
    && SHELL_PATHS.has(url.pathname);

  // Keep dynamic/API routes and unrelated same-origin paths out of this cache.
  if (!isStaticAsset && !isAppNavigation) {
    return;
  }

  const cacheKey = new Request(new URL(url.pathname, APP_ORIGIN));

  // Prefer the current deployment while online, then use the scoped app-shell
  // cache when the network is unavailable. This prevents installed clients
  // from remaining indefinitely on stale safety or privacy guidance.
  event.respondWith((async () => {
    let response;
    try {
      response = await fetch(event.request);
    } catch {
      const cached = await caches.match(cacheKey);
      if (cached) {
        return cached;
      }
      if (isAppNavigation) {
        return (await caches.match(new URL('./index.html', self.location.href).pathname))
          || Response.error();
      }
      return Response.error();
    }

    if (response.ok && response.type === 'basic') {
      try {
        const cache = await caches.open(CACHE);
        await cache.put(cacheKey, response.clone());
      } catch {
        // A cache quota failure must not hide a valid network response.
      }
    }

    return response;
  })());
});
