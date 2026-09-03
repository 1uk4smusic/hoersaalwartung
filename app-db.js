/* app-db.js — local IndexedDB store + offline sync engine (v1)
 *
 * Replaces the old localStorage layer. Every Wartung is written locally first
 * (works offline) and pushed to the server as soon as a connection is available.
 *
 * Public globals (no build step):
 *   loadConfig()                 -> Promise<{version, raeume, checkliste}>
 *   createWartung(raum, person, checkliste) -> wartung object (not yet persisted)
 *   saveWartung(wartung)         -> Promise<wartung>  (persists locally + triggers sync)
 *   getAllWartungen()            -> Promise<wartung[]>
 *   syncNow()                    -> Promise<void>
 *
 * A `wartung-sync` event is dispatched on `window` after every sync attempt.
 */
(function () {
  'use strict';

  var IDB_NAME = 'hoersaalwartung';
  var IDB_VERSION = 1;
  var S_WARTUNGEN = 'wartungen';
  var S_META = 'meta';

  /* ─── IndexedDB helpers ─────────────────────────────────────────────── */
  var _dbPromise = null;
  function db() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise(function (resolve, reject) {
      var req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = function (e) {
        var d = e.target.result;
        if (!d.objectStoreNames.contains(S_WARTUNGEN)) {
          var os = d.createObjectStore(S_WARTUNGEN, { keyPath: 'id' });
          os.createIndex('syncState', 'syncState', { unique: false });
          os.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!d.objectStoreNames.contains(S_META)) {
          d.createObjectStore(S_META, { keyPath: 'k' });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return _dbPromise;
  }

  function reqP(r) {
    return new Promise(function (res, rej) {
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { rej(r.error); };
    });
  }
  function store(name, mode) {
    return db().then(function (d) { return d.transaction(name, mode).objectStore(name); });
  }
  function idbGetAll(name) { return store(name, 'readonly').then(function (os) { return reqP(os.getAll()); }); }
  function idbGet(name, key) { return store(name, 'readonly').then(function (os) { return reqP(os.get(key)); }); }
  function idbPut(name, val) { return store(name, 'readwrite').then(function (os) { return reqP(os.put(val)); }); }

  function metaGet(k) { return idbGet(S_META, k).then(function (row) { return row ? row.v : null; }); }
  function metaSet(k, v) { return idbPut(S_META, { k: k, v: v }); }

  // fetch with a hard timeout, sonst kann ein hängender Request die Sync-Sperre
  // (_syncing) dauerhaft blockieren (typisch beim Wechsel offline -> online).
  function fetchT(url, opts, ms) {
    opts = opts || {};
    if (typeof AbortController === 'undefined') return fetch(url, opts);
    var ac = new AbortController();
    var t = setTimeout(function () { ac.abort(); }, ms || 12000);
    opts.signal = ac.signal;
    return fetch(url, opts).then(
      function (r) { clearTimeout(t); return r; },
      function (e) { clearTimeout(t); throw e; }
    );
  }

  /* ─── Config ────────────────────────────────────────────────────────── */
  // Fetch from the server; fall back to the last cached copy when offline.
  function loadConfig() {
    return fetchT('api/config', { credentials: 'same-origin' })
      .then(function (r) {
        if (!r.ok) throw new Error('config HTTP ' + r.status);
        return r.json();
      })
      .then(function (cfg) { return metaSet('config', cfg).then(function () { return cfg; }); })
      .catch(function (err) {
        return metaGet('config').then(function (cached) {
          if (cached) return cached;
          throw err;
        });
      });
  }

  /* ─── Wartungen ─────────────────────────────────────────────────────── */
  function newId() {
    if (self.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return 'w_' + Date.now() + '_' + Math.random().toString(16).slice(2);
  }

  function createWartung(raum, person, checkliste) {
    var now = new Date().toISOString();
    return {
      id: newId(),
      raum: raum,
      person: person,
      datum: now,
      abgeschlossen: false,
      updatedAt: now,
      syncState: 'pending',
      sections: (checkliste || []).map(function (sec) {
        return {
          key: sec.key,
          label: sec.label,
          items: sec.items.map(function (text, i) {
            // photos: Lean-Variante v1.1 – Array von { id, dataUrl, ts }, das Bild
            // steckt als base64-JPEG direkt im Wartungs-JSON (kein eigener
            // Upload). UPGRADE-PFAD: auf einen separaten IndexedDB-Store +
            // PUT /api/wartungen/:id/photos/:pid (Datei unter data/photos/) +
            // Lazy-Load im Dashboard umziehen; eine Migration wandelt
            // photos[].dataUrl -> photos[].src. Das Array + die pro-Foto-id
            // machen diesen Umzug rückwärtskompatibel.
            return { id: sec.key + '_' + i, text: text, status: null, fehler: '', photos: [] };
          }),
        };
      }),
    };
  }

  function saveWartung(wartung) {
    wartung.updatedAt = new Date().toISOString();
    wartung.syncState = 'pending';
    return idbPut(S_WARTUNGEN, wartung).then(function () {
      requestSync();
      return wartung;
    });
  }

  function getAllWartungen() { return idbGetAll(S_WARTUNGEN); }

  // Soft-Delete: als Tombstone (deleted:true) markieren und synchronisieren,
  // damit die Löschung auch auf anderen Geräten ankommt. Der Push läuft über
  // den normalen PUT-Upsert (Pflichtfelder raum/person/sections bleiben drin).
  function deleteWartung(id) {
    return idbGet(S_WARTUNGEN, id).then(function (w) {
      if (!w) return;
      w.deleted = true;
      w.updatedAt = new Date().toISOString();
      w.syncState = 'pending';
      return idbPut(S_WARTUNGEN, w).then(function () { requestSync(); });
    });
  }

  /* ─── Sync engine ───────────────────────────────────────────────────── */
  var _syncing = false;

  function syncNow() {
    if (_syncing) return Promise.resolve();
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return Promise.resolve();
    _syncing = true;
    var finished = false;
    var finish = function () {
      if (finished) return;
      finished = true;
      _syncing = false;
      if (typeof window !== 'undefined') window.dispatchEvent(new Event('wartung-sync'));
    };
    var wd = setTimeout(finish, 45000); // Watchdog: Sperre nie zu lange halten
    return pushPending()
      .then(pullChanges)
      .catch(function (e) { if (typeof console !== 'undefined') console.warn('sync failed:', e); })
      .then(function () { clearTimeout(wd); finish(); });
  }

  function pushPending() {
    return idbGetAll(S_WARTUNGEN).then(function (all) {
      var pending = all.filter(function (w) { return w.syncState === 'pending'; });
      return pending.reduce(function (chain, w) {
        return chain.then(function () {
          return fetchT('api/wartungen/' + encodeURIComponent(w.id), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify(w),
          }, 25000) // großzügiger: der Body kann Fotos (base64) enthalten
            .then(function (r) {
              if (!r.ok) throw new Error('push HTTP ' + r.status);
              return r.json();
            })
            .then(function (res) {
              var stored = (res && res.wartung) || w;
              stored.syncState = 'synced';
              return idbPut(S_WARTUNGEN, stored);
            });
        });
      }, Promise.resolve());
    });
  }

  function pullChanges() {
    return metaGet('lastSync').then(function (since) {
      var url = 'api/wartungen' + (since ? '?since=' + encodeURIComponent(since) : '');
      return fetchT(url, { credentials: 'same-origin' })
        .then(function (r) {
          if (!r.ok) throw new Error('pull HTTP ' + r.status);
          return r.json();
        })
        .then(function (res) {
          var list = (res && res.wartungen) || [];
          return list
            .reduce(function (chain, remote) {
              return chain.then(function () {
                return idbGet(S_WARTUNGEN, remote.id).then(function (local) {
                  // A local copy still waiting to be pushed always wins.
                  if (local && local.syncState === 'pending') return;
                  remote.syncState = 'synced';
                  return idbPut(S_WARTUNGEN, remote);
                });
              });
            }, Promise.resolve())
            .then(function () {
              if (res && res.serverTime) return metaSet('lastSync', res.serverTime);
            });
        });
    });
  }

  // Prefer a real Background Sync (fires even after the app is closed);
  // always also try an immediate sync while the page is open.
  function requestSync() {
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && 'SyncManager' in self) {
      navigator.serviceWorker.ready
        .then(function (reg) { return reg.sync.register('sync-wartungen'); })
        .catch(function () { /* falls through to syncNow below */ });
    }
    syncNow();
  }

  /* ─── Triggers ──────────────────────────────────────────────────────── */
  if (typeof window !== 'undefined') {
    // Nach dem Online-Wechsel ist der erste Versuch oft zu früh (DNS/Route noch
    // nicht bereit) -> ein kurzer Nachschlag über die nächsten ~15 s.
    window.addEventListener('online', function () {
      syncNow();
      setTimeout(syncNow, 3000);
      setTimeout(syncNow, 8000);
      setTimeout(syncNow, 15000);
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) syncNow();
    });
    setInterval(function () { syncNow(); }, 15000);

    if (navigator.serviceWorker) {
      navigator.serviceWorker.addEventListener('message', function (e) {
        if (e.data && e.data.type === 'synced') window.dispatchEvent(new Event('wartung-sync'));
      });
    }
    syncNow();
  }

  /* ─── Exports ───────────────────────────────────────────────────────── */
  self.loadConfig = loadConfig;
  self.createWartung = createWartung;
  self.saveWartung = saveWartung;
  self.getAllWartungen = getAllWartungen;
  self.deleteWartung = deleteWartung;
  self.syncNow = syncNow;
})();
