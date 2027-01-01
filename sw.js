const VERSION = 18;
// The build embeds release metadata. Direct source previews use a separate cache.
const release = self.SHELL_RELEASE;
const CACHE_PREFIX = 'offersignal-v';
const CACHE = `${CACHE_PREFIX}${VERSION}-${release?.id || 'dev'}`;

function isOlderShell(name) {
  if (!name.startsWith(CACHE_PREFIX)) return false;
  const suffix = name.slice(CACHE_PREFIX.length);
  const match = /^([1-9][0-9]*)(?:-(?:dev|[a-f0-9]{64}))?$/.exec(suffix);
  return match && Number(match[1]) <= VERSION && name !== CACHE;
}

const ASSETS = release ? Object.keys(release.integrity) : [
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

// A static host can return its HTML fallback with status 200 for a missing module.
const CONTENT_TYPES = {
  js: ['text/javascript', 'application/javascript'],
  css: ['text/css'],
  webmanifest: ['application/manifest+json', 'application/json'],
  svg: ['image/svg+xml'],
  png: ['image/png'],
};

function canCache(response, path) {
  const expected = SHELL_PATHS.has(path) ? ['text/html'] : CONTENT_TYPES[path.split('.').pop()];
  const type = (response.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (!expected?.includes(type)) return false;

  const policy = response.headers.get('Cache-Control') || '';
  return response.status === 200 && response.type === 'basic'
    && !response.redirected && !/\b(no-store|private)\b/i.test(policy);
}

async function installShell() {
  const entries = await Promise.all(ASSETS.map(async (asset) => {
    const request = new Request(new URL(asset, self.location.href), {
      redirect: 'error',
      cache: 'reload',
      integrity: release?.integrity[asset] || '',
    });
    const response = await fetch(request);
    if (!canCache(response, new URL(request.url).pathname)) throw new Error('Static asset is not cacheable');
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
          .filter(isOlderShell)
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

    // A gateway can be unreachable even while the device reports being online.
    if (!url.search && !response.redirected && [502, 503, 504].includes(response.status)) {
      try {
        return (await offlineAsset(key, navigation)) || response;
      } catch {
        return response;
      }
    }

    // Only a complete installation may change the offline release.
    return response;
  })());
});
