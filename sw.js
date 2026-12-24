const CACHE_PREFIX = 'offersignal-';
const CACHE = `${CACHE_PREFIX}v11`;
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

function canCache(response) {
  const policy = response.headers.get('Cache-Control') || '';
  return response.status === 200 && response.type === 'basic'
    && !response.redirected && !/\b(no-store|private)\b/i.test(policy);
}

async function installShell() {
  const entries = await Promise.all(ASSETS.map(async (asset) => {
    const request = new Request(new URL(asset, self.location.href), { redirect: 'error' });
    const response = await fetch(request);
    if (!canCache(response)) throw new Error('Static asset is not cacheable');
    return [request, response];
  }));
  const cache = await caches.open(CACHE);
  await Promise.all(entries.map(([request, response]) => cache.put(request, response)));
  await self.skipWaiting();
}

self.addEventListener('install', (event) => {
  event.waitUntil(installShell());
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

async function offlineAsset(key, navigation) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(key);
  if (cached) return cached;
  if (navigation) return cache.match(new URL('./index.html', self.location.href));
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Leave API routes and unrelated paths to the network.
  if (event.request.method !== 'GET' || url.origin !== APP_ORIGIN || !ASSET_PATHS.has(url.pathname)) {
    return;
  }

  const navigation = event.request.mode === 'navigate' && SHELL_PATHS.has(url.pathname);
  const key = new URL(url.pathname, APP_ORIGIN);

  event.respondWith((async () => {
    let response;
    try {
      response = await fetch(event.request);
    } catch {
      return (await offlineAsset(key, navigation)) || Response.error();
    }

    // Keep redirects, query variants and private responses out of the canonical shell.
    if (!url.search && canCache(response)) {
      try {
        const cache = await caches.open(CACHE);
        await cache.put(key, response.clone());
      } catch {
        // A cache quota failure must not hide a valid network response.
      }
    }
    return response;
  })());
});
