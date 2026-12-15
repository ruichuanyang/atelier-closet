const SHELL_CACHE = 'atelier-shell-v2';
const MEDIA_CACHE = 'atelier-media-v2';

const SHELL_FILES = [
  './',
  './index.html',
  './manifest.json',
  './static/css/style.css',
  './static/js/app.js',
  './static/icons/icon-192.png',
  './static/icons/icon-512.png',
  './static/icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(async (cache) => {
      for (const rel of SHELL_FILES) {
        try {
          await cache.add(new URL(rel, self.registration.scope).href);
        } catch (_) {}
      }
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== SHELL_CACHE && k !== MEDIA_CACHE)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

// 接收前端发来的图片列表，静默后台预缓存全部缩略图（确保断网/关机后 200 件库存全部可离线查看）
self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'PRECACHE_MEDIA' && Array.isArray(data.urls)) {
    event.waitUntil(
      caches.open(MEDIA_CACHE).then(async (cache) => {
        const validSet = new Set();
        for (const rawUrl of data.urls) {
          try {
            const absUrl = new URL(rawUrl, self.registration.scope).href;
            validSet.add(absUrl);
            const hit = await cache.match(absUrl);
            if (!hit) {
              const resp = await fetch(absUrl);
              if (resp.ok) await cache.put(absUrl, resp);
            }
          } catch (_) {}
        }
        // 清理已删除衣物的过期缓存
        const existing = await cache.keys();
        for (const req of existing) {
          if (!validSet.has(req.url)) {
            await cache.delete(req);
          }
        }
      })
    );
  }
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // 动态 API 不由 SW 拦截缓存（离线降级由 app.js 的本地快照接管）
  if (url.pathname.includes('/api/')) return;

  // 衣物白底图片：缓存优先，保证 200 件库存秒开 & 断网可读
  if (url.pathname.includes('/media/')) {
    event.respondWith(
      caches.open(MEDIA_CACHE).then(async (cache) => {
        const cached = await cache.match(event.request);
        if (cached) return cached;
        try {
          const resp = await fetch(event.request);
          if (resp.ok) cache.put(event.request, resp.clone());
          return resp;
        } catch (err) {
          return cached || Response.error();
        }
      })
    );
    return;
  }

  // 页面壳与云端静态数据 closet-data.json：网络优先，离线/断网无缝回退缓存
  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp.ok) {
          const clone = resp.clone();
          caches.open(SHELL_CACHE).then((cache) => cache.put(event.request, clone));
        }
        return resp;
      })
      .catch(async () => {
        const cached = await caches.match(event.request);
        if (cached) return cached;
        // 导航请求兜底返回首页壳
        if (event.request.mode === 'navigate') {
          return (
            (await caches.match(new URL('./', self.registration.scope).href)) ||
            (await caches.match(new URL('./index.html', self.registration.scope).href))
          );
        }
        return Response.error();
      })
  );
});
