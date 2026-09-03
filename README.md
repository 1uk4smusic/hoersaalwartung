# Hörsaalwartung

Offline-fähige PWA für die Wartung der Hörsäle (TU Kaiserslautern). HiWis arbeiten
vor Ort eine Checkliste ab; Einträge werden lokal gespeichert und synchronisieren
sich automatisch mit dem Server, sobald das Gerät wieder online ist.

## Aufbau

```
public/     Frontend (statisch, kein Build-Step)
  index.html      Wartungs-App (die PWA)
  dashboard.html  Übersicht aller Wartungen
  app-db.js       IndexedDB-Speicher + Sync-Engine
  sw.js           Service Worker (App-Shell-Cache + Background Sync)
  manifest.json   PWA-Manifest
server/     Backend (Node + Fastify + SQLite)
  server.js
  config.default.json   Räume + Checkliste (einmaliges Seeding in die DB)
Dockerfile, docker-compose.yml
```

Daten liegen in einer SQLite-Datei (`DB_PATH`, im Container `/data/wartung.db`,
per Volume persistiert).

## Lokal starten (ohne Docker)

```bash
cd server
npm install
DB_PATH=../data/wartung.db npm start
# -> http://localhost:3000
```

Ohne gesetzte `APP_USER` / `APP_PASSWORD` läuft der Server ohne Authentifizierung
(nur für lokale Entwicklung).

## Mit Docker

```bash
cp .env.example .env      # APP_PASSWORD setzen
docker compose up -d --build
```

Die App läuft dann auf `http://<host>:${APP_PORT:-3000}`. Für die PWA-Installation
in Chrome muss sie über **HTTPS** erreichbar sein – TLS terminiert der vorhandene
Reverse-Proxy.

## API

| Methode | Pfad                     | Zweck |
|---------|--------------------------|-------|
| GET     | `/api/health`            | Healthcheck (ohne Auth) |
| GET     | `/api/config`            | Räume + Checkliste |
| GET     | `/api/wartungen?since=`  | Delta-Abgleich (alle Einträge seit Zeitstempel) |
| PUT     | `/api/wartungen/:id`     | Wartung anlegen/aktualisieren (idempotent) |

Alles außer `/api/health` liegt hinter HTTP Basic Auth (`APP_USER` / `APP_PASSWORD`).

## Sync-Modell

- Jede Wartung bekommt clientseitig eine UUID und wird sofort in IndexedDB
  geschrieben (`syncState: pending`).
- Push-Versuche: beim Speichern, bei `online`, bei Tab-Fokus, alle 30 s und via
  Background Sync (auch nach dem Schließen der App).
- Der Server ist maßgeblich für `updatedAt`. Konfliktauflösung: Last-Write-Wins.
  Eine Wartung wird komplett auf einem Gerät erfasst und erst am Ende übertragen,
  echte Konflikte treten daher praktisch nicht auf.
- Historische Protokolle bleiben stabil, weil jede Wartung ihre eigene Kopie der
  Checkliste speichert.

## Roadmap

- **v1.1**: Admin-Login im Dashboard zum Bearbeiten von Räumen + Checkliste
  (`PUT /api/config`), Raster-Icons (192/512 + maskable), automatische DB-Backups.
