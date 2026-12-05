/* 最小 Service Worker：网络优先、缓存兜底，保证可安装与离线回看。不预缓存，避免陈旧。 */
const CACHE = 'open-chatbot-v1'
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  // 只缓存同源 http(s) GET；跳过 chrome-extension 等协议，避免 Cache.put 抛错。
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || !url.protocol.startsWith('http')) return
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        const copy = response.clone()
        caches.open(CACHE).then((cache) => cache.put(event.request, copy))
        return response
      })
      .catch(() =>
        caches.match(event.request).then((cached) => cached ?? new Response('offline', { status: 503 }))
      )
  )
})
