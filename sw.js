// Hisaab's service worker: lets phones install the site as an app and shows push notifications.
// shortcut: no offline cache, since every screen needs the database anyway; add one if offline viewing is wanted.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

// A message from supabase/functions/notify: { title, body, tag, url }.
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json(); } catch { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Hisaab', {
    body: d.body || '', tag: d.tag, icon: 'icon-192.png', badge: 'icon-badge.png', data: { url: d.url || './#home' },
  }));
});

// Tapping it opens Hisaab, reusing an open window when there is one.
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => {
    const w = ws.find(x => x.url.startsWith(self.registration.scope));
    return w ? w.focus().then(f => f.navigate ? f.navigate(url) : f) : self.clients.openWindow(url);
  }));
});
