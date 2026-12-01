const CACHE = 'poly-drop-shell-v1';
const PREFIX = 'poly-drop-shell-';
const ROOT = new URL('./', self.location.href);
const ASSETS = [
  './index.html', './styles.css', './app.js', './cloud.js', './feed.js', './outbox.js',
  './archive.js', './vendor/supabase.js', './manifest.webmanifest', './assets/icons.svg',
  './assets/icon-180.png', './assets/icon-192.png', './assets/icon-512.png',
].map(path => new URL(path, ROOT).href);
const CONFIG = new URL('./config.js', ROOT).href;
const INDEX = new URL('./index.html', ROOT).href;

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(async cache => {
    await cache.addAll([...ASSETS, CONFIG].map(url => new Request(url, { cache: 'reload' })));
    await self.skipWaiting();
  }));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(async names => {
    await Promise.all(names.filter(name => name.startsWith(PREFIX) && name !== CACHE).map(name => caches.delete(name)));
    await self.clients.claim();
  }));
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || !request.url.startsWith(ROOT.href)) return;
  const url = new URL(request.url);
  url.search = '';
  url.hash = '';
  const page = request.mode === 'navigate' && (url.href === ROOT.href || url.href === INDEX);
  if (!page && url.href !== CONFIG && !ASSETS.includes(url.href)) return;
  const key = page ? INDEX : url.href;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // Let GitHub Pages deliver redeploys and updated public configuration immediately.
    try {
      const response = await fetch(request, { cache: page || key === CONFIG ? 'no-cache' : 'default' });
      if (response.ok) await cache.put(key, response.clone());
      return response;
    } catch {
      return await cache.match(key) || Response.error();
    }
  })());
});
