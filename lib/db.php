<?php
// lib/db.php — SQLite connection, schema and one-time config seeding.

declare(strict_types=1);

function hw_data_dir(): string
{
    return dirname(__DIR__) . '/data';
}

function hw_now_iso(): string
{
    // Matches JavaScript's new Date().toISOString(): 2026-09-03T08:00:00.123Z
    return (new DateTime('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
}

function db(): PDO
{
    static $pdo = null;
    if ($pdo instanceof PDO) {
        return $pdo;
    }

    $dir = hw_data_dir();
    if (!is_dir($dir)) {
        @mkdir($dir, 0775, true);
    }

    $pdo = new PDO('sqlite:' . $dir . '/wartung.db');
    $pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
    $pdo->exec('PRAGMA journal_mode = WAL');
    $pdo->exec('PRAGMA busy_timeout = 5000');
    $pdo->exec('PRAGMA foreign_keys = ON');

    $pdo->exec(
        'CREATE TABLE IF NOT EXISTS wartungen (
            id            TEXT PRIMARY KEY,
            raum          TEXT NOT NULL,
            person        TEXT NOT NULL,
            datum         TEXT NOT NULL,
            abgeschlossen INTEGER NOT NULL DEFAULT 0,
            updated_at    TEXT NOT NULL,
            data          TEXT NOT NULL
        )'
    );
    $pdo->exec('CREATE INDEX IF NOT EXISTS idx_wartungen_updated ON wartungen(updated_at)');

    $pdo->exec(
        'CREATE TABLE IF NOT EXISTS config (
            id         INTEGER PRIMARY KEY CHECK (id = 1),
            data       TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )'
    );

    // Seed the config once from config.default.json (values migrated from the old db.js).
    $has = $pdo->query('SELECT 1 FROM config WHERE id = 1')->fetchColumn();
    if ($has === false) {
        $default = file_get_contents(dirname(__DIR__) . '/config.default.json');
        if ($default === false) {
            throw new RuntimeException('config.default.json not readable');
        }
        $stmt = $pdo->prepare('INSERT INTO config (id, data, updated_at) VALUES (1, ?, ?)');
        $stmt->execute([$default, hw_now_iso()]);
    }

    return $pdo;
}
