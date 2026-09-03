/* sw.js — app-shell cache + background sync (v1)
 *
 * Served from <base>/sw.js (e.g. /wartung/sw.js), so its scope is <base>/.
 * All paths below are derived from the SW location — no hard-coded prefix.
 */

const CACHE = 'hoersaal-v12';
const BASE = new URL('./', self.location).pathname; // e.g. "/wartung/"
const API_PREFIX = BASE + 'api/';
const SHELL = [
  BASE,
  BASE + 'index.html',
  BASE + 'dashboard.html',
  BASE + 'app-db.js',
  BASE + 'manifest.json',
  BASE + 'icons/icon-192.png',
  BASE + 'icons/icon-mark.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // API calls are never cached — always hit the network.
  if (url.origin === location.origin && url.pathname.startsWith(API_PREFIX)) return;

  // Google Fonts: cache-first runtime cache so the app renders offline.
  if (url.origin === 'https://fonts.googleapis.com' || url.origin === 'https://fonts.gstatic.com') {
    e.respondWith(
      caches.open(CACHE).then((c) =>
        c.match(req).then((hit) =>
          hit || fetch(req).then((res) => { c.put(req, res.clone()); return res; })
        )
      )
    );
    return;
  }

  // Same-origin assets under our scope: network-first (so `git pull`-Updates
  // sofort ankommen), Cache nur als Offline-Fallback.
  if (url.origin === location.origin && url.pathname.startsWith(BASE)) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() =>
          caches.match(req).then((hit) => hit || caches.match(BASE + 'index.html'))
        )
    );
  }
});

/* ─── Background sync: push locally-pending Wartungen ─────────────────── */
self.addEventListener('sync', (e) => {
  if (e.tag === 'sync-wartungen') e.waitUntil(pushPending());
});

self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'sync') e.waitUntil(pushPending());
});

function openIdb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('hoersaalwartung', 1);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function putRecord(d, rec) {
  return new Promise((resolve, reject) => {
    const tx = d.transaction('wartungen', 'readwrite');
    const p = tx.objectStore('wartungen').put(rec);
    p.onsuccess = () => resolve();
    p.onerror = () => reject(p.error);
  });
}

function pushPending() {
  return openIdb().then((d) => {
    if (!d.objectStoreNames.contains('wartungen')) return;
    return new Promise((resolve) => {
      const all = d.transaction('wartungen', 'readonly').objectStore('wartungen').getAll();
      all.onerror = () => resolve();
      all.onsuccess = () => {
        const pending = (all.result || []).filter((w) => w.syncState === 'pending');
        const chain = pending.reduce(
          (p, w) =>
            p.then(() =>
              fetch(API_PREFIX + 'wartungen/' + encodeURIComponent(w.id), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify(w),
              })
                .then((r) => {
                  if (!r.ok) throw new Error('push HTTP ' + r.status);
                  return r.json();
                })
                .then((res) => {
                  const stored = (res && res.wartung) || w;
                  stored.syncState = 'synced';
                  return putRecord(d, stored);
                })
            ),
          Promise.resolve()
        );
        resolve(
          chain
            .then(() => self.clients.matchAll())
            .then((cs) => cs.forEach((c) => c.postMessage({ type: 'synced' })))
            .catch((err) => console.warn('bg push failed:', err))
        );
      };
    });
  });
}
