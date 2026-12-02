// Browser Service Worker for iOS & Web Push Notifications (GitHub Pages compatible)
const SW_VERSION = "kayla-sw-v2";

self.addEventListener("install", (event) => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let data = {};

  if (event.data) {
    try {
      data = event.data.json();
    } catch (e) {
      data = { title: "Kayla Tracker", body: event.data.text() };
    }
  } else {
    data = { title: "Kayla Tracker Alert", body: "You have a new reminder." };
  }

  const title = (data.title && String(data.title).trim()) || "Kayla Tracker";
  const body = (data.body && String(data.body).trim()) || "Tap to open Kayla Tracker.";
  const targetUrl = data.url || self.registration.scope || "./";

  const options = {
    body,
    icon: "https://cdn-icons-png.flaticon.com/512/3081/3081905.png",
    badge: "https://cdn-icons-png.flaticon.com/512/3081/3081905.png",
    vibrate: [200, 100, 200],
    tag: data.tag || "kayla-alert",
    renotify: true,
    timestamp: data.timestamp || Date.now(),
    data: { url: targetUrl }
  };

  event.waitUntil(
    self.registration.showNotification(title, options)
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const scopeUrl = self.registration.scope || "/";
  const targetUrl = (event.notification.data && event.notification.data.url) || scopeUrl;

  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url && client.url.startsWith(scopeUrl) && "focus" in client) {
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});
