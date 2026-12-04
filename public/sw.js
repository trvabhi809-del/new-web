const CACHE_NAME = "vasudev-fleet-shell-v1";
const APP_SHELL = ["/", "/vasudev-fleet-icon.svg", "/vasudev-logo.webp", "/manifest.webmanifest"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))),
  );
  self.clients.claim();
});

self.addEventListener("push", (event) => {
  const payload = event.data ? event.data.json() : {};
  const count = Number(payload.unreadCount);
  const badge = self.navigator.setAppBadge
    ? (count > 0 ? self.navigator.setAppBadge(count) : self.navigator.clearAppBadge())
    : Promise.resolve();
  event.waitUntil(Promise.all([
    badge,
    self.registration.showNotification(payload.title || "Vasudev Fleet", {
      body: payload.body || "",
      tag: payload.notificationId,
      icon: "/vasudev-fleet-icon.svg",
      data: { link: payload.link || "/" },
    }),
  ]));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const link = event.notification.data?.link || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      const client = clients.find((candidate) => candidate.url.startsWith(self.location.origin));
      if (client) return client.focus().then((focused) => focused.navigate(link));
      return self.clients.openWindow(link);
    }),
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET" || new URL(event.request.url).origin !== self.location.origin) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        return response;
      })
      .catch(() => caches.match(event.request).then((response) => response || caches.match("/"))),
  );
});
