// Service worker: lưu sẵn giao diện app để mở được khi không có mạng.
const VERSION = 'dyt-v1.3.3';
const SHELL = [
  './',
  'index.html',
  'style.css',
  'app.js',
  'db.js',
  'convert.js',
  'player.js',
  'util.js',
  'encoder-worker.js',
  'lame.min.js',
  'manifest.webmanifest',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' = luôn lấy bản mới từ máy chủ, bỏ qua bộ nhớ đệm HTTP của trình duyệt,
  // để bản cập nhật không bị trộn file cũ với file mới.
  e.waitUntil(
    caches.open(VERSION)
      .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // ảnh bìa, oEmbed: để trình duyệt tự xử lý
  if (url.pathname.endsWith('/ashell/ytdl.py')) return; // luôn lấy bản mới nhất
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => {
      // Có bản lưu: trả ngay, đồng thời cập nhật nền khi có mạng.
      // cache: 'no-cache' = luôn hỏi lại máy chủ (không dùng bản HTTP cũ tới 10 phút).
      const net = fetch(req, { cache: 'no-cache' }).then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(req, copy));
        }
        return res;
      }).catch(() => null);
      if (hit) { e.waitUntil(net); return hit; }
      return net.then((res) => res || (req.mode === 'navigate' ? caches.match('index.html') : Response.error()));
    }),
  );
});
