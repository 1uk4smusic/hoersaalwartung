# Hörsaalwartung

Offline-fähige PWA für die Wartung der Hörsäle (TU Kaiserslautern). HiWis arbeiten
vor Ort eine Checkliste ab; Einträge werden lokal gespeichert und synchronisieren
sich automatisch mit dem Server, sobald das Gerät wieder online ist.

Läuft als Unterpfad **`/wartung`** auf einem bestehenden **Apache-Server mit PHP**
(kein Docker, kein Node, kein Build-Step).

## Aufbau

```
index.html          Wartungs-App (die PWA)
dashboard.html      Übersicht aller Wartungen
app-db.js           IndexedDB-Speicher + Sync-Engine
sw.js               Service Worker (App-Shell-Cache + Background Sync)
manifest.json       PWA-Manifest
api.php             Front-Controller für /wartung/api/*
lib/db.php          SQLite-Verbindung, Schema, einmaliges Seeding
config.default.json Räume + Checkliste (Startwerte, einmalig in die DB)
.htaccess           Routing + Schutz interner Dateien (+ optional Passwort)
apache/wartung.conf.example   dasselbe als vhost-Block (Alternative zu .htaccess)
data/               wird zur Laufzeit angelegt: data/wartung.db (nicht im Repo)
```

## Voraussetzungen

- Apache mit `mod_rewrite` (und `mod_headers`), erreichbar über **HTTPS**
  (Service Worker / PWA-Installation gehen über reines HTTP nicht).
- PHP ≥ 7.4 mit `pdo_sqlite` (als Apache-Modul oder php-fpm).
- SQLite ≥ 3.24 (für `INSERT … ON CONFLICT`).

## Deployment

```bash
# 1. Dateien nach /var/www/wartung bringen (ohne .git), z. B.
rsync -a --delete --exclude '.git' --exclude 'data' ./ /var/www/wartung/

# 2. Datenverzeichnis anlegen und dem Webserver-User geben
sudo mkdir -p /var/www/wartung/data
sudo chown www-data:www-data /var/www/wartung/data     # RHEL: apache:apache

# 3. Apache: entweder .htaccess zulassen (AllowOverride All für das
#    Verzeichnis) ODER apache/wartung.conf.example in den vhost übernehmen.

# 4. Gemeinsames Passwort setzen
sudo htpasswd -c /etc/apache2/wartung.htpasswd hiwi
#    und den Auth-Block in .htaccess bzw. im vhost aktivieren.

sudo systemctl reload apache2
```

Aufruf danach: `https://<host>/wartung/`

Beim ersten API-Aufruf legt `lib/db.php` `data/wartung.db` an und füllt die
`config`-Tabelle aus `config.default.json`.

## API

Routing macht `.htaccess`: `/wartung/api/<x>` → `api.php?__route=/<x>`.

| Methode | Route              | Zweck |
|---------|-------------------|-------|
| GET     | `/config`          | Räume + Checkliste |
| GET     | `/wartungen?since=`| Delta-Abgleich (alle Einträge seit ISO-Zeitstempel) |
| PUT     | `/wartungen/<id>`  | Wartung anlegen/aktualisieren (idempotent) |

Das gemeinsame Passwort prüft Apache **vor** PHP (`Require valid-user`), es liegt
also vor der gesamten App inkl. API.

## Ansicht-Weiche (Handy vs. Desktop)

Beim Aufruf von `…/wartung/` entscheidet ein kleines Skript in `index.html`:

1. installierte PWA (`display-mode: standalone`) → immer die Wartungs-App
2. gemerkte Wahl in `localStorage` (`hw:preferredView`) → wird befolgt
3. Touch-Gerät mit Viewport < 1024 px → Wartungs-App
4. sonst → Weiterleitung auf `dashboard.html`

`dashboard.html` lässt sich auf jedem Gerät jederzeit direkt über die URL
aufrufen und leitet nie automatisch um.

URL-Parameter: `?view=app` / `?view=dashboard` wählt die Ansicht **und** merkt sie
auf dem Gerät; `?once=1` öffnet die App einmalig ohne Weiche/Merker.

Bewusst **keine** „Gerätetyp"-Abfrage – im Web unzuverlässig (iPadOS meldet
Desktop, „Desktop-Seite anfordern" auf Android ebenso).

## Sync-Modell

- Jede Wartung bekommt clientseitig eine UUID und wird sofort in IndexedDB
  geschrieben (`syncState: pending`).
- Push-Versuche: beim Speichern, bei `online`, bei Tab-Fokus, alle 30 s und via
  Background Sync (auch nach dem Schließen der App).
- Der Server (`api.php`) ist maßgeblich für `updatedAt`. Konfliktauflösung:
  Last-Write-Wins. Eine Wartung wird komplett auf einem Gerät erfasst und erst am
  Ende übertragen, echte Konflikte treten daher praktisch nicht auf.
- Historische Protokolle bleiben stabil, weil jede Wartung ihre eigene Kopie der
  Checkliste speichert.

## Backup

`data/wartung.db` ist eine einzelne Datei. Für ein konsistentes Backup trotz
laufender Schreibzugriffe:

```bash
sqlite3 /var/www/wartung/data/wartung.db ".backup '/pfad/backup/wartung-$(date +%F).db'"
```

## Roadmap

- **v1.1**: Admin-Login im Dashboard zum Bearbeiten von Räumen + Checkliste
  (schreibt die `config`-Tabelle), Raster-Icons (192/512 + maskable).
- Bis dahin Checkliste ändern: `config`-Zeile per SQL aktualisieren oder
  `config.default.json` anpassen und `data/wartung.db` neu anlegen (löscht die
  gespeicherten Wartungen!).
