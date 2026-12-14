// The Rolling Green Room service worker — caches the app shell so the
// installed PWA opens fast and works briefly offline. Live data (Supabase)
// is never cached.
const CACHE = "rgr-shell-v1";
const SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./manifest.webmanifest",
  "./icon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Never cache API/auth/realtime traffic or non-GET requests.
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  // config.js must always be fresh (it points at the live backend).
  if (url.pathname.endsWith("/config.js")) return;

  if (event.request.mode === "navigate") {
    // Network first for pages, fall back to the cached shell offline.
    event.respondWith(
      fetch(event.request).catch(() => caches.match("./index.html"))
    );
    return;
  }
  // Cache first for static shell assets, refresh in the background.
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return res;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
