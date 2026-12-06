/* 白日梦导演台 · Service Worker（离线可用） */
const CACHE = 'bdm-v93-env-image-3d';
const ASSETS = [
  './',
  './index.html',
  './guide.html',
  './css/style.css',
  './css/miaoning.css',
  './css/ai-director.css',
  './css/ai3d.css',
  './js/app.js',
  './js/views-ai.js',
  './js/smart-presets.js',
  './js/views-ai3d.js',
  './js/ai-director.js',
  './js/director-plan.js',
  './js/space-parse.js',
  './js/mn-props-extra.js',
  './js/data.js',
  './js/tutorial-data.js',
  './js/store.js',
  './js/ui.js',
  './js/cameraSim.js',
  './js/breakdown.js',
  './js/continuity.js',
  './js/views-core.js',
  './js/views-stage.js',
  './js/views-player.js',
  './js/views-tools.js',
  './js/builder.js',
  './js/auto-build.js',
  './js/mn-grid.js',
  './js/mn-icons.js',
  './js/mn-rules.js',
  './js/mn-props.js',
  './js/mn-layout.js',
  './js/import-shots.js',
  './js/h3-parse.js',
  './js/env-import.js',
  './js/env-import-ui.js',
  './js/env-to-space.js',
  './js/tear-down.js',
  './js/views-teardown.js',
  './js/ai-scene.js',
  './js/miaoning.js',
  './js/miaoning3d.js',
  './js/miaoning_m3.js',
  './js/mn-stage.js',
  './js/mn-agent.js',
  './manifest.webmanifest',
  './icon.svg',
];

self.addEventListener('install', e => {
  // cache:'reload' 绕过 HTTP 缓存（GitHub Pages max-age=600 会把旧文件灌进新缓存）
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS.map(a => new Request(a, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  if (e.request.method !== 'GET') return;
  // 网络优先：在线永远拿最新代码，离线回落缓存
  e.respondWith(
    fetch(e.request).then(res => {
      if (res.ok) caches.open(CACHE).then(c => c.put(e.request, res.clone()));
      return res;
    }).catch(() => caches.match(e.request).then(hit => hit || caches.match('./index.html')))
  );
});
