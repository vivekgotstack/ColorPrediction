self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));

self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data?.json() ?? {}; } catch { /* Show a generic notification. */ }
  const headings = {
    round: "Chroma round result", withdrawal: "Chroma withdrawal update",
    maintenance: "Chroma maintenance alert", newsletter: "Chroma newsletter",
  };
  const headingsTitle = Object.hasOwn(headings, data.kind) ? headings[data.kind] : "Chroma update";
  event.waitUntil(self.registration.showNotification(data.admin === true ? "Chroma control room" : headingsTitle, {
    body: "Open Chroma to view the update.",
    icon: "/chroma-192.png",
    tag: Number.isSafeInteger(data.id) ? `chroma-${data.id}` : "chroma-update",
    data: { admin: data.admin === true },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.admin ? "/?panel=admin" : "/?panel=inbox", self.location.origin);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin !== target.origin) continue;
      const navigated = await client.navigate(target.href);
      if (navigated) return navigated.focus();
    }
    return self.clients.openWindow(target.href);
  })());
});
