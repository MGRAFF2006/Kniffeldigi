<p align="center">
  <img src="docs/logo.svg" alt="Würfelblock" width="420">
</p>

# 🎲 Würfelblock

**Echte Würfel. Ein gemeinsamer digitaler Block.**

Ihr spielt Kniffel oder Yatzy am Tisch und tragt eure Punkte am eigenen Handy ein. Alle sehen denselben Block; Summen, Bonus und Rangliste rechnet die App.

<p align="center">
  <img src="docs/images/block.png" alt="Kniffel-Block mit drei Spalten: Anna, Ben und Clara haben einige Felder in blauer Handschrift ausgefüllt, die Summen stehen darunter" width="640">
</p>

*Eine lokale Beispielrunde; Namen und Spielcode sind erfunden.*

## Eine Runde spielen

1. Spiel erstellen und **Kniffel**, **Yatzy** oder den **Punkteblock** auswählen.
2. Den QR-Code zeigen oder den fünfstelligen Spielcode oder Einladungslink teilen. Die anderen geben ihren Namen ein und tippen auf **Mitspielen**.
3. Mit echten Würfeln spielen und die Punkte auf dem eigenen Bogen eintragen.

Wer nur zuschauen will, braucht keinen Namen: Der Zuschauer-Link zeigt den Spielstand.

## Was der Block kann

- **Richtig rechnen:** Der Server prüft jeden Eintrag nach den Regeln und zählt alles zusammen.
- **Korrigieren:** Selbst eingetragene Punkte lassen sich ändern oder zurücknehmen, auch nach dem Spiel.
- **Andere Spiele:** Der Punkteblock zählt Runden für Karten- und Brettspiele, auch mit Minuspunkten.
- **Digital würfeln:** Für eine Runde über Distanz gibt es Würfel in der App, mit drei Würfen pro Zug und Kniffel-Jokerregel.
- **Konto, wenn ihr wollt:** Es merkt sich Siege, Bestwerte und frühere Ergebnisse.
- **Auf dem Startbildschirm:** Auf Android über das Chrome-Menü, auf dem iPhone über *Teilen → Zu Home-Bildschirm hinzufügen*.

Der Block braucht eine Internetverbindung. Reißt sie ab, zeigt er **Keine Verbindung**, und ein Eintrag bleibt offen, bis der Server ihn bestätigt hat.

## Selbst starten

Voraussetzung: Node.js 22.19 oder neuer mit npm.

```bash
git clone https://github.com/MGRAFF2006/Kniffeldigi.git
cd Kniffeldigi
npm ci
npm run dev
```

Öffnet <http://localhost:8788>. Die lokale Datenbank wird automatisch angelegt.

## Kniffel und Yatzy im Vergleich

| | Kniffel | Yatzy |
| :--- | :--- | :--- |
| Felder | 13 | 15 |
| Bonus oben | +35 ab 63 | +50 ab 63 |
| Paare | – | Ein Paar / Zwei Paare (Augensumme) |
| Pasche | Summe **aller** Würfel | Summe **nur** der gleichen Würfel |
| Kleine Straße | 4 in Folge · 30 Punkte | exakt 1–2–3–4–5 · 15 Punkte |
| Große Straße | 5 in Folge · 40 Punkte | exakt 2–3–4–5–6 · 20 Punkte |
| Full House | 25 Punkte fest | Summe aller Würfel |
| 5 Gleiche | Kniffel · 50 | Yatzy · 50 |
| Extra | Jeder weitere Kniffel +50 (Jokerregel) | – |

Beim digitalen Würfeln gibt ein weiterer Kniffel 50 Bonuspunkte, wenn im Kniffel-Feld schon 50 stehen, und darf als Joker in ein freies Feld: Full House 25, Straßen 30 und 40, sonst normale Wertung. Am Tisch gibt es dafür den „+50“-Knopf in der Zeile Kniffel-Bonus.

## Entwicklung

```bash
npm test             # Regeln, Datenbank und API
npm run check:deploy # Bündel prüfen, ohne zu veröffentlichen
```

JavaScript ohne Framework und Build, dazu ein Cloudflare Worker und eine D1-Datenbank. [Entwicklung und Betrieb](docs/entwicklung.md) beschreibt den Aufbau, alle Tests und die Veröffentlichung mit einem eigenen Cloudflare-Konto. Jeder Push auf `main` geht live.

## Lizenz

[MIT-Lizenz](LICENSE). Der mitgelieferte QR-Code-Generator von Kazuhiko Arase steht ebenfalls [unter MIT](public/js/vendor/qrcode.LICENSE.txt).
