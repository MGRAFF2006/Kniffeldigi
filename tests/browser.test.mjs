// Browser-Smoke-Test: echter Chromium gegen einen selbst gestarteten `wrangler dev`
// mit leerer, temporärer D1-Datenbank. Prüft den Hauptablauf eines analogen
// Kniffel-Abends aus Sicht zweier Spieler und eines Zuschauers.
//
// Ausführen: npm run test:browser
// Einmalig vorher: npx playwright install --only-shell chromium

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import jsQR from 'jsqr';
import { chromium } from 'playwright';

// Polling läuft alle 1,5 s; ein Update beim anderen Spieler braucht also höchstens
// zwei Intervalle. Großzügig genug für langsame Runner, ohne echte Hänger zu verstecken.
const UPDATE_TIMEOUT = 8000;
const SERVER_START_TIMEOUT = 60_000;

let server;
let base;
let browser;
const browserErrors = [];

async function startServer() {
  const dir = await mkdtemp(join(tmpdir(), 'wuerfelblock-browser-'));
  const log = [];
  // Eigene Prozessgruppe, damit beim Aufräumen auch workerd sicher mit beendet wird.
  const proc = spawn(
    process.execPath,
    [
      'node_modules/wrangler/bin/wrangler.js', 'dev', '--local',
      // Port 0: wrangler wählt selbst freie Ports und meldet den tatsächlichen in der Ready-Zeile.
      // So kann kein anderer Server auf einem vorab gewählten Port den Test beantworten.
      '--ip', '127.0.0.1', '--port', '0', '--inspector-port', '0',
      '--persist-to', join(dir, 'state'), '--show-interactive-dev-session=false',
    ],
    { cwd: new URL('..', import.meta.url), detached: true, env: {
      ...process.env,
      WRANGLER_SEND_METRICS: 'false',
      // Feste Log-Einstellungen, damit die Ready-Zeile immer und ohne Farbcodes erscheint.
      WRANGLER_LOG: 'info',
      FORCE_COLOR: '0',
      NO_COLOR: '1',
    } }
  );
  proc.stdout.on('data', (chunk) => log.push(chunk));
  proc.stderr.on('data', (chunk) => log.push(chunk));
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  const handle = { proc, dir, exited, log: () => Buffer.concat(log).toString() };
  server = handle;

  // Bereit ist nur der hier gestartete Prozess, wenn er selbst "Ready on <URL>" meldet.
  // Kein HTTP-Probe: ein geerbter Proxy (z. B. NODE_USE_ENV_PROXY) könnte ihn umleiten.
  const deadline = Date.now() + SERVER_START_TIMEOUT;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`wrangler dev beendet (Code ${proc.exitCode}):\n${handle.log()}`);
    const ready = handle.log().match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/);
    if (ready) return ready[1];
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`wrangler dev nach ${SERVER_START_TIMEOUT / 1000} s nicht bereit:\n${handle.log()}`);
}

function killServerGroup(signal) {
  try {
    process.kill(-server.proc.pid, signal);
  } catch {
    /* Prozessgruppe existiert nicht mehr */
  }
}

async function stopServer() {
  if (!server) return;
  if (server.proc.exitCode === null && server.proc.signalCode === null) {
    killServerGroup('SIGTERM');
    const timer = setTimeout(() => killServerGroup('SIGKILL'), 5000);
    await server.exited;
    clearTimeout(timer);
  }
  await rm(server.dir, { recursive: true, force: true });
  server = null;
}

// Letzte Absicherung, falls der Test-Prozess abbricht, bevor `after` läuft
// (der Server liegt in eigener Prozessgruppe und bekommt Strg+C sonst nicht mit).
process.on('exit', () => {
  if (!server) return;
  killServerGroup('SIGKILL');
  rmSync(server.dir, { recursive: true, force: true });
});
process.once('SIGINT', () => process.exit(130));
process.once('SIGTERM', () => process.exit(143));

const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };

async function newPlayer(label, device = { viewport: { width: 1280, height: 900 } }) {
  const context = await browser.newContext(device);
  // Nur Google Fonts leer beantworten: Der Test bleibt offline-fähig und ein langsamer
  // CDN-Abruf kann ihn nicht ausbremsen. Alles andere läuft ungefiltert, damit Fehler
  // bei weiteren Ressourcen als console.error sichtbar bleiben.
  const fontHosts = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);
  await context.route((url) => fontHosts.has(url.hostname), (route) =>
    route.fulfill({ status: 200, contentType: 'text/css', body: '' })
  );
  await context.addInitScript({ content: `window.readCell = ${readCell.toString()};` });
  const page = await context.newPage();
  // Fehlende Elemente sollen schnell und mit klarer Meldung scheitern, nicht nach 30 s.
  page.setDefaultTimeout(UPDATE_TIMEOUT);
  page.setDefaultNavigationTimeout(30_000);
  page.on('pageerror', (err) => browserErrors.push(`[${label}] pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') browserErrors.push(`[${label}] console.error: ${msg.text()}`);
  });
  return page;
}

function codeFromUrl(page) {
  const match = new URL(page.url()).hash.match(/^#\/game\/([A-Z0-9]+)$/);
  assert.ok(match, `Keine Spiel-URL: ${page.url()}`);
  return match[1];
}

async function createGame(page, name, mode = 'kniffel') {
  await page.goto(`${base}/#/`);
  await page.click(`.mode-card[data-mode="${mode}"]`);
  await page.fill('#create-name', name);
  await page.click('#btn-create');
  await page.waitForSelector('td.val.pick.manual');
  return codeFromUrl(page);
}

async function joinGame(page, code, name) {
  await page.goto(`${base}/#/`);
  await page.fill('#join-code', code);
  await page.fill('#join-name', name);
  await page.click('#btn-join');
  await page.waitForSelector('td.val.pick.manual');
  assert.equal(codeFromUrl(page), code, 'Beitritt landet im richtigen Spiel');
}

/** Eigenes Feld über den Eingabe-Dialog füllen; wartet auf die gespeicherte Antwort. */
async function enter(page, cat, value) {
  await page.click(`td.val.pick.manual[data-cat="${cat}"]`);
  await page.click(`#entry-modal .chip[data-value="${value}"]`);
  await page.waitForSelector(`td.val.own-edit[data-cat="${cat}"][data-current="${value}"]`);
}

async function overwrite(page, cat, from, to) {
  await page.click(`td.val.own-edit[data-cat="${cat}"][data-current="${from}"]`);
  await page.click(`#entry-modal .chip[data-value="${to}"]`);
  await page.waitForSelector(`td.val.own-edit[data-cat="${cat}"][data-current="${to}"]`);
}

async function clear(page, cat, from) {
  await page.click(`td.val.own-edit[data-cat="${cat}"][data-current="${from}"]`);
  await page.click('#entry-clear');
  await page.waitForSelector(`td.val.pick.manual[data-cat="${cat}"]`);
}

/** Läuft im Browser (per addInitScript): liest die Zelle Spieler × Zeile so, wie sie angezeigt wird. */
function readCell({ player, row }) {
  const names = [...document.querySelectorAll('.scoresheet thead .player-name')].map((el) =>
    el.textContent.replace(/ \(du\)$/, '')
  );
  const col = names.indexOf(player);
  if (col < 0) return { error: `Spieler ${player} fehlt (Spalten: ${names.join(', ') || 'keine'})` };
  const tr = [...document.querySelectorAll('.scoresheet tbody tr')].find(
    (r) => r.querySelector('.catname')?.textContent === row
  );
  if (!tr) return { error: `Zeile ${row} fehlt` };
  const cell = tr.querySelectorAll('td.val')[col];
  // Nur der erste Textknoten zählt: Summenzellen können noch ±50-Knöpfe enthalten.
  const text = cell.classList.contains('pick') ? '' : (cell.firstChild?.textContent ?? '').trim();
  return { text };
}

/**
 * Wartet, bis der angezeigte Block die erwarteten Werte zeigt (z. B. nach dem
 * nächsten Poll). `expected` ordnet "Spieler/Zeile" dem angezeigten Text zu; '' = leer.
 */
async function expectSheet(page, label, expected) {
  const checks = Object.entries(expected).map(([key, want]) => {
    const [player, row] = key.split('/');
    return { player, row, want: String(want) };
  });
  try {
    await page.waitForFunction(
      (checks) => checks.every((c) => window.readCell(c).text === c.want),
      checks,
      { timeout: UPDATE_TIMEOUT }
    );
  } catch {
    const actual = await page.evaluate(
      (checks) => checks.map((c) => ({ ...c, got: window.readCell(c) })),
      checks
    );
    const diff = actual
      .filter((c) => c.got.text !== c.want)
      .map((c) => `${c.player}/${c.row}: erwartet "${c.want}", angezeigt ${c.got.error ?? `"${c.got.text}"`}`)
      .join('; ');
    assert.fail(`[${label}] Block zeigt nach ${UPDATE_TIMEOUT / 1000} s nicht den erwarteten Stand: ${diff}`);
  }
}

async function expectShownGame(page, label, code, heading) {
  await page.waitForFunction(
    ({ code }) => document.querySelector('.codebadge .code')?.textContent === code,
    { code },
    { timeout: UPDATE_TIMEOUT }
  ).catch(() => {});
  const shown = await page.evaluate(() => ({
    code: document.querySelector('.codebadge .code')?.textContent,
    heading: document.querySelector('.game-top h1')?.textContent.trim(),
  }));
  assert.equal(shown.code, code, `[${label}] zeigt den Spielcode des falschen Spiels`);
  assert.match(shown.heading, heading, `[${label}] Überschrift passt nicht zum Spiel`);
}

/** Wartet auf zwei weitere abgeschlossene Polls dieses Spiels. */
async function waitForPolls(page, code, count = 2) {
  for (let i = 0; i < count; i++) {
    await page.waitForResponse((res) => res.url().includes(`/api/games/${code}/state?since=`), { timeout: UPDATE_TIMEOUT });
  }
}

before(async () => {
  base = await startServer();
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await stopServer();
});

test('analoger Kniffel-Abend: zwei Spieler, Korrektur, Zuschauer, Spielwechsel', { timeout: 90_000 }, async () => {
  const melanie = await newPlayer('Melanie');
  const peter = await newPlayer('Peter');

  // Spiel anlegen und mit Code beitreten (getrennte Browser-Kontexte = getrennte Geräte).
  const code = await createGame(melanie, 'Melanie');
  await joinGame(peter, code, 'Peter');
  await expectSheet(melanie, 'Melanie sieht Peters Beitritt', { 'Peter/Endsumme': '0' });

  // Beide tragen ein; der jeweils andere sieht es per Polling samt Summen.
  await enter(peter, 'ones', 3);
  await enter(melanie, 'twos', 4);
  await expectSheet(melanie, 'Melanie sieht Peters Eintrag', {
    'Peter/Einser': 3, 'Peter/Summe oben': 3, 'Peter/Endsumme': 3, 'Melanie/Zweier': 4, 'Melanie/Endsumme': 4,
  });
  await expectSheet(peter, 'Peter sieht Melanies Eintrag', {
    'Melanie/Zweier': 4, 'Melanie/Summe oben': 4, 'Melanie/Endsumme': 4, 'Peter/Einser': 3,
  });

  // Korrektur: überschreiben und Feld wieder leeren; Peter sieht beides.
  await overwrite(melanie, 'twos', 4, 8);
  await expectSheet(peter, 'Peter sieht Melanies Korrektur', { 'Melanie/Zweier': 8, 'Melanie/Endsumme': 8 });
  await clear(melanie, 'twos', 8);
  await expectSheet(peter, 'Peter sieht geleertes Feld', { 'Melanie/Zweier': '', 'Melanie/Endsumme': 0 });
  // Unterer Teil, damit Endsumme ≠ Summe oben und beide Summen getrennt geprüft werden.
  await enter(melanie, 'fullHouse', 25);

  // Zuschauer: sieht den Stand ohne Eingabefelder und bekommt neue Einträge per Polling.
  const watcher = await newPlayer('Zuschauer');
  await watcher.goto(`${base}/#/watch/${code}`);
  await expectShownGame(watcher, 'Zuschauer', code, /Zuschauermodus/);
  await expectSheet(watcher, 'Zuschauer sieht den Spielstand', {
    'Melanie/Full House': 25, 'Melanie/Zweier': '', 'Melanie/Summe oben': 0, 'Melanie/Summe unterer Teil': 25,
    'Melanie/Endsumme': 25, 'Peter/Einser': 3, 'Peter/Endsumme': 3,
  });
  assert.equal(await watcher.locator('td.val.pick, td.val.own-edit').count(), 0, 'Zuschauer kann nichts eintragen');
  await enter(peter, 'sixes', 18);
  await expectSheet(watcher, 'Zuschauer sieht neuen Eintrag', { 'Peter/Sechser': 18, 'Peter/Endsumme': 21 });

  // Spielwechsel: Melanie legt ein zweites Spiel an. Während sie dort ist, ändert Peter
  // das erste Spiel – das darf nicht in Melanies Ansicht des zweiten Spiels auftauchen.
  const secondCode = await createGame(melanie, 'Melanie', 'yatzy');
  assert.notEqual(secondCode, code, 'Zweites Spiel hat eigenen Code');
  await melanie.goto(`${base}/#/game/${code}`);
  await expectShownGame(melanie, 'Melanie zurück im ersten Spiel', code, /^Kniffel/);
  await expectSheet(melanie, 'Melanie sieht erstes Spiel', { 'Peter/Sechser': 18, 'Melanie/Full House': 25 });
  await melanie.goto(`${base}/#/game/${secondCode}`);
  await expectShownGame(melanie, 'Melanie im zweiten Spiel', secondCode, /^Yatzy/);
  await enter(peter, 'fives', 15);
  await waitForPolls(melanie, secondCode);
  await expectShownGame(melanie, 'Melanie bleibt im zweiten Spiel', secondCode, /^Yatzy/);
  const columns = await melanie.locator('.scoresheet thead .player-name').allTextContents();
  assert.deepEqual(columns, ['Melanie (du)'], 'Zweites Spiel zeigt nur seine eigenen Spieler');
  await expectSheet(melanie, 'Zweites Spiel ist leer', { 'Melanie/Endsumme': 0 });

  // Zurück (Browser-Verlauf) zeigt wieder das erste Spiel mit Peters neuem Eintrag.
  await melanie.goBack();
  await expectShownGame(melanie, 'Melanie per Zurück im ersten Spiel', code, /^Kniffel/);
  await expectSheet(melanie, 'Erstes Spiel aktuell', { 'Peter/Fünfer': 15, 'Peter/Endsumme': 36 });

  assert.deepEqual(browserErrors, [], `Browserfehler:\n${browserErrors.join('\n')}`);
});

test('QR-Einladung und installierte App: scannen, beitreten, zurück ins Spiel', { timeout: 90_000 }, async () => {
  const errorsBefore = browserErrors.length;
  const host = await newPlayer('QR-Gastgeber', PHONE);
  const code = await createGame(host, 'Gastgeber');
  await host.click('#btn-qr');
  await host.waitForSelector('#qr-dialog[open] svg');

  // Den angezeigten Code so lesen, wie eine Kamera ihn sieht: aus den Pixeln des Bildschirms.
  const screenshot = (await host.locator('.qr-image').screenshot()).toString('base64');
  const image = await host.evaluate(async (png) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    return { data: [...context.getImageData(0, 0, bitmap.width, bitmap.height).data], width: bitmap.width, height: bitmap.height };
  }, screenshot);
  const scanned = jsQR(Uint8ClampedArray.from(image.data), image.width, image.height)?.data;
  assert.equal(scanned, `${base}/#/game/${code}`);

  // Der Beitritt des Gasts aktualisiert den Block dahinter; der Dialog bleibt offen für den Nächsten.
  const guest = await newPlayer('QR-Gast', PHONE);
  await guest.goto(scanned);
  await guest.fill('#join-name', 'Cem');
  await guest.click('#btn-join');
  await guest.waitForSelector('td.val.pick.manual');
  await expectSheet(host, 'Gastgeber sieht den Gast', { 'Cem/Endsumme': '0' });
  assert.ok(await host.locator('#qr-dialog').isVisible());
  await host.keyboard.press('Escape');
  await host.waitForSelector('#qr-dialog', { state: 'detached' });
  await host.waitForFunction(() => document.activeElement?.id === 'btn-qr');
  await host.click('#btn-qr');
  await host.waitForSelector('#qr-dialog[open]');
  await host.goBack();
  await host.waitForSelector('#qr-dialog', { state: 'detached' });

  // Langsames Netz: Der Dialog steht sofort da. Schließt man ihn, unterbricht der verspätete Code keine Eingabe.
  const slow = await newPlayer('QR-Langsam', PHONE);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await slow.route('**/vendor/qrcode.js', async (route) => { await held; await route.continue(); });
  await createGame(slow, 'Dora');
  await slow.click('#btn-qr');
  await slow.getByText('QR-Code wird geladen').waitFor();
  await slow.click('#qr-dialog button');
  await slow.click('td.val.pick.manual[data-cat="chance"]');
  const loaded = slow.waitForResponse('**/vendor/qrcode.js');
  release();
  await (await loaded).finished();
  await slow.locator('#entry-value').pressSequentially('19');
  assert.equal(await slow.locator('#qr-dialog').count(), 0);
  assert.equal(await slow.inputValue('#entry-value'), '19');

  // Ein offenes Startblatt zeigt das Spiel, das zuletzt in einem anderen Tab geöffnet wurde.
  const otherTab = await slow.context().newPage();
  await otherTab.goto(`${base}/#/`);
  await otherTab.waitForSelector('#resume a');
  const newest = await createGame(slow, 'Dora');
  await otherTab.click(`text=Zurück zum Spiel ${newest}`);
  await otherTab.waitForSelector('td.val.pick.manual');

  // Ist der Platz weg, verschwindet auch der Link dorthin.
  await slow.goto(`${base}/#/`);
  await slow.waitForSelector('#resume a');
  await slow.evaluate(async (code) => {
    const headers = { 'Content-Type': 'application/json', 'X-Player-Token': localStorage.getItem(`wb_player_${code}`) };
    await fetch(`/api/games/${code}/action`, { method: 'POST', headers, body: '{"type":"leave"}' });
  }, newest);
  await slow.waitForSelector('#resume a', { state: 'detached' });

  // Neustart der App nachgestellt: Ihre Startadresse führt zurück auf den eigenen Bogen.
  const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
  assert.equal(manifest.start_url, '/');
  assert.ok(manifest.icons.some((icon) => icon.purpose === 'maskable' && icon.sizes === '512x512'));
  await guest.goto('about:blank');
  await guest.goto(new URL(manifest.start_url, base).href);
  await guest.click(`text=Zurück zum Spiel ${code}`);
  await guest.waitForSelector('td.val.pick.manual');
  assert.equal(codeFromUrl(guest), code);

  // Chromium selbst prüft Manifest und Icons.
  const cdp = await guest.context().newCDPSession(guest);
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  const { errors, data } = await cdp.send('Page.getAppManifest');
  assert.deepEqual(errors, []);
  assert.equal(JSON.parse(data).display, 'standalone');
  // Playwright-Kontexte sind wie Inkognito-Fenster; das ist der einzige erlaubte Hinderungsgrund.
  assert.deepEqual(installabilityErrors.map((e) => e.errorId).filter((id) => id !== 'in-incognito'), []);
  assert.deepEqual(browserErrors.slice(errorsBefore), []);
});

test('Punkteblock: Runden mit Minuspunkten, niedrigste Summe gewinnt, Ende und Korrektur', { timeout: 60_000 }, async () => {
  const errorsBefore = browserErrors.length;
  const host = await newPlayer('Punkte-Host', PHONE);
  const points = async (page, round, value) => {
    await page.click(`td.val.pick.manual[data-cat="${round}"], td.val.own-edit[data-cat="${round}"]`);
    await page.fill('#entry-value', String(value));
    await page.click('#entry-submit');
    await page.waitForSelector(`td.val.own-edit[data-cat="${round}"][data-current="${value}"]`);
  };
  await host.goto(`${base}/#/`);
  await host.click('.mode-card[data-mode="punkte"]');
  assert.equal(await host.locator('#style-cards').isVisible(), false, 'keine Würfel-Auswahl');
  await host.fill('#create-game-name', '<i>Rommé</i>');
  await host.check('#create-low-wins');
  await host.fill('#create-name', 'Ada');
  await host.click('#btn-create');
  await host.waitForSelector('td.val.pick.manual');
  const code = codeFromUrl(host);
  assert.match(await host.textContent('.game-top h1'), /^<i>Rommé<\/i>/, 'der Name wird als Text angezeigt');

  const guest = await newPlayer('Punkte-Gast', PHONE);
  await joinGame(guest, code, 'Bo');
  // Ein leeres Feld ist kein Eintrag von 0 Punkten.
  await guest.click('td.val.pick.manual[data-cat="r1"]');
  await guest.click('#entry-submit');
  await guest.getByText('Bitte eine ganze Zahl').waitFor();
  await guest.click('#entry-cancel');
  await points(guest, 'r1', 0);
  await points(host, 'r1', -2);
  await points(host, 'r2', 12);
  await expectSheet(guest, 'Gast sieht beide Runden', {
    'Ada/Runde 1': -2, 'Ada/Runde 2': 12, 'Ada/Gesamt': 10, 'Bo/Runde 1': 0, 'Bo/Runde 2': '', 'Bo/Runde 3': '',
  });
  assert.equal(await guest.locator('#btn-finish').count(), 0, 'nur der Host beendet');

  let question = '';
  host.on('dialog', (dialog) => { question = dialog.message(); dialog.accept(); });
  await host.click('#btn-finish');
  await host.getByText('Bo gewinnt!').waitFor();
  assert.match(question, /Es fehlen noch Einträge bei: Bo\./);
  assert.equal(await host.locator('td.val.pick').count(), 0, 'beendet: keine leeren Eingabefelder');

  // Eine Korrektur nach dem Ende dreht nur die Rangliste.
  await points(host, 'r2', 1);
  await guest.getByText('Ada gewinnt!').waitFor();
  assert.deepEqual(browserErrors.slice(errorsBefore), []);
});

test('Einladung am Handy: beitreten, Code korrigieren, Zuschauer-Link', { timeout: 90_000 }, async () => {
  const host = await newPlayer('Gastgeber', PHONE);
  await host.context().grantPermissions(['clipboard-write', 'clipboard-read'], { origin: base });
  const code = await createGame(host, 'Gastgeber');
  const copied = async (button, notice) => {
    await host.click(button);
    await host.getByText(notice).waitFor();
    return host.evaluate(() => navigator.clipboard.readText());
  };
  const invitation = await copied('#btn-copylink', 'Einladungslink kopiert!');
  const watch = await copied('#btn-copywatch', 'Zuschauer-Link kopiert!');

  // Neues Handy: Der Code steht schon da, zum Mitspielen fehlt nur der Name.
  const guest = await newPlayer('Gast', PHONE);
  await guest.goto(invitation);
  const codeInput = guest.locator('#join-code');
  await codeInput.waitFor();
  assert.equal(await codeInput.inputValue(), code);
  await guest.fill('#join-name', 'Gast');

  // Zu kurzer und unbekannter Code: Meldung, und die Eingaben bleiben stehen.
  await codeInput.fill(code.slice(0, 4));
  await guest.click('#btn-join');
  await guest.getByText('Bitte gib den 5-stelligen Spielcode ein.').waitFor();
  await codeInput.fill('00000');
  await guest.click('#btn-join');
  await guest.getByText('Kein Spiel mit diesem Code gefunden.').waitFor();
  assert.equal(await guest.inputValue('#join-name'), 'Gast');

  await codeInput.fill(code.toLowerCase());
  await guest.click('#btn-join');
  await enter(guest, 'ones', 3);
  // Derselbe Link führt danach zurück auf den eigenen Bogen.
  await guest.reload();
  await guest.waitForSelector('td.val.own-edit[data-cat="ones"][data-current="3"]');
  await expectSheet(host, 'Gastgeber sieht den Gast', { 'Gast/Einser': 3 });

  // Der Zuschauer-Link ist auch auf dem Gerät eines Mitspielers schreibgeschützt.
  await host.goto(watch);
  await expectShownGame(host, 'Zuschauer-Link', code, /Zuschauermodus/);
  assert.equal(await host.locator('td.val.pick, td.val.own-edit, #btn-reset').count(), 0);

  // Verstümmelte Links: korrigierbare Eingabe statt Fehlerseite oder falschem Spiel.
  for (const broken of [code.slice(0, 4), `${code}!X`]) {
    await guest.goto(`${base}/#/game/${broken}`);
    await guest.waitForFunction((value) => document.querySelector('#join-code')?.value === value, broken);
    await guest.getByText('Bitte gib den 5-stelligen Spielcode ein.').waitFor();
  }

  // Der Platz auf diesem Gerät wurde aufgegeben: Der Link lädt wieder zum Beitreten ein.
  await guest.evaluate(async (code) => {
    const headers = { 'Content-Type': 'application/json', 'X-Player-Token': localStorage.getItem(`wb_player_${code}`) };
    await fetch(`/api/games/${code}/action`, { method: 'POST', headers, body: '{"type":"leave"}' });
  }, code);
  await guest.goto(invitation);
  await guest.fill('#join-name', 'Gast');
  await guest.click('#btn-join');
  await guest.waitForSelector('td.val.pick.manual[data-cat="ones"]');

  // Der unbekannte Code oben erzeugt genau diese eine Konsolenmeldung.
  const unexpected = browserErrors.filter((error) => !error.includes('status of 404'));
  assert.deepEqual(unexpected, [], `Browserfehler:\n${unexpected.join('\n')}`);
});

test('Verbindungsabbruch: Eintrag und Beitritt gehen nicht verloren', { timeout: 90_000 }, async () => {
  const host = await newPlayer('Gastgeber', PHONE);
  const code = await createGame(host, 'Gastgeber');
  const guest = await newPlayer('Gast', PHONE);
  const status = (text) => guest.locator('#game-status', { hasText: text }).waitFor();
  const error = 'Keine Verbindung zum Server.';
  // Der Server verarbeitet die nächste passende Anfrage, aber die Antwort kommt nie an.
  const loseNextResponse = (path) => guest.route(`**/api/games/${code}/${path}`, async (route) => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });

  // Der Server legt den Platz an, das Handy erfährt davon nichts. Erneutes Antippen findet ihn wieder.
  await guest.goto(`${base}/#/game/${code}`);
  await guest.fill('#join-name', 'Gast');
  await loseNextResponse('join');
  await guest.click('#btn-join');
  await guest.locator('#join-error', { hasText: error }).waitFor();
  await guest.fill('#join-name', 'Gaston');
  await guest.click('#btn-join');
  await guest.waitForSelector('td.val.pick.manual');
  await guest.getByText('Du bist schon als „Gast“ dabei.').waitFor();
  assert.deepEqual(await guest.locator('.scoresheet thead .player-name').allTextContents(), ['Gast (du)', 'Gastgeber']);

  // Offline: sichtbar getrennt, und der Dialog behält die Eingabe bis zum erneuten Versuch.
  await guest.context().setOffline(true);
  await status('Keine Verbindung');
  await guest.click('td.val.pick.manual[data-cat="chance"]');
  await guest.fill('#entry-value', '23');
  await guest.click('#entry-submit');
  await guest.locator('#entry-error', { hasText: 'Noch nicht gespeichert' }).waitFor();
  assert.equal(await guest.inputValue('#entry-value'), '23');
  await guest.context().setOffline(false);
  await status('● Live');
  await guest.click('#entry-submit');
  await guest.waitForSelector('td.val.own-edit[data-cat="chance"][data-current="23"]');
  assert.equal(await guest.locator('#entry-modal').count(), 0);

  // Gespeichert, aber ohne Antwort: Der nächste Abruf bestätigt den Eintrag und schließt den Dialog.
  await loseNextResponse('action');
  await guest.click('td.val.pick.manual[data-cat="fullHouse"]');
  await guest.click('#entry-modal .chip[data-value="25"]');
  await guest.waitForSelector('td.val.own-edit[data-cat="fullHouse"][data-current="25"]');
  await guest.locator('#entry-modal').waitFor({ state: 'detached' });
  await expectSheet(host, 'Gastgeber sieht beide Einträge einmal', { 'Gast/Chance': 23, 'Gast/Endsumme': 48 });

  // Ein Bonus, dessen Antwort verloren ging, zählt beim zweiten Antippen nicht noch einmal.
  await enter(guest, 'kniffel', 50);
  guest.on('dialog', (dialog) => dialog.accept());
  await guest.route('**/state?**', (route) => route.abort());
  await loseNextResponse('action');
  await guest.click('[data-extra-bonus]');
  await guest.getByText(error).waitFor();
  await guest.click('[data-extra-bonus]');
  await guest.getByText('Der Wert wurde inzwischen geändert.').waitFor();
  await guest.unroute('**/state?**');
  await expectSheet(guest, 'Gast sieht einen Bonus', { 'Gast/Endsumme': 148 });

  // Zeigt der Abruf den Bonus, bevor die Anfrage scheitert, meldet die App ihn als gespeichert.
  await guest.route('**/action', async (route) => {
    await route.fetch();
    await expectSheet(guest, 'Gast sieht den zweiten Bonus', { 'Gast/Endsumme': 198 });
    await route.abort();
  }, { times: 1 });
  await guest.click('[data-extra-bonus]');
  const saved = guest.getByText('Die Änderung am Kniffel-Bonus ist gespeichert.');
  await saved.waitFor();

  // Dasselbe beim Zurücknehmen, wenn der Abruf erst nach dem Fehler kommt.
  await guest.route('**/state?**', (route) => route.abort());
  await loseNextResponse('action');
  await guest.click('[data-extra-bonus-minus]');
  await guest.getByText(error).waitFor();
  await guest.unroute('**/state?**');
  await saved.waitFor();
  await expectSheet(guest, 'Gast sieht einen Bonus weniger', { 'Gast/Endsumme': 148 });
});

test('Eingabe-Dialog: verschobene Spalten und fremde Korrekturen treffen nie das falsche Feld', { timeout: 90_000 }, async () => {
  const host = await newPlayer('Gastgeber', PHONE);
  await host.goto(`${base}/#/`);
  await host.click('.mode-card[data-mode="kniffel"]');
  await host.fill('#create-name', 'Gastgeber');
  await host.check('#create-host-paper');
  await host.click('#btn-create');
  await host.waitForSelector('td.val.pick.manual');
  const code = codeFromUrl(host);
  const api = async (path, data, token) => {
    const res = await host.request.post(`${base}/api/games/${code}/${path}`, { data, headers: token ? { 'X-Player-Token': token } : {} });
    assert.equal(res.status(), 200);
    return res.json();
  };
  const bea = await api('join', { name: 'Bea' });
  const cem = await api('join', { name: 'Cem' });
  const dora = await api('join', { name: 'Dora' });
  const cell = (player, cat) => `td.val.pick.manual[data-player="${player}"][data-cat="${cat}"]`;
  await host.waitForSelector(cell(3, 'fullHouse'));

  // Eintrag für Cem scheitert; Bea geht, dadurch rückt Dora an Cems alte Stelle.
  await host.route('**/action', (route) => route.abort(), { times: 1 });
  await host.click(cell(2, 'fullHouse'));
  await host.click('#entry-modal .chip[data-value="25"]');
  await host.locator('#entry-error', { hasText: 'Noch nicht gespeichert' }).waitFor();
  await api('action', { type: 'leave' }, bea.playerToken);
  await host.waitForSelector(cell(3, 'fullHouse'), { state: 'detached' });
  await host.click('#entry-modal .chip[data-value="25"]');
  await host.locator('#entry-modal').waitFor({ state: 'detached' });
  await expectSheet(host, 'Gastgeber', { 'Cem/Full House': 25, 'Dora/Full House': '' });

  // Cem trägt selbst ein, während der Dialog des Gastgebers noch offen ist: der neuere Wert bleibt.
  await host.route('**/action', (route) => route.abort(), { times: 1 });
  await host.click(cell(1, 'smallStraight'));
  await host.click('#entry-modal .chip[data-value="30"]');
  await host.locator('#entry-error', { hasText: 'Noch nicht gespeichert' }).waitFor();
  await api('action', { type: 'enter', category: 'smallStraight', value: 0 }, cem.playerToken);
  await host.getByText('wurde inzwischen geändert: 0 Punkte').waitFor();
  assert.equal(await host.locator('#entry-modal').count(), 0);

  // Ebenso, wenn der Gastgeber Cems Korrektur beim erneuten Senden noch gar nicht gesehen hat.
  const enterOnes = (value) => api('action', { type: 'enter', category: 'ones', value, overwrite: true }, cem.playerToken);
  await enterOnes(1);
  await host.click('td.val.own-edit[data-player="1"][data-cat="ones"][data-current="1"]');
  await host.route('**/state?**', (route) => route.abort());
  await host.route('**/action', async (route) => { await route.fetch(); await route.abort(); }, { times: 1 });
  await host.click('#entry-modal .chip[data-value="2"]');
  await host.locator('#entry-error', { hasText: 'Noch nicht gespeichert' }).waitFor();
  await enterOnes(3);
  await host.click('#entry-modal .chip[data-value="2"]');
  await host.locator('#entry-error', { hasText: 'inzwischen geändert' }).waitFor();
  await host.unroute('**/state?**');
  await host.getByText('wurde inzwischen geändert: 3 Punkte').waitFor();
  await expectSheet(host, 'Gastgeber', { 'Cem/Einser': 3 });

  // Verlässt die gemeinte Person das Spiel, schließt der Dialog.
  await host.click(cell(1, 'largeStraight'));
  await api('action', { type: 'leave' }, cem.playerToken);
  await host.getByText('Cem ist nicht mehr im Spiel.').waitFor();
  assert.equal(await host.locator('#entry-modal').count(), 0);

  // Dora korrigiert, bevor die Antwort beim Gastgeber ankommt: Der Dialog schließt, Doras Wert bleibt.
  await host.route('**/action', async (route) => {
    const response = await route.fetch();
    await api('action', { type: 'enter', category: 'chance', value: 22, overwrite: true }, dora.playerToken);
    await expectSheet(host, 'Gastgeber', { 'Dora/Chance': 22 });
    await route.fulfill({ response });
  }, { times: 1 });
  await host.click(cell(1, 'chance'));
  await host.fill('#entry-value', '20');
  await host.click('#entry-submit');
  await host.locator('#entry-modal').waitFor({ state: 'detached' });
  await expectSheet(host, 'Gastgeber', { 'Dora/Chance': 22 });
});

test('Papierblock: Updates anderer Spieler lassen Tabellenposition und Eingabe stehen', { timeout: 90_000 }, async () => {
  const host = await newPlayer('Gastgeber', PHONE);
  await host.goto(`${base}/#/`);
  await host.click('#create-host-paper');
  await host.fill('#create-name', 'Gastgeber');
  await host.click('#btn-create');
  await host.waitForSelector('#seat-name');
  const addSeat = async (name) => {
    await host.fill('#seat-name', name);
    await host.click('#btn-add-seat');
  };
  for (const name of ['Anna', 'Bernd', 'Clara']) {
    await addSeat(name);
    await host.locator('.player-list', { hasText: name }).waitFor();
    assert.equal(await host.inputValue('#seat-name'), '', 'Feld ist nach dem Hinzufügen leer');
  }
  await addSeat('Anna');
  await host.getByText('Dieser Name ist in diesem Spiel schon vergeben.').waitFor();
  assert.equal(await host.inputValue('#seat-name'), 'Anna', 'abgelehnter Name bleibt zum Korrigieren stehen');

  const guest = await newPlayer('Gast', PHONE);
  await joinGame(guest, codeFromUrl(host), 'Gast');
  await expectSheet(host, 'Gastgeber sieht den Beitritt', { 'Gast/Endsumme': 0 });
  await host.fill('#seat-name', 'Dis');
  await host.locator('#seat-name').evaluate((el) => el.setSelectionRange(1, 1));
  const scroll = () => host.locator('.score-wrap').evaluate((el) => el.scrollLeft);
  await host.locator('.score-wrap').evaluate((el) => { el.scrollLeft = 120; });
  await enter(guest, 'ones', 3);
  await expectSheet(host, 'Gastgeber sieht den Eintrag', { 'Gast/Einser': 3 });
  assert.equal(await scroll(), 120);
  await host.keyboard.type('or');
  assert.equal(await host.inputValue('#seat-name'), 'Doris');
});

test('Zwei Tabs: die zuletzt abgeschickte Anmeldung gilt', { timeout: 90_000 }, async () => {
  const first = await newPlayer('Tab 1');
  const register = async (username) => {
    await first.goto(`${base}/#/register`);
    await first.fill('#rg-user', username);
    await first.fill('#rg-display', username);
    await first.fill('#rg-pass', 'passwort123');
    await first.click('#rg-submit');
    await first.click('#nav-logout');
    await first.waitForSelector('#topnav a.accent');
  };
  await register('anna');
  await register('bernd');
  const second = await first.context().newPage();
  for (const [page, username] of [[first, 'anna'], [second, 'bernd']]) {
    await page.goto(`${base}/#/login`);
    await page.fill('#lg-user', username);
    await page.fill('#lg-pass', 'passwort123');
  }

  // Die Antwort für Tab 1 kommt erst an, nachdem sich Tab 2 später angemeldet hat.
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let annaToken;
  await first.route('**/api/auth/login', async (route) => {
    const response = await route.fetch();
    annaToken = (await response.json()).token;
    await held;
    await route.fulfill({ response });
  });
  const requested = first.waitForRequest('**/api/auth/login');
  await first.click('#login-form button[type=submit]');
  await requested;
  await second.click('#login-form button[type=submit]');
  await second.getByText('Hallo, bernd!').waitFor();
  const ended = first.waitForResponse('**/api/auth/logout');
  release();
  await first.getByText('Du bist inzwischen als bernd angemeldet.').waitFor();
  await ended;
  for (const page of [first, second]) assert.equal(await page.locator('.userchip').innerText(), 'bernd');

  // Annas ungenutzte Sitzung ist beendet, Bernds gilt noch.
  const me = (token) => first.evaluate(async (token) => (await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${token}` } })).status, token);
  assert.equal(await me(annaToken), 401);
  assert.equal(await me(await first.evaluate(() => localStorage.getItem('wb_session'))), 200);
});
