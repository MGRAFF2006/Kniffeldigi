# Entwicklung und Betrieb

## Tests

```bash
npm test             # Regeln, Protokoll, Persistenz und API; startet einen eigenen Testserver
npm run test:unit    # Nur Regel-, Protokoll- und Persistenztests, ohne Server
npm run check:deploy # Worker-Bundle prüfen, ohne Deployment
```

Die Tests brauchen Node.js 22.19+ (Mindestversion von Wrangler), Bash und curl. Der API-Test startet einen
Server auf Port `18788` mit einer temporären D1-Datenbank; die Entwicklungsdaten bleiben unberührt.
Bei belegtem Port: `TEST_PORT=18789 npm run test:api`. Gegen einen schon laufenden Server:
`BASE=http://localhost:8788 node tests/api.test.mjs`.

### Browser-Test

Ein Smoke-Test spielt einen analogen Kniffel-Abend in headless Chromium durch: Spiel anlegen, zweiter Spieler tritt per Code bei, beide tragen ein, Korrektur (überschreiben und leeren), Zuschauer-Ansicht und Wechsel zwischen zwei Spielen. Er startet dafür selbst einen `wrangler dev` auf einem freien Port mit einer leeren, temporären Datenbank; ein laufender `npm run dev` stört nicht. Einmalig den Browser installieren, dann ausführen:

```bash
npx playwright install --only-shell chromium   # unter Linux ggf. mit --with-deps
npm run test:browser
```

Der Test schlägt fehl, wenn der Block nicht den erwarteten Stand zeigt oder im Browser ein Fehler (`pageerror`, `console.error`) auftritt. In der CI läuft er nach dem API-Test.

## Auf Cloudflare deployen

1. Mit `npx wrangler login` anmelden und mit `npm run db:create` eine eigene D1-Datenbank erstellen.
2. Die zurückgegebene `database_id` in `wrangler.toml` eintragen. Die vorhandene ID gehört zur ursprünglichen Bereitstellung.
3. Mit `npm run deploy` den Worker samt statischen Assets veröffentlichen.

Das Datenbankschema wird beim ersten API-Request angelegt. Alternativ kann es vorab mit `npx wrangler d1 execute wuerfelblock-db --remote --file=schema.sql` erstellt werden.

Für automatische Deployments das Repository über die Git-Integration im Cloudflare-Dashboard mit einem Worker verbinden: kein Build-Kommando, Deploy-Kommando `npx wrangler deploy`. Workers Builds baut dabei auch andere Branches. Damit sie nicht in der Produktion landen, bricht `scripts/check-deploy-branch.mjs` das Deployment überall außer auf `main` ab; der Cloudflare-Check eines Pull Requests ist deshalb rot. Wer die Builds für andere Branches in den Worker-Einstellungen abschaltet, bekommt auch keinen roten Check.

Die Handler unter `functions/api/` bleiben mit Pages Functions kompatibel. Bei einer Bereitstellung als Cloudflare Pages muss das D1-Binding `DB` in den Projekteinstellungen gesetzt werden; das Ausgabeverzeichnis ist `public`.

## Schutz vor Passwort-Raten

Die API zählt Anmelde- und Registrierungsversuche in der D1-Tabelle `auth_attempts` (gleitendes Zeitfenster, alte Einträge werden automatisch gelöscht). Ist ein Limit erreicht, antwortet sie mit `429` und `Retry-After`:

| Aktion | Limit |
| :--- | :--- |
| Login, Fehlversuche pro Benutzername und IP | 10 in 15 Minuten |
| Login, Fehlversuche pro Benutzername über alle IPs | 100 in 15 Minuten |
| Login, Fehlversuche pro IP über alle Benutzernamen | 100 in 15 Minuten |
| Passwort ändern, falsches aktuelles Passwort pro Konto | 10 in 15 Minuten |
| Registrierungsversuche pro IP | 60 pro Stunde |

Die Grenzen pro IP lassen Platz für viele Leute an einem Anschluss, etwa bei einem Vereinsabend. Spiele anlegen, beitreten und eintragen ist nie begrenzt, und wer schon angemeldet ist, bleibt es. Auch ein richtiger Login belegt einen Platz, bis das Passwort geprüft ist; kurz vor der Grenze kann deshalb ein gleichzeitiger zweiter Login abgewiesen werden.

IPv6-Adressen zählen pro /64-Netz, IPv4-gemappte IPv6-Adressen (`::ffff:1.2.3.4`) wie die IPv4-Adresse. Während einer Sperre gilt auch das richtige Passwort als gesperrt, damit die Sperre nichts verrät.

Ein erfolgreicher Login leert nur den Zähler für diesen Benutzernamen von dieser IP. Der Zähler pro Benutzername über alle IPs und der Zähler pro IP behalten ihre Fehlversuche.

Bleibendes Risiko: Wer von einer IP aus einen fremden Benutzernamen falsch eingibt, sperrt ihn nur für diese IP. Ein Angreifer mit vielen IPs kann einen Benutzernamen aber weiterhin für jeweils 15 Minuten sperren, solange er 100 Fehlversuche pro 15 Minuten aufrechterhält.

Die IP kommt aus dem Header `CF-Connecting-IP`. Die Cloudflare-Edge setzt ihn bei jeder Anfrage an den Worker (auf `*.workers.dev` und eigenen Domains) und überschreibt dabei einen vom Client mitgeschickten Wert. Fehlt der Header oder ist er ungültig (außerhalb der Cloudflare-Edge oder durch eine eigene Cloudflare-Regel; `wrangler dev` setzt ohne Header `127.0.0.1`), entfallen die Limits pro IP; der strenge Login-Zähler gilt dann pro Benutzername allein, die Limits pro Konto gelten weiter. Eigene Cloudflare-Regeln sollten ihn deshalb nicht entfernen, und „Pseudo IPv4“ sollte ihn nicht überschreiben. Die Werte stehen in `functions/api/_lib/throttle.js`.

## Im Code

| Pfad | Aufgabe |
| :--- | :--- |
| `public/` | Statisches Frontend mit Hash-Routing |
| `public/js/rules.js` | Gemeinsame Wertungs- und Validierungslogik für Client und Server |
| `public/js/vendor/qrcode.js` | [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 2.0.4 (MIT), unveränderte Kopie von `dist/qrcode.mjs` |
| `functions/api/_lib/rules.js` | Re-Export der gemeinsamen Regeln für die API |
| `functions/api/_lib/game.js` | Spielzustand, Züge und Persistenz |
| `functions/api/_lib/schema.js` | D1-Schema und Bootstrap beim ersten Request |
| `functions/api/_lib/throttle.js` | Versuchslimits für Login, Passwortänderung und Registrierung |
| `src/worker.js` | Worker-Einstiegspunkt und API-Routing |
| `scripts/check-deploy-branch.mjs` | Verhindert Deployments von anderen Branches als `main` |
| `schema.sql` | D1-Schema |
| `tests/` | Regeltests, API-Test, Browser-Test und Screenshot-Skript |

## Live-Updates und Verbindung

Live-Updates verwenden leichtgewichtiges Polling. Hat sich seit der letzten Version nichts geändert, antwortet die API mit `204`; WebSockets sind dafür nicht nötig.

Reißt die Verbindung ab, zeigt der Block **Keine Verbindung** statt **Live**. Ein Eintrag bleibt im Dialog, bis der Server ihn bestätigt hat, und ein wiederholter Beitritt bekommt denselben Platz.
