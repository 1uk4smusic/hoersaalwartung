'use strict';

const path = require('path');
const fs = require('fs');
const Fastify = require('fastify');
const Database = require('better-sqlite3');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'wartung.db');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const APP_USER = process.env.APP_USER || '';
const APP_PASSWORD = process.env.APP_PASSWORD || '';

/* ─── DB ─────────────────────────────────────────────────────────────── */
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS wartungen (
    id            TEXT PRIMARY KEY,
    raum          TEXT NOT NULL,
    person        TEXT NOT NULL,
    datum         TEXT NOT NULL,
    abgeschlossen INTEGER NOT NULL DEFAULT 0,
    updated_at    TEXT NOT NULL,
    data          TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_wartungen_updated ON wartungen(updated_at);

  CREATE TABLE IF NOT EXISTS config (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    data       TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`);

// Seed the config once from config.default.json (values migrated from the old db.js).
(function seedConfig() {
  const row = db.prepare('SELECT 1 FROM config WHERE id = 1').get();
  if (row) return;
  const defPath = path.join(__dirname, 'config.default.json');
  const def = JSON.parse(fs.readFileSync(defPath, 'utf8'));
  db.prepare('INSERT INTO config (id, data, updated_at) VALUES (1, ?, ?)')
    .run(JSON.stringify(def), new Date().toISOString());
  console.log('[seed] config initialised from config.default.json');
})();

const upsertStmt = db.prepare(`
  INSERT INTO wartungen (id, raum, person, datum, abgeschlossen, updated_at, data)
  VALUES (@id, @raum, @person, @datum, @abgeschlossen, @updated_at, @data)
  ON CONFLICT(id) DO UPDATE SET
    raum          = excluded.raum,
    person        = excluded.person,
    datum         = excluded.datum,
    abgeschlossen = excluded.abgeschlossen,
    updated_at    = excluded.updated_at,
    data          = excluded.data
`);

/* ─── Server ─────────────────────────────────────────────────────────── */
const fastify = Fastify({ logger: true, bodyLimit: 2 * 1024 * 1024 });

// Shared-password Basic Auth in front of everything except the health check.
// Disabled only if APP_USER / APP_PASSWORD are both unset (local dev).
fastify.addHook('onRequest', async (req, reply) => {
  if (req.url === '/api/health') return;
  if (!APP_USER || !APP_PASSWORD) return;

  const header = req.headers['authorization'] || '';
  const m = /^Basic\s+(.+)$/i.exec(header);
  if (m) {
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    const user = decoded.slice(0, idx);
    const pass = decoded.slice(idx + 1);
    if (user === APP_USER && pass === APP_PASSWORD) return;
  }
  reply
    .header('WWW-Authenticate', 'Basic realm="Hoersaalwartung"')
    .code(401)
    .send('Authentifizierung erforderlich');
});

fastify.register(require('@fastify/static'), {
  root: PUBLIC_DIR,
  index: ['index.html'],
  wildcard: false,
});

fastify.get('/api/health', async () => ({ ok: true }));

fastify.get('/api/config', async (req, reply) => {
  const row = db.prepare('SELECT data FROM config WHERE id = 1').get();
  if (!row) { reply.code(500); return { error: 'config missing' }; }
  return JSON.parse(row.data);
});

// Delta pull: everything changed since `?since=<ISO>` (all rows if omitted).
fastify.get('/api/wartungen', async (req) => {
  const since = typeof req.query.since === 'string' ? req.query.since : '';
  const serverTime = new Date().toISOString();
  const rows = since
    ? db.prepare('SELECT data FROM wartungen WHERE updated_at > ? ORDER BY updated_at ASC').all(since)
    : db.prepare('SELECT data FROM wartungen ORDER BY updated_at ASC').all();
  return { wartungen: rows.map((r) => JSON.parse(r.data)), serverTime };
});

// Idempotent upsert of one Wartung. Server is authoritative on updated_at.
fastify.put('/api/wartungen/:id', async (req, reply) => {
  const id = req.params.id;
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    reply.code(400);
    return { error: 'invalid body' };
  }
  if (!body.raum || !body.person || !Array.isArray(body.sections)) {
    reply.code(400);
    return { error: 'missing fields (raum, person, sections)' };
  }

  const now = new Date().toISOString();
  const stored = Object.assign({}, body, { id, updatedAt: now });
  delete stored.syncState; // client-only bookkeeping

  upsertStmt.run({
    id,
    raum: String(stored.raum),
    person: String(stored.person),
    datum: String(stored.datum || now),
    abgeschlossen: stored.abgeschlossen ? 1 : 0,
    updated_at: now,
    data: JSON.stringify(stored),
  });

  return { wartung: stored };
});

// Any other GET that is not an API call falls back to the app shell.
fastify.setNotFoundHandler((req, reply) => {
  if (req.method === 'GET' && !req.url.startsWith('/api/')) {
    return reply.sendFile('index.html');
  }
  reply.code(404).send({ error: 'not found' });
});

fastify
  .listen({ port: PORT, host: HOST })
  .then(() => {
    if (!APP_USER || !APP_PASSWORD) {
      fastify.log.warn('APP_USER/APP_PASSWORD not set — running WITHOUT authentication');
    }
    fastify.log.info(`Hörsaalwartung server listening on ${HOST}:${PORT}`);
  })
  .catch((err) => {
    fastify.log.error(err);
    process.exit(1);
  });
