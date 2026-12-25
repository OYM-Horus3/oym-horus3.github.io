// O&M Horus III · Control de mantenimiento de la PFV Horus III
// Autor y desarrollador: Mariano De Jesús Rodríguez Cartajena (Subgerente de O&M, Horus Energy · Grupo Onyx)
// © 2026 Mariano De Jesús Rodríguez Cartajena. Ver README.md (Autoría y derechos de autor).
// Service worker: guarda la app en el teléfono para que abra sin señal.
const VERSION = 'oym-horus3-v0.23.0';
const APP = ['./', './index.html', './app.css', './app.js', './config.js', './local.js', './util.js',
  './manifest.webmanifest', './vendor/supabase.mjs', './icons/icon-192.png', './icons/icon-512.png', './icons/logo-horus.png', './icons/logo-onyx.png'];
const CDN = 'https://cdn.jsdelivr.net/';

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(APP)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = e.request.url;
  if (e.request.method !== 'GET') return;
  // datos de Supabase: siempre a la red (la app maneja el modo sin conexión)
  if (url.includes('.supabase.co')) return;
  // archivos de la app y librerías: red primero, caché si no hay señal
  if (url.startsWith(self.location.origin) || url.startsWith(CDN)) {
    e.respondWith(
      fetch(e.request, { cache: 'no-cache' }).then(r => {
        if (r.ok) { const copia = r.clone(); caches.open(VERSION).then(c => c.put(e.request, copia)); }
        return r;
      }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('./index.html')))
    );
  }
});

// ---- Notificaciones push
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json(); } catch { d = { titulo: 'O&M Horus III', cuerpo: e.data?.text() || '' }; }
  e.waitUntil(self.registration.showNotification(d.titulo || 'O&M Horus III', {
    body: d.cuerpo || '', icon: './icons/icon-192.png', badge: './icons/icon-192.png',
    tag: d.id, data: { url: d.url || '#/avisos' }, vibrate: [200, 100, 200],
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data?.url || '#/avisos';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    const c = cs.find(x => x.url.startsWith(self.registration.scope));
    if (c) { c.postMessage({ tipo: 'abrir', url }); return c.focus(); }
    return self.clients.openWindow('./' + url);
  }));
});
