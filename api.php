<?php
// api.php — front controller for /wartung/api/*
//
// Routing is done by .htaccess, which rewrites  /wartung/api/<x>  to
// /wartung/api.php?__route=/<x>  (original query string appended).
//
// Endpoints:
//   GET  /config              -> Räume + Checkliste (JSON from the config table)
//   GET  /wartungen?since=ISO  -> alle Einträge mit updated_at > since (Delta-Pull)
//   PUT  /wartungen/<id>       -> idempotenter Upsert einer Wartung
//
// Authentifizierung (gemeinsames Passwort) macht Apache davor – siehe README.

declare(strict_types=1);

require __DIR__ . '/lib/db.php';

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

$route  = isset($_GET['__route']) ? (string) $_GET['__route'] : '/';
$method = $_SERVER['REQUEST_METHOD'] ?? 'GET';

function send_json(int $code, $payload): void
{
    http_response_code($code);
    echo json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

try {
    $pdo = db();

    // ── GET /config ──────────────────────────────────────────────────────
    if ($method === 'GET' && $route === '/config') {
        $data = $pdo->query('SELECT data FROM config WHERE id = 1')->fetchColumn();
        if ($data === false) {
            send_json(500, ['error' => 'config missing']);
        }
        echo $data; // already valid JSON
        exit;
    }

    // ── GET /wartungen?since= ────────────────────────────────────────────
    if ($method === 'GET' && $route === '/wartungen') {
        $since = isset($_GET['since']) ? (string) $_GET['since'] : '';
        $serverTime = hw_now_iso();

        if ($since !== '') {
            $stmt = $pdo->prepare(
                'SELECT data FROM wartungen WHERE updated_at > ? ORDER BY updated_at ASC'
            );
            $stmt->execute([$since]);
        } else {
            $stmt = $pdo->query('SELECT data FROM wartungen ORDER BY updated_at ASC');
        }
        $rows = $stmt->fetchAll(PDO::FETCH_COLUMN);

        // Each row is a valid JSON object → stitch them into an array directly.
        echo '{"wartungen":[' . implode(',', $rows) . '],'
           . '"serverTime":' . json_encode($serverTime) . '}';
        exit;
    }

    // ── PUT /wartungen/<id> ──────────────────────────────────────────────
    if ($method === 'PUT' && preg_match('#^/wartungen/([^/]+)$#', $route, $m)) {
        $id = $m[1];

        $raw  = file_get_contents('php://input');
        $body = json_decode($raw, true);
        if (!is_array($body)) {
            send_json(400, ['error' => 'invalid body']);
        }
        if (
            empty($body['raum']) || empty($body['person'])
            || !isset($body['sections']) || !is_array($body['sections'])
        ) {
            send_json(400, ['error' => 'missing fields (raum, person, sections)']);
        }

        $now = hw_now_iso();
        $body['id']        = $id;
        $body['updatedAt'] = $now;      // server is authoritative
        unset($body['syncState']);      // client-only bookkeeping

        $data = json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);

        $stmt = $pdo->prepare(
            'INSERT INTO wartungen (id, raum, person, datum, abgeschlossen, updated_at, data)
             VALUES (:id, :raum, :person, :datum, :abg, :ua, :data)
             ON CONFLICT(id) DO UPDATE SET
                raum          = excluded.raum,
                person        = excluded.person,
                datum         = excluded.datum,
                abgeschlossen = excluded.abgeschlossen,
                updated_at    = excluded.updated_at,
                data          = excluded.data'
        );
        $stmt->execute([
            ':id'     => $id,
            ':raum'   => (string) $body['raum'],
            ':person' => (string) $body['person'],
            ':datum'  => (string) ($body['datum'] ?? $now),
            ':abg'    => !empty($body['abgeschlossen']) ? 1 : 0,
            ':ua'     => $now,
            ':data'   => $data,
        ]);

        send_json(200, ['wartung' => $body]);
    }

    send_json(404, ['error' => 'not found']);
} catch (Throwable $e) {
    error_log('[wartung api] ' . $e->getMessage());
    send_json(500, ['error' => 'server error']);
}
