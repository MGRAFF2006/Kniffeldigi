// Würfelblock – SPA mit Hash-Routing.

import {
  api, getSession, getStoredUser, lastSignInAt, playerTokenFor, removePlayerToken, setLastSignInAt, setPlayerToken, setSession,
  storedUserRecord,
} from './api.js';
import { LABELS, MODES, allCategories, jokerApplies, lastRound, manualScoreOptions, scoreCategory } from './rules.js';

const app = document.getElementById('app');
const topnav = document.getElementById('topnav');

// ===== Hilfsfunktionen =====

function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let toastTimer = null;
function toast(message, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3500);
}

function defaultName() {
  const user = getStoredUser();
  return (user && user.displayName) || localStorage.getItem('wb_name') || '';
}

function rememberName(name) {
  localStorage.setItem('wb_name', name);
}

function bindRadioGroup(selector, onSelect) {
  app.querySelectorAll(selector).forEach((card) => {
    card.addEventListener('click', () => {
      app.querySelectorAll(selector).forEach((c) => {
        c.classList.toggle('selected', c === card);
        c.setAttribute('aria-checked', c === card ? 'true' : 'false');
      });
      onSelect(card);
    });
  });
}

function shareButtonsHTML(centered = false) {
  return `<div class="btn-row${centered ? ' center' : ''}">
    <button class="btn small" id="btn-qr">QR-Code zeigen</button>
    <button class="btn ghost small" id="btn-copycode">Code kopieren</button>
    <button class="btn ghost small" id="btn-copylink">Einladungslink kopieren</button>
    <button class="btn ghost small" id="btn-copywatch">Zuschauer-Link kopieren</button>
  </div>`;
}

const INK_COLORS = { blau: '#1d3fbd', schwarz: '#22242a', gruen: '#0e7a3d', lila: '#7027b8' };

function applyInk() {
  const key = localStorage.getItem('wb_ink') || 'blau';
  document.documentElement.style.setProperty('--ink', INK_COLORS[key] || INK_COLORS.blau);
}

function dieHTML(face, { held = false, index = null, clickable = false, blank = false } = {}) {
  const pipLayouts = {
    1: [5], 2: [1, 9], 3: [1, 5, 9], 4: [1, 3, 7, 9], 5: [1, 3, 5, 7, 9], 6: [1, 3, 4, 6, 7, 9],
  };
  const areas = { 1: '1/1', 3: '1/3', 4: '2/1', 5: '2/2', 6: '2/3', 7: '3/1', 9: '3/3' };
  const pips = blank ? '' : (pipLayouts[face] || [])
    .map((p) => `<span class="pip" style="grid-area:${areas[p]}"></span>`)
    .join('');
  const cls = `die${held ? ' held' : ''}${blank ? ' blank' : ''}`;
  if (clickable) {
    return `<button type="button" class="${cls}" data-die="${index}" data-face="${face}" aria-label="Würfel ${face}${held ? ', festgehalten' : ''}">${pips}</button>`;
  }
  return `<span class="${cls}" data-face="${face}">${pips}</span>`;
}

// ===== Navigation =====

function renderNav() {
  const session = getSession();
  const user = getStoredUser();
  topnav.innerHTML = user
    ? `<a href="#/" class="paper-home">Startblatt</a>
       <span class="userchip">${esc(user.displayName)}</span>
       <a href="#/settings">Einstellungen</a>
       <a href="#/" id="nav-logout">Abmelden</a>`
    : `<a href="#/" class="paper-home">Startblatt</a>
       <a href="#/settings">Einstellungen</a>
       <a href="#/login" class="accent">Anmelden</a>`;
  const logout = document.getElementById('nav-logout');
  if (logout) {
    logout.addEventListener('click', async (e) => {
      e.preventDefault();
      // Ein anderer Tab hat das Konto gewechselt: erst die neue Sitzung anzeigen, nicht sie abmelden.
      if (session !== getSession()) { sessionChanged(); return; }
      const navigation = navigationGeneration;
      try { await api.logout(); } catch {}
      if (session !== getSession()) return;
      if (!isCurrentView(navigation)) {
        // Inzwischen läuft eine andere Ansicht – nicht wegnavigieren oder Eingaben verwerfen.
        endSession();
        return;
      }
      setSession(null);
      renderNav();
      location.hash = '#/';
      route();
      toast('Abgemeldet. Bis zum nächsten Wurf!');
    });
  }
}

// ===== Landing =====

const GAME_CODE = /^[A-Z0-9]{5}$/;

// Eine installierte App öffnet immer das Startblatt. Der Link dort führt zurück in die laufende Runde.
const LAST_GAME_KEY = 'wb_last_game';

function rememberGame(code) {
  try { localStorage.setItem(LAST_GAME_KEY, code); } catch { /* voller Speicher: nur der Link fehlt */ }
}

function forgetGame(code) {
  if (localStorage.getItem(LAST_GAME_KEY) === code) localStorage.removeItem(LAST_GAME_KEY);
}

function resumeHTML() {
  const code = localStorage.getItem(LAST_GAME_KEY);
  if (!code || !playerTokenFor(code)) return '';
  return `<p class="resume"><a class="btn red" href="#/game/${esc(code)}">Zurück zum Spiel ${esc(code)}</a></p>`;
}

function renderResume() {
  const el = document.getElementById('resume');
  if (el) el.innerHTML = resumeHTML();
}

// Der Server kennt den gespeicherten Platz nicht mehr. Hat ein anderer Tab inzwischen einen neuen, bleibt der.
function forgetLostSeat(game, state) {
  if (!game.token || state.you !== null) return false;
  if (playerTokenFor(game.code) === game.token) removePlayerToken(game.code);
  return true;
}

// inviteCode: Code aus einem Einladungslink, der auf diesem Gerät noch keinen Platz hat.
function viewLanding(inviteCode = null) {
  const navigation = navigationGeneration;
  document.title = 'Würfelblock – Kniffel & Yatzy online';
  const name = defaultName();
  app.innerHTML = `
    <section class="hero">
      <button type="button" class="hero-dice" id="landing-dice" aria-label="Fünf Würfel rollen">
        ${[2, 6, 5, 3, 4].map((f) => dieHTML(f)).join('')}
        <span class="roll-label">antippen &amp; würfeln</span>
      </button>
      <p class="form-number">BLOCK 01 · DIGITALER SPIELBOGEN</p>
      <h1>Kniffel <span>/</span> Yatzy</h1>
      <p class="tagline">Echte Würfel. Ein gemeinsamer Block. Jeder trägt die eigene Wertung ein.</p>
      ${inviteCode === null ? `<div id="resume">${resumeHTML()}</div>` : ''}
    </section>

    <div class="landing-grid">
      <section class="sheet" aria-labelledby="join-title">
        <div class="sheet-head"><h2 id="join-title">Spiel beitreten</h2><span class="sub">${inviteCode === null ? 'Code eingeben &amp; loslegen' : 'Einladung · Name eingeben'}</span></div>
        <div class="sheet-body">
          <div class="name-line">
            <label for="join-code">Spielcode:</label>
            <input id="join-code" class="code-input" maxlength="5" placeholder="ABC23" autocomplete="off" spellcheck="false" value="${esc(inviteCode)}" />
          </div>
          <div class="name-line">
            <label for="join-name">Dein Name:</label>
            <input id="join-name" class="hand-input" maxlength="20" placeholder="z. B. Melanie" value="${esc(name)}" />
          </div>
          <div class="btn-row">
            <button class="btn red big" id="btn-join">Mitspielen</button>
            <button class="btn ghost" id="btn-watch">Live ansehen</button>
          </div>
          <p class="error-text" id="join-error" role="alert"></p>
        </div>
      </section>

      <section class="sheet" aria-labelledby="create-title">
        <div class="sheet-head"><h2 id="create-title">Neuen Block anlegen</h2><span class="sub">Du bekommst einen Code zum Teilen</span></div>
        <div class="sheet-body">
          <div class="mode-cards" role="radiogroup" aria-label="Spielmodus">
            <button type="button" class="mode-card selected" data-mode="kniffel" role="radio" aria-checked="true">
              <h3>Kniffel</h3>
              <ul>
                <li>Dreier- &amp; Viererpasch</li>
                <li>Straßen: 30 / 40 Punkte</li>
                <li>Bonus +35 ab 63 oben</li>
              </ul>
            </button>
            <button type="button" class="mode-card" data-mode="yatzy" role="radio" aria-checked="false">
              <h3>Yatzy</h3>
              <ul>
                <li>Ein Paar &amp; zwei Paare</li>
                <li>Straßen: 15 / 20 Punkte</li>
                <li>Bonus +50 ab 63 oben</li>
              </ul>
            </button>
            <button type="button" class="mode-card" data-mode="punkte" role="radio" aria-checked="false">
              <h3>Punkteblock</h3>
              <ul>
                <li>Für Karten- und Brettspiele mit Punkten je Runde</li>
                <li>Höchste oder niedrigste Summe gewinnt</li>
              </ul>
            </button>
          </div>
          <div id="points-options" hidden>
            <div class="name-line">
              <label for="create-game-name">Spiel (optional):</label>
              <input id="create-game-name" class="hand-input" maxlength="20" placeholder="z. B. Rommé" autocomplete="off" />
            </div>
            <label class="paper-option">
              <input type="checkbox" id="create-low-wins" />
              <span>
                <strong>Niedrigste Summe gewinnt</strong>
                <span class="paper-option-hint">Für Spiele, in denen Punkte schlecht sind. Sonst gewinnt die höchste Summe.</span>
              </span>
            </label>
          </div>
          <div class="style-cards" id="style-cards" role="radiogroup" aria-label="Spielart">
            <button type="button" class="style-card selected" data-entry="manual" role="radio" aria-checked="true">
              <strong>Analog spielen / digital eintragen</strong>
              <span>Ihr würfelt echt – jeder führt seinen Bogen in der App und alle sehen live, was noch fehlt.</span>
            </button>
            <button type="button" class="style-card" data-entry="digital" role="radio" aria-checked="false">
              <strong>Komplett digital würfeln</strong>
              <span>Die App würfelt rundenbasiert – für Spielrunden über Distanz.</span>
            </button>
          </div>
          <label class="paper-option" id="host-paper-wrap">
            <input type="checkbox" id="create-host-paper" />
            <span>
              <strong>Als digitaler Papierblock (optional)</strong>
              <span class="paper-option-hint">Du trägst für alle ein und kannst Mitspieler hinzufügen, die nicht selbst beitreten.</span>
            </span>
          </label>
          <div class="name-line">
            <label for="create-name">Dein Name:</label>
            <input id="create-name" class="hand-input" maxlength="20" placeholder="z. B. Peter" value="${esc(name)}" />
          </div>
          <div class="btn-row">
            <button class="btn big" id="btn-create">Block anlegen</button>
          </div>
          <p class="error-text" id="create-error"></p>
        </div>
      </section>
    </div>

    <div class="features">
      <div class="feature"><b>01</b><h3>Ein Block für alle</h3><p>Jeder führt die eigene Spalte. Summen und offene Felder bleiben für alle sichtbar.</p></div>
      <div class="feature"><b>02</b><h3>Live-Ansicht</h3><p>Mit dem Spielcode kann die Runde ohne Anmeldung verfolgt werden.</p></div>
      <div class="feature"><b>03</b><h3>Spielprotokoll</h3><p>Konten speichern Ergebnisse, Siege und persönliche Bestwerte.</p></div>
    </div>
  `;

  const landingDice = document.getElementById('landing-dice');
  let diceRolling = false;
  landingDice.addEventListener('click', () => {
    if (diceRolling) return;
    diceRolling = true;
    landingDice.classList.add('is-rolling');
    let frames = 0;
    const timer = setInterval(() => {
      landingDice.querySelectorAll('.die').forEach((die) => {
        const face = Math.floor(Math.random() * 6) + 1;
        die.outerHTML = dieHTML(face);
      });
      if (++frames >= 8) {
        clearInterval(timer);
        landingDice.classList.remove('is-rolling');
        diceRolling = false;
      }
    }, 75);
  });

  const codeInput = document.getElementById('join-code');
  codeInput.addEventListener('input', () => (codeInput.value = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '')));

  const joinError = document.getElementById('join-error');
  function readCode() {
    const code = codeInput.value.trim();
    const valid = GAME_CODE.test(code);
    joinError.textContent = valid ? '' : 'Bitte gib den 5-stelligen Spielcode ein.';
    return valid ? code : null;
  }
  if (inviteCode !== null) readCode();

  let selectedMode = 'kniffel';
  let selectedEntry = 'manual';
  const hostPaperWrap = document.getElementById('host-paper-wrap');
  const hostPaperInput = document.getElementById('create-host-paper');
  const syncOptions = () => {
    const rounds = !!MODES[selectedMode].rounds;
    document.getElementById('points-options').hidden = !rounds;
    document.getElementById('style-cards').hidden = rounds;
    const show = rounds || selectedEntry === 'manual';
    hostPaperWrap.hidden = !show;
    if (!show) hostPaperInput.checked = false;
  };
  syncOptions();
  bindRadioGroup('.mode-card', (card) => {
    selectedMode = card.dataset.mode;
    syncOptions();
  });
  bindRadioGroup('.style-card', (card) => {
    selectedEntry = card.dataset.entry;
    syncOptions();
  });

  document.getElementById('btn-join').addEventListener('click', async () => {
    const code = readCode();
    if (!code) return;
    const playerName = document.getElementById('join-name').value.trim();
    if (playerTokenFor(code)) { openGame(code); return; }
    if (playerName.length < 2) { joinError.textContent = 'Bitte gib deinen Namen ein (mind. 2 Zeichen).'; return; }
    try {
      rememberName(playerName);
      const data = await api.joinGame(code, playerName);
      // Ein verspäteter Beitritt darf nicht den Platz ersetzen, den der Nutzer in diesem Spiel schon nutzt.
      if (isCurrentView(navigation) || !playerTokenFor(data.code)) setPlayerToken(data.code, data.playerToken);
      if (!isCurrentView(navigation)) return;
      openGame(data.code);
      // Kam nur die Antwort auf einen früheren Versuch nicht an, gilt der Platz mit dem Namen von damals.
      if (data.name && data.name !== playerName) toast(`Du bist schon als „${data.name}“ dabei.`);
    } catch (err) {
      if (!isCurrentView(navigation)) return;
      joinError.textContent = err.message;
    }
  });

  document.getElementById('btn-watch').addEventListener('click', async () => {
    const code = readCode();
    if (!code) return;
    try {
      await api.gameState(code, undefined, null);
      if (!isCurrentView(navigation)) return;
      location.hash = `#/watch/${code}`;
    } catch (err) {
      if (!isCurrentView(navigation)) return;
      joinError.textContent = err.message;
    }
  });

  document.getElementById('btn-create').addEventListener('click', async () => {
    const playerName = document.getElementById('create-name').value.trim();
    const errEl = document.getElementById('create-error');
    errEl.textContent = '';
    if (playerName.length < 2) { errEl.textContent = 'Bitte gib deinen Namen ein (mind. 2 Zeichen).'; return; }
    try {
      rememberName(playerName);
      const rounds = !!MODES[selectedMode].rounds;
      const entry = rounds ? 'manual' : selectedEntry;
      const hostPaper = entry === 'manual' && hostPaperInput.checked;
      const data = await api.createGame(selectedMode, playerName, entry, hostPaper, rounds ? {
        title: document.getElementById('create-game-name').value.trim(),
        lowWins: document.getElementById('create-low-wins').checked,
      } : {});
      setPlayerToken(data.code, data.playerToken);
      if (!isCurrentView(navigation)) return;
      location.hash = `#/game/${data.code}`;
    } catch (err) {
      if (!isCurrentView(navigation)) return;
      errEl.textContent = err.message;
    }
  });
}

// Beim Beitritt über einen Einladungslink steht die Spiel-URL schon da: Dann gibt es kein hashchange.
function openGame(code) {
  const hash = `#/game/${code}`;
  if (location.hash === hash) route();
  else location.hash = hash;
}

// ===== Spielansicht (Spieler + Zuschauer) =====

let poller = null;
let currentGame = null;
let rollAnimation = null;
let navigationGeneration = 0;
let routedHash = null;

function currentHash() {
  return location.hash || '#/';
}

// Eine Ansicht gehört noch dem Nutzer, solange weder Route noch URL gewechselt haben
// (ein hashchange kann noch ausstehen).
function isCurrentView(navigation) {
  return navigation === navigationGeneration && currentHash() === routedHash;
}

// Spielzugriff läuft über den Spieler-Token, nicht über die Konto-Sitzung.
function isCurrentGame(game) {
  return currentGame === game && currentHash() === routedHash;
}

// Kontodaten zeigen nur Navigation und Einstellungen; beide folgen jedem Sitzungswechsel.
function sessionChanged() {
  renderNav();
  if (currentHash().startsWith('#/settings')) route();
}

function endSession() {
  setSession(null);
  sessionChanged();
}

function stopPolling() {
  navigationGeneration++;
  if (poller) { clearInterval(poller); poller = null; }
  clearTimeout(rollAnimation);
  rollAnimation = null;
  currentGame = null;
}

async function viewGame(code, spectator, { opened = true } = {}) {
  // Der Platz gehört zur Spielansicht: ein Beitritt in einem anderen Tab ersetzt den
  // gemeinsamen gespeicherten Token, darf aber nicht für diese Ansicht weiterspielen.
  const game = { code, version: 0, spectator, token: spectator ? null : playerTokenFor(code), requests: 0, answered: 0 };
  currentGame = game;
  // Schon beim Öffnen: Eine langsame Antwort darf kein später geöffnetes Spiel eines anderen Tabs ersetzen.
  if (opened && !spectator) rememberGame(code);
  document.title = `Spiel ${code} – Würfelblock`;
  app.innerHTML = '<p class="muted loading"><span class="spin">🎲</span> Spiel wird geladen …</p>';
  try {
    const data = await api.gameState(code, undefined, game.token);
    if (!isCurrentGame(game)) return;
    if (forgetLostSeat(game, data.state)) {
      // Ein anderer Tab hat schon einen neuen Platz: damit laden, ohne dass es als neu geöffnet zählt.
      // Sonst wieder wie eine Einladung behandeln.
      if (playerTokenFor(code)) viewGame(code, false, { opened: false });
      else route();
      return;
    }
    game.code = data.code;
    game.version = data.version;
    renderGame(data.state);
    poller = setInterval(pollGame, 1500);
  } catch (err) {
    if (!isCurrentGame(game)) return;
    if (err.status === 404) forgetGame(code);
    showGameError(err.message);
  }
}

function showGameError(message) {
  stopPolling();
  closeEntryModal();
  closeInviteQr();
  app.innerHTML = `
    <section class="sheet auth-wrap"><div class="sheet-head"><h2>Hoppla</h2></div>
    <div class="sheet-body"><p>${esc(message)}</p>
    <div class="btn-row"><a class="btn" href="#/">Zur Startseite</a></div></div></section>`;
}

// Zeigt statt „Live“, dass der Block gerade nicht aktualisiert wird. Antworten können sich überholen;
// es zählt die zuletzt gesendete Anfrage.
function setOffline(game, request, offline) {
  if (request < game.answered) return;
  game.answered = request;
  if (!!game.offline === offline) return;
  game.offline = offline;
  const pill = document.getElementById('game-status');
  if (pill) pill.outerHTML = statusPillHTML(game);
}

function statusPillHTML({ status, offline }) {
  const [cls, text] = offline
    ? ['offline', 'Keine Verbindung']
    : { lobby: ['lobby', 'Lobby'], playing: ['live', '● Live'], finished: ['done', 'Beendet'] }[status];
  return `<span class="statuspill ${cls}" id="game-status">${text}</span>`;
}

async function pollGame() {
  const game = currentGame;
  if (!game || rollAnimation || !isCurrentGame(game)) return;
  const request = ++game.requests;
  try {
    const data = await api.gameState(game.code, game.version, game.token);
    if (!isCurrentGame(game)) return;
    setOffline(game, request, false);
    if (data && data.version > game.version) {
      game.version = data.version;
      forgetLostSeat(game, data.state);
      renderGame(data.state);
    }
  } catch (err) {
    if (!isCurrentGame(game)) return;
    if (err.status === 404) {
      forgetGame(game.code);
      showGameError(err.message);
    } else setOffline(game, request, true);
  }
}

/** Liefert true, wenn der Server die Aktion ausgeführt hat. */
async function doAction(action, { animateRoll = false, onError = (err) => toast(err.message, true) } = {}) {
  const game = currentGame;
  if (!game || !isCurrentGame(game)) return false;
  const request = ++game.requests;
  try {
    const data = await api.gameAction(game.code, action, game.token);
    if (!isCurrentGame(game)) return true;
    setOffline(game, request, false);
    if (data.version < game.version) return true;
    game.version = data.version;
    clearTimeout(rollAnimation);
    rollAnimation = null;
    if (animateRoll) {
      app.querySelectorAll('.dice-tray .die').forEach((d) => d.classList.add('rolling'));
      const animation = setTimeout(() => {
        if (!isCurrentGame(game) || rollAnimation !== animation) return;
        rollAnimation = null;
        if (data.version === game.version) renderGame(data.state);
      }, 420);
      rollAnimation = animation;
    } else {
      renderGame(data.state);
    }
    return true;
  } catch (err) {
    if (!isCurrentGame(game)) return false;
    setOffline(game, request, err.status === 0);
    onError(err);
    return false;
  }
}

// Beim Punkteblock ist der Name frei wählbar.
function blockName(state) {
  return MODES[state.mode].rounds ? esc(state.modeName) : `${state.modeName}-Block`;
}

function sheetRowsFor(state) {
  const { mode } = state;
  const m = MODES[mode];
  if (m.rounds) {
    // Alle gespielten Runden und, solange das Spiel läuft, die nächste.
    const shown = lastRound(state.players) + (state.status === 'finished' ? 0 : 1);
    return [
      ...m.lower.slice(0, shown).map((cat) => ({ type: 'cat', cat })),
      { type: 'calc', key: 'grandTotal', label: 'Gesamt', grand: true },
    ];
  }
  const rows = [{ type: 'section', label: 'Oberer Teil' }];
  for (const cat of m.upper) rows.push({ type: 'cat', cat });
  rows.push(
    { type: 'calc', key: 'upperSum', label: 'Summe oben' },
    { type: 'calc', key: 'bonus', label: `Bonus (+${m.upperBonus.points} ab ${m.upperBonus.threshold})` },
    { type: 'calc', key: 'upperTotal', label: 'Gesamt oberer Teil' },
    { type: 'section', label: 'Unterer Teil' }
  );
  for (const cat of m.lower) rows.push({ type: 'cat', cat });
  rows.push({ type: 'calc', key: 'lowerSum', label: 'Summe unterer Teil' });
  if (m.extraYahtzeeBonus) rows.push({ type: 'calc', key: 'extraBonus', label: 'Kniffel-Bonus (+50 je Extra)' });
  rows.push({ type: 'calc', key: 'grandTotal', label: 'Endsumme', grand: true });
  return rows;
}

function categoryDice(mode, cat) {
  const index = MODES[mode].upper.indexOf(cat);
  if (index < 0) return '';
  const face = index + 1;
  return `<span class="category-dice" aria-hidden="true">${[0, 1, 2].map(() => dieHTML(face)).join('')}</span>`;
}

/** Eigene Spalte immer zuerst – so findet man den Eintrag sofort. */
function playerOrder(state) {
  const indices = state.players.map((_, i) => i);
  const me = state.you;
  if (me == null || me < 0) return indices;
  return [me, ...indices.filter((i) => i !== me)];
}

function canEditPlayer(state, playerIndex, { manualPick = false } = {}) {
  if (!manualPick) return false;
  if (state.you === playerIndex) return true;
  return !!(state.hostPaper && state.isHost);
}

function renderScoresheet(state, { digitalPick = false, manualPick = false } = {}) {
  const mode = state.mode;
  const labels = LABELS[mode];
  const { rounds } = MODES[mode];
  const rows = sheetRowsFor(state);
  const turnIndex = state.turn ? state.turn.player : -1;
  const dice = state.turn ? state.turn.dice : null;
  const me = state.you;
  const order = playerOrder(state);
  const playerCount = state.players.length;

  const colgroup = `<colgroup><col class="category-col" />${rounds ? '' : '<col class="rule-col" />'}${order
    .map((pi) => `<col class="player-col${pi === turnIndex && state.status === 'playing' ? ' turncol' : ''}${pi === me ? ' me-col' : ''}" />`)
    .join('')}</colgroup>`;

  const header = `<thead><tr>
    ${rounds ? '<td></td>' : `<th class="sheet-corner" colspan="2">${state.modeName}-Block</th>`}
    ${order.map((pi, col) => {
      const p = state.players[pi];
      return `<th class="${pi === me ? 'me' : ''}" title="${esc(p.name)}"><span class="game-number">Spiel ${col + 1}</span><span class="player-name">${esc(p.name)}${pi === me ? ' (du)' : ''}</span></th>`;
    }).join('')}
  </tr></thead>`;

  const bodyRows = rows.map((row) => {
    if (row.type === 'section') {
      return `<tr class="section"><th colspan="${playerCount + 2}">${row.label}</th></tr>`;
    }
    if (row.type === 'calc') {
      const cells = order
        .map((pi) => {
          const p = state.players[pi];
          // Analogmodus, Kniffel: weiteren Kniffel als Bonus verbuchen / zurücknehmen.
          let bonusBtn = '';
          if (row.key === 'extraBonus' && canEditPlayer(state, pi, { manualPick })) {
            if (p.scores.kniffel === 50) {
              bonusBtn += ` <button type="button" class="bonus-btn" data-extra-bonus="${pi}" title="Noch ein Kniffel gewürfelt? +50 Bonuspunkte">+50</button>`;
            }
            if (p.extraYahtzees > 0) {
              bonusBtn += ` <button type="button" class="bonus-btn" data-extra-bonus-minus="${pi}" title="Einen Kniffel-Bonus zurücknehmen">−50</button>`;
            }
          }
          return `<td class="val">${p.totals[row.key]}${bonusBtn}</td>`;
        })
        .join('');
      const note =
        row.key === 'bonus'
          ? `plus ${MODES[mode].upperBonus.points}`
          : row.key === 'extraBonus'
            ? '+50 je Extra'
            : '→';
      return `<tr class="totals${row.grand ? ' grand' : ''}"><th class="cat"><span class="catname">${row.label}</span></th>${rounds ? '' : `<td class="rulenote total-note">${note}</td>`}${cells}</tr>`;
    }
    // Kategorie-Zeile
    const [catName, catHint] = labels[row.cat];
    const cells = order
      .map((pi) => {
        const p = state.players[pi];
        const editable = canEditPlayer(state, pi, { manualPick });
        const score = p.scores[row.cat];
        if (typeof score === 'number') {
          const shown = score === 0 && !rounds ? '<span class="strike">0</span>' : score;
          if (editable) {
            return `<td class="val own-edit${score === 0 ? ' zero' : ''}" data-cat="${row.cat}" data-player="${pi}" data-current="${score}" role="button" tabindex="0" title="${catName} ändern oder rückgängig machen">${shown}</td>`;
          }
          return `<td class="val${score === 0 ? ' zero' : ''}">${shown}</td>`;
        }
        if (digitalPick && pi === me && dice) {
          const joker = jokerApplies(mode, dice, state.players[me].scores);
          const preview = scoreCategory(mode, row.cat, dice, joker);
          return `<td class="val pick" data-cat="${row.cat}" role="button" tabindex="0" title="Hier eintragen: ${preview} Punkte">${preview}</td>`;
        }
        // Ein beendeter Punkteblock kann leere Felder haben; sie zählen 0.
        if (editable && !(rounds && state.status === 'finished')) {
          return `<td class="val pick manual" data-cat="${row.cat}" data-player="${pi}" role="button" tabindex="0" title="${catName} eintragen">✎</td>`;
        }
        return `<td class="val"></td>`;
      })
      .join('');
    if (rounds) return `<tr><th class="cat"><span class="catname">${catName}</span></th>${cells}</tr>`;
    return `<tr><th class="cat"><span class="catname">${catName}</span>${categoryDice(mode, row.cat)}</th><td class="rulenote">${catHint}</td>${cells}</tr>`;
  });

  return `<div class="score-wrap"><table class="scoresheet${rounds ? ' points' : ''}" style="--player-cols:${playerCount}">${colgroup}${header}<tbody>${bodyRows.join('')}</tbody></table></div>`;
}

function filledCount(player) {
  return Object.values(player.scores).filter((v) => typeof v === 'number').length;
}

function renderGame(state) {
  if (!currentGame) return;
  const game = currentGame;
  const { code, spectator } = currentGame;
  const me = state.you;
  const isPlayer = !spectator && me !== null;
  const manual = state.entry === 'manual';
  const turn = state.turn;
  const myTurn = !manual && isPlayer && state.status === 'playing' && turn && turn.player === me;
  const canPick = myTurn && turn.rolls > 0;
  // Analog: Eintragen während des Spiels, Korrigieren auch noch nach Spielende.
  const manualPick = manual && isPlayer && state.status !== 'lobby';
  const totalCats = allCategories(state.mode).length;
  const { rounds } = MODES[state.mode];

  game.status = state.status;
  game.state = state;
  // --- Würfelbereich / Analog-Panel ---
  let trayHTML = '';
  if (manual && state.status === 'playing') {
    const myMissing = isPlayer ? totalCats - filledCount(state.players[me]) : null;
    let info = !isPlayer
      ? '<p class="tray-info">Hier wird analog gewürfelt – die Spieler tragen ihre Punkte selbst ein.</p>'
      : myMissing === 0
        ? '<p class="tray-info">✔ Dein Bogen ist voll! Warte, bis die anderen fertig sind.</p>'
        : `<p class="tray-info">Würfle am Tisch und trage dein Ergebnis über die <strong>✎-Felder</strong> in deiner Spalte ein.<br />
           Dir ${myMissing === 1 ? 'fehlt noch <strong>1 Feld</strong>' : `fehlen noch <strong>${myMissing} von ${totalCats} Feldern`}</strong>.</p>`;
    if (rounds) {
      info = `<p class="tray-info">${isPlayer ? 'Trage nach jeder Runde deine Punkte über das <strong>✎-Feld</strong> ein. ' : ''}Es gewinnt die ${state.lowWins ? 'niedrigste' : 'höchste'} Summe.</p>`;
    }
    const analogSub = state.hostPaper
      ? `${blockName(state)} · digitaler Papierblock`
      : `${blockName(state)} · Mitspieler können jederzeit dazukommen`;
    if (state.hostPaper && isPlayer && state.isHost) {
      info = `<p class="tray-info">Papierblock: Trage die Ergebnisse für alle Spalten ein${state.players.length < 8 ? ' und füge fehlende Mitspieler unter „Host“ hinzu' : ''}.</p>`;
    }
    trayHTML = `
      <section class="sheet">
        <div class="sheet-head"><h2>${rounds ? 'Spieleabend' : 'Analoger Würfelabend'}</h2><span class="sub">${analogSub}</span></div>
        <div class="sheet-body">
          ${info}
          ${shareButtonsHTML(true)}
        </div>
      </section>`;
  } else if (state.status === 'playing' && turn) {
    const current = state.players[turn.player];
    const rolled = turn.rolls > 0;
    const diceHTML = turn.dice
      .map((face, i) =>
        dieHTML(face, {
          held: turn.held[i],
          index: i,
          clickable: myTurn && rolled && turn.rolls < 3,
          blank: !rolled,
        })
      )
      .join('');
    const info = myTurn
      ? `<span class="turnname">Du bist dran!</span> · Wurf ${turn.rolls}/3`
      : `<span class="turnname">${esc(current.name)}</span> ist am Zug · Wurf ${turn.rolls}/3`;
    trayHTML = `
      <section class="sheet">
        <div class="sheet-head"><h2>Runde ${state.round}</h2><span class="sub">${state.modeName}-Block</span></div>
        <div class="sheet-body compact">
          <p class="tray-info">${info}</p>
          <div class="dice-tray">${diceHTML}</div>
          ${myTurn && turn.rolls > 0 && turn.rolls < 3 ? '<p class="hold-hint">Tipp: Würfel anklicken, um sie festzuhalten.</p>' : ''}
          ${
            myTurn
              ? `<div class="tray-actions">
                   <button class="btn red big" id="btn-roll" ${turn.rolls >= 3 ? 'disabled' : ''}>🎲 ${turn.rolls === 0 ? 'Würfeln' : `Nochmal (${3 - turn.rolls} übrig)`}</button>
                 </div>
                 ${canPick ? '<p class="hold-hint">…oder trage dein Ergebnis unten im Block ein.</p>' : ''}`
              : '<div class="tray-actions"></div>'
          }
        </div>
      </section>`;
  } else if (state.status === 'lobby') {
    trayHTML = `
      <section class="sheet">
        <div class="sheet-head"><h2>Warten auf Mitspieler</h2><span class="sub">${state.modeName}-Block</span></div>
        <div class="sheet-body">
          <p>Teile den Spielcode <strong class="hand-code">${esc(code)}</strong>
          oder den Link – Mitspieler treten über die Startseite bei.</p>
          ${shareButtonsHTML()}
          ${
            isPlayer && me === 0
              ? `<div class="btn-row"><button class="btn red big" id="btn-start">Spiel starten (${state.players.length} ${state.players.length === 1 ? 'Spieler' : 'Spieler'})</button></div>
                 ${state.players.length === 1 ? '<p class="muted">Du kannst auch alleine trainieren – oder warte, bis alle da sind.</p>' : ''}`
              : isPlayer
                ? '<p class="muted">Warte, bis der Spielleiter das Spiel startet …</p>'
                : '<p class="muted">Das Spiel hat noch nicht begonnen.</p>'
          }
        </div>
      </section>`;  
  } else if (state.status === 'finished' && state.results) {
    const winner = state.results[0];
    trayHTML = `
      <section class="sheet">
        <div class="result-banner">
          <div class="trophy">🏆</div>
          <h2>${esc(state.results.filter((r) => r.place === 1).map((r) => r.name).join(' & '))} gewinnt!</h2>
          <p class="muted">${esc(state.modeName)} · ${state.players.length} Spieler · Endstand ${winner.total} Punkte</p>
          <ol class="result-list">
            ${state.results
              .map((r) => `<li class="${r.place === 1 ? 'first' : ''}"><span class="place">${r.place}.</span><span class="rname">${esc(r.name)}</span><span class="rscore">${r.total} Pkt.</span></li>`)
              .join('')}
          </ol>
          <div class="btn-row center">
            ${state.isHost ? '<button type="button" class="btn red" id="btn-reset">Noch einmal (Mitspieler behalten)</button>' : ''}
            <a class="btn ghost" href="#/">Zur Startseite</a>
          </div>
        </div>
      </section>`;
  }

  // Host-Steuerung: Reset während des Spiels + Papierblock-Mitspieler
  let hostToolsHTML = '';
  if (isPlayer && state.isHost) {
    const seatForm = state.hostPaper && state.status !== 'finished' && state.players.length < 8
      ? `<div class="add-seat">
           <input id="seat-name" class="hand-input" maxlength="20" placeholder="Name hinzufügen" />
           <button type="button" class="btn small" id="btn-add-seat">Platz hinzufügen</button>
         </div>`
      : '';
    const showReset = state.status === 'playing';
    if (state.hostPaper || showReset) {
      hostToolsHTML = `
        <section class="sheet">
          <div class="sheet-head"><h2>Host</h2><span class="sub">${state.hostPaper ? 'Papierblock' : 'Spielleitung'}</span></div>
          <div class="sheet-body">
            ${state.hostPaper ? '<p class="muted" style="margin-top:0">Du kannst alle Spalten ausfüllen und Mitspieler ohne eigenen Beitritt eintragen.</p>' : ''}
            ${seatForm}
            ${rounds && showReset ? `<p class="muted">Nach der letzten Runde beendest du das Spiel. Dann steht die Rangliste fest.</p>
              <div class="btn-row"><button type="button" class="btn red" id="btn-finish"${lastRound(state.players) ? '' : ' disabled'}>Spiel beenden</button></div>` : ''}
            ${showReset ? '<div class="btn-row"><button type="button" class="btn ghost small" id="btn-reset">Neues Spiel (Mitspieler behalten)</button></div>' : ''}
          </div>
        </section>`;
    }
  }

  // --- Seitenleiste ---
  const order = playerOrder(state);
  const playersHTML = order
    .map((i) => {
      const p = state.players[i];
      const tags = [];
      if (i === 0) tags.push('<span class="tag">Host</span>');
      if (state.status === 'playing' && turn && turn.player === i) tags.push('<span class="tag turn">am Zug</span>');
      if (manual && state.status !== 'lobby') {
        const filled = filledCount(p);
        tags.push(rounds
          ? `<span class="tag" title="Eingetragene Runden">${filled} ${filled === 1 ? 'Runde' : 'Runden'}</span>`
          : `<span class="tag${filled === totalCats ? ' turn' : ''}" title="Ausgefüllte Felder">${filled}/${totalCats}</span>`);
      }
      if (p.hasAccount) tags.push('<span class="tag" title="Ergebnis wird im Konto gespeichert">📒</span>');
      return `<li><span class="pname">${esc(p.name)}${i === me ? ' (du)' : ''}</span>${tags.join('')}</li>`;
    })
    .join('');

  const logHTML = [...state.log]
    .reverse()
    .map((entry) => {
      const revert = isPlayer && entry.canRevert && entry.id != null
        ? `<button type="button" class="log-revert" data-log-id="${entry.id}" title="Auf diesen Stand zurücksetzen">↺</button>`
        : '';
      return `<li><span class="log-text">${esc(entry.text)}</span>${revert}</li>`;
    })
    .join('');

  // Ein Update ersetzt die ganze Ansicht: Tabellenposition und angefangenen Namen übernehmen.
  const tableScroll = app.querySelector('.score-wrap')?.scrollLeft ?? 0;
  const oldSeatInput = document.getElementById('seat-name');
  const seatDraft = oldSeatInput?.value ?? '';
  const seatSelection = oldSeatInput && document.activeElement === oldSeatInput
    ? [oldSeatInput.selectionStart, oldSeatInput.selectionEnd, oldSeatInput.selectionDirection]
    : null;

  app.innerHTML = `
    <div class="game-top">
      <h1>${esc(state.modeName)} ${spectator ? '· Zuschauermodus' : ''}${state.hostPaper && !spectator ? ' · Papierblock' : ''}</h1>
      <div class="game-top-meta">
        ${statusPillHTML(game)}
        <span class="codebadge" title="Spielcode">Code <span class="code">${esc(code)}</span></span>
      </div>
    </div>
    <div class="game-layout">
      <div>
        ${trayHTML}
        <h2 class="section-title">Spielbogen</h2>
        ${renderScoresheet(state, { digitalPick: canPick, manualPick })}
      </div>
      <aside class="side-panel">
        ${hostToolsHTML}
        <section class="sheet">
          <div class="sheet-head"><h2>Spieler</h2><span class="sub">${state.players.length}/8</span></div>
          <div class="sheet-body"><ul class="player-list">${playersHTML || '<li class="muted">Noch niemand da.</li>'}</ul></div>
        </section>
        <section class="sheet">
          <div class="sheet-head"><h2>Protokoll</h2><span class="sub">${state.log.length} Einträge</span></div>
          <div class="sheet-body"><ul class="gamelog">${logHTML || '<li>Noch nichts passiert.</li>'}</ul></div>
        </section>
      </aside>
    </div>
  `;

  if (tableScroll) app.querySelector('.score-wrap').scrollLeft = tableScroll;
  const seatInput = document.getElementById('seat-name');
  if (seatInput) {
    seatInput.value = seatDraft;
    if (seatSelection) {
      seatInput.focus({ preventScroll: true });
      seatInput.setSelectionRange(...seatSelection);
    }
  }

  // --- Events ---
  const startBtn = document.getElementById('btn-start');
  if (startBtn) startBtn.addEventListener('click', () => doAction({ type: 'start' }));

  const rollBtn = document.getElementById('btn-roll');
  if (rollBtn) rollBtn.addEventListener('click', () => doAction({ type: 'roll' }, { animateRoll: true }));

  const copyBtn = (id, text, msg) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(text);
        if (!isCurrentGame(game)) return;
        toast(msg);
      } catch {
        if (!isCurrentGame(game)) return;
        toast(text);
      }
    });
  };
  const base = `${location.origin}${location.pathname}`;
  document.getElementById('btn-qr')?.addEventListener('click', () => showInviteQr(code, `${base}#/game/${code}`));
  copyBtn('btn-copycode', code, 'Spielcode kopiert!');
  copyBtn('btn-copylink', `${base}#/game/${code}`, 'Einladungslink kopiert!');
  copyBtn('btn-copywatch', `${base}#/watch/${code}`, 'Zuschauer-Link kopiert!');

  app.querySelectorAll('button.die[data-die]').forEach((el) => {
    el.addEventListener('click', () => doAction({ type: 'hold', die: Number(el.dataset.die) }));
  });

  app.querySelectorAll('td.val.pick, td.val.own-edit').forEach((el) => {
    const forPlayer = el.dataset.player != null ? Number(el.dataset.player) : state.you;
    const pick = el.classList.contains('own-edit')
      ? () => openEntryModal(state, el.dataset.cat, Number(el.dataset.current), forPlayer)
      : el.classList.contains('manual')
        ? () => openEntryModal(state, el.dataset.cat, null, forPlayer)
        : () => doAction({ type: 'score', category: el.dataset.cat });
    el.addEventListener('click', pick);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
  });

  app.querySelectorAll('[data-extra-bonus]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const forPlayer = Number(btn.dataset.extraBonus);
      const count = state.players[forPlayer].extraYahtzees;
      if (confirm(`Weiteren Kniffel gewürfelt? +50 Bonuspunkte werden verbucht. Bisher verbucht: ${count} × +50.`)) changeBonus(state, forPlayer);
    });
  });
  app.querySelectorAll('[data-extra-bonus-minus]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const forPlayer = Number(btn.dataset.extraBonusMinus);
      const count = state.players[forPlayer].extraYahtzees;
      if (confirm(`Einen Kniffel-Bonus (+50) zurücknehmen? Bisher verbucht: ${count} × +50.`)) {
        changeBonus(state, forPlayer, { remove: true });
      }
    });
  });

  app.querySelectorAll('.log-revert').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (confirm('Spielstand auf diesen Protokolleintrag zurücksetzen? Spätere Einträge bleiben im Protokoll stehen.')) {
        doAction({ type: 'revertLog', logId: Number(btn.dataset.logId) });
      }
    });
  });

  const finishBtn = document.getElementById('btn-finish');
  if (finishBtn) {
    finishBtn.addEventListener('click', () => {
      const played = MODES[state.mode].lower.slice(0, lastRound(state.players));
      const gaps = state.players.filter((p) => played.some((round) => p.scores[round] === null)).map((p) => p.name);
      const warning = gaps.length ? `\n\nEs fehlen noch Einträge bei: ${gaps.join(', ')}. Leere Felder zählen 0 Punkte.` : '';
      if (confirm(`Spiel jetzt beenden und die Rangliste zeigen?${warning}`)) doAction({ type: 'finish' });
    });
  }

  const resetBtns = app.querySelectorAll('#btn-reset');
  resetBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (confirm('Neues Spiel starten? Alle Punkte werden geleert – die Mitspieler bleiben im Block.')) {
        doAction({ type: 'reset' });
      }
    });
  });

  const addSeatBtn = document.getElementById('btn-add-seat');
  if (addSeatBtn) {
    addSeatBtn.addEventListener('click', () => {
      const seatName = seatInput.value.trim();
      if (seatName.length < 2) { toast('Bitte einen Namen mit mind. 2 Zeichen eingeben.', true); return; }
      seatInput.value = '';
      doAction({ type: 'addSeat', name: seatName }, {
        onError: (err) => {
          const input = document.getElementById('seat-name');
          if (input && !input.value) input.value = seatName;
          toast(err.message, true);
        },
      });
    });
  }

  if (openEntry) openEntry.gameRendered(state);
  reportSavedBonus(game);
}

// ===== Einladung per QR-Code =====

function closeInviteQr() {
  document.getElementById('qr-dialog')?.remove();
}

// Der Dialog liegt außerhalb von #app, damit Updates der Spielansicht ihn nicht schließen.
// Er öffnet sofort; der Generator lädt nach und schreibt nur in diesen einen Dialog.
async function showInviteQr(code, link) {
  closeInviteQr();
  const dialog = document.createElement('dialog');
  dialog.id = 'qr-dialog';
  dialog.className = 'modal qr-dialog';
  dialog.setAttribute('aria-labelledby', 'qr-title');
  dialog.innerHTML = `
    <div class="sheet-head"><h2 id="qr-title">Mitspielen</h2><span class="sub">Mit der Kamera scannen</span></div>
    <div class="qr-image" id="qr-image"><p class="muted">QR-Code wird geladen …</p></div>
    <p class="qr-code">Code <strong class="hand-code">${esc(code)}</strong></p>
    <form method="dialog" class="btn-row center"><button class="btn">Schließen</button></form>`;
  dialog.addEventListener('close', () => {
    dialog.remove();
    // Ein Update kann den Knopf ersetzt haben, zu dem der Browser den Fokus zurückgeben wollte.
    if (document.activeElement === document.body) document.getElementById('btn-qr')?.focus({ preventScroll: true });
  });
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  document.body.appendChild(dialog);
  dialog.showModal();
  const image = dialog.querySelector('#qr-image');
  try {
    const { default: qrcode } = await import('./vendor/qrcode.js');
    const qr = qrcode(0, 'M');
    qr.addData(link);
    qr.make();
    image.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
    image.setAttribute('role', 'img');
    image.setAttribute('aria-label', 'QR-Code mit dem Einladungslink');
  } catch {
    image.innerHTML = '<p class="error-text" role="alert">QR-Code konnte nicht geladen werden. Der Spielcode geht auch.</p>';
  }
}

// ===== Analogmodus: Eingabe-Dialog =====

let openEntry = null;

/** Papierblock: Ziel einer Aktion. Der Name schützt davor, dass die Spalte inzwischen jemand anderem gehört. */
function targetOptions(state, playerIndex) {
  return playerIndex === state.you ? {} : { forPlayer: playerIndex, forName: state.players[playerIndex].name };
}

function changeBonus(state, playerIndex, options = {}) {
  const game = currentGame;
  const { name, extraYahtzees: previous } = state.players[playerIndex];
  const wanted = previous + (options.remove ? -1 : 1);
  game.lostBonus = null;
  doAction({ type: 'extraBonus', previous, ...options, ...targetOptions(state, playerIndex) }, {
    onError: (err) => {
      toast(err.message, true);
      if (err.status !== 0) return;
      game.lostBonus = { name, wanted };
      reportSavedBonus(game);
    },
  });
}

// Ging nur die Antwort verloren, steht der Bonus bald auf dem Block. Dann ersetzt diese Meldung den
// Verbindungsfehler, damit niemand ihn ein zweites Mal verbucht oder zurücknimmt.
function reportSavedBonus(game) {
  const { name, wanted } = game.lostBonus ?? {};
  if (!name || game.state.players.find((p) => p.name === name)?.extraYahtzees !== wanted) return;
  game.lostBonus = null;
  toast('Die Änderung am Kniffel-Bonus ist gespeichert.');
}

function closeEntryModal() {
  openEntry = null;
  const el = document.getElementById('entry-modal');
  if (el) el.remove();
}

function openEntryModal(state, cat, current = null, forPlayer = null) {
  closeEntryModal();
  const [catName, catHint] = LABELS[state.mode][cat];
  const options = manualScoreOptions(state.mode, cat);
  const values = options.choices || options.set;
  const editing = current !== null;
  const { rounds } = MODES[state.mode];
  const targetIndex = forPlayer == null ? state.you : forPlayer;
  const targetName = state.players[targetIndex]?.name || '';
  const forOther = targetIndex !== state.you;

  const body = values
    ? `<div class="chip-grid">
         ${values
           .map((v) => `<button type="button" class="chip${v === 0 ? ' strike-chip' : ''}" data-value="${v}">${v === 0 ? 'Streichen (–)' : v}</button>`)
           .join('')}
       </div>`
    : `<div class="entry-range">
         <input type="number" id="entry-value" min="${options.range[0]}" max="${options.range[1]}" step="1"
           ${rounds
             // Ohne inputmode: Die iPhone-Zifferntastatur hat kein Minus.
             ? `placeholder="Punkte" aria-label="Punkte" value="${current ?? ''}"`
             : `placeholder="${options.range[0]}–${options.range[1]}" inputmode="numeric"`} />
         <button type="button" class="btn small" id="entry-submit">Eintragen</button>
         ${rounds ? '' : '<button type="button" class="chip strike-chip" data-value="0">Streichen (–)</button>'}
       </div>`;

  const overlay = document.createElement('div');
  overlay.id = 'entry-modal';
  overlay.className = 'modal-overlay';
  overlay.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(catName)} ${editing ? 'korrigieren' : 'eintragen'}">
      <div class="sheet-head"><h2>${esc(catName)}</h2><span class="sub">${esc(catHint)}${forOther ? ` · ${esc(targetName)}` : ''}</span></div>
      <div class="sheet-body">
        <p class="muted tight">${
          editing
            ? `Aktuell eingetragen: <strong>${current} Punkte</strong>${forOther ? ` (${esc(targetName)})` : ''}. Neuen Wert wählen:`
            : forOther
              ? `Punkte für <strong>${esc(targetName)}</strong> ${rounds ? 'eintragen' : 'auswählen'}:`
              : rounds
                ? 'Wie viele Punkte hast du in dieser Runde? Minuspunkte gehen auch.'
                : 'Was hast du gewürfelt? Punkte auswählen:'
        }</p>
        ${body}
        <p class="error-text" id="entry-error" role="alert"></p>
        <div class="btn-row">
          ${editing ? '<button type="button" class="btn ghost small" id="entry-clear">↺ Eintrag rückgängig (Feld leeren)</button>' : ''}
          <button type="button" class="btn ghost small" id="entry-cancel">Abbrechen</button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  // Der Dialog schließt, sobald der Server gespeichert hat. Kam nur die Antwort nicht an, zeigt der
  // nächste Abruf den Wert; bis dahin bleibt die Eingabe zum erneuten Senden offen. Hat sich das Feld
  // anders geändert, schließt er ebenfalls: ein erneutes Senden würde den neueren Wert überschreiben.
  let sent = null;
  let latest = state;
  const entry = {
    gameRendered(newState) {
      latest = newState;
      const player = forOther ? newState.players.find((p) => p.name === targetName) : newState.players[newState.you];
      if (!player) {
        closeEntryModal();
        toast(`${targetName} ist nicht mehr im Spiel.`, true);
        return;
      }
      const value = player.scores[cat];
      if (sent && value === sent.value) closeEntryModal();
      else if (value !== current && !sent?.pending) {
        closeEntryModal();
        toast(`${catName} wurde inzwischen geändert: ${value === null ? 'Feld ist leer' : `${value} Punkte`}.`, true);
      }
    },
  };
  openEntry = entry;

  const send = async (type, value) => {
    if (sent?.pending) return;
    const request = { value, pending: true };
    sent = request;
    const errEl = overlay.querySelector('#entry-error');
    const buttons = overlay.querySelectorAll('.chip, #entry-submit, #entry-clear');
    errEl.textContent = '';
    buttons.forEach((button) => { button.disabled = true; });
    // Spalten können sich verschoben haben, seit der Dialog offen ist.
    const index = forOther ? latest.players.findIndex((p) => p.name === targetName) : latest.you;
    const action = { type, category: cat, previous: current, ...targetOptions(latest, index) };
    if (type === 'enter') Object.assign(action, { value, overwrite: editing });
    const saved = await doAction(action, {
      onError: (err) => {
        errEl.textContent = err.status === 0
          ? 'Keine Verbindung zum Server. Noch nicht gespeichert – bitte erneut versuchen.'
          : err.message;
      },
    });
    request.pending = false;
    if (openEntry !== entry) return;
    if (saved) {
      closeEntryModal();
      return;
    }
    buttons.forEach((button) => { button.disabled = false; });
    entry.gameRendered(latest);
  };
  const submit = (value) => send('enter', value);
  const clearBtn = overlay.querySelector('#entry-clear');
  if (clearBtn) clearBtn.addEventListener('click', () => send('clear', null));
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeEntryModal(); });
  overlay.querySelector('#entry-cancel').addEventListener('click', closeEntryModal);
  overlay.querySelectorAll('.chip').forEach((chip) => chip.addEventListener('click', () => submit(Number(chip.dataset.value))));
  const input = overlay.querySelector('#entry-value');
  if (input) {
    const submitRange = () => {
      const value = Number(input.value);
      if (input.value === '' || !Number.isInteger(value) || value < options.range[0] || value > options.range[1]) {
        toast(`Bitte eine ganze Zahl zwischen ${options.range[0]} und ${options.range[1]} eingeben${rounds ? '' : ' (oder streichen)'}.`, true);
        return;
      }
      submit(value);
    };
    overlay.querySelector('#entry-submit').addEventListener('click', submitRange);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitRange(); });
    input.focus();
  }
}

// ===== Auth =====

// Nur die zuletzt abgeschickte Eingabe eines Formulars meldet Erfolg oder Fehler.
function latestSubmission() {
  let latest = 0;
  return () => {
    const submission = ++latest;
    return () => submission === latest;
  };
}

// Anmeldungen/Registrierungen gelten in Absende-Reihenfolge, auch zwischen Tabs: Eine Antwort gilt nur,
// wenn keine später abgeschickte Anmeldung schon übernommen wurde. Ein Abmelden zählt nicht – es darf
// eine Anmeldung nicht verwerfen.
let lastSubmittedAt = 0;
function signInAttempt() {
  lastSubmittedAt = Math.max(Date.now(), lastSubmittedAt + 1);
  return lastSubmittedAt;
}

// Weiterleitung und Hinweis nur, wenn das Formular dem Nutzer noch gehört (owned).
function signedIn(attempt, data, owned) {
  if (attempt < lastSignInAt()) {
    // Diese Sitzung wird nirgends mehr verwendet.
    api.logout(data.token).catch(() => {});
    if (owned) {
      renderNav();
      const user = getStoredUser();
      toast(user ? `Du bist inzwischen als ${user.displayName} angemeldet.` : 'Bitte melde dich noch einmal an.');
      if (user) location.hash = '#/';
    }
    return false;
  }
  setLastSignInAt(attempt);
  setSession(data.token, data.user);
  if (!owned) {
    sessionChanged();
    return false;
  }
  renderNav();
  return true;
}

function viewLogin() {
  const navigation = navigationGeneration;
  document.title = 'Anmelden – Würfelblock';
  app.innerHTML = `
    <section class="sheet auth-wrap">
      <div class="sheet-head"><h2>Anmelden</h2><span class="sub">Willkommen zurück!</span></div>
      <div class="sheet-body">
        <form id="login-form">
          <div class="field"><label for="lg-user">Benutzername</label><input type="text" id="lg-user" autocomplete="username" required /></div>
          <div class="field"><label for="lg-pass">Passwort</label><input type="password" id="lg-pass" autocomplete="current-password" required /></div>
          <div class="btn-row"><button class="btn red big" type="submit">Anmelden</button></div>
          <p class="error-text" id="lg-error"></p>
        </form>
        <p class="auth-alt">Noch kein Konto? <a href="#/register">Jetzt registrieren</a> – dann werden deine Spiele protokolliert.</p>
      </div>
    </section>`;
  const submit = latestSubmission();
  document.getElementById('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('lg-error');
    errEl.textContent = '';
    const isLatest = submit();
    const attempt = signInAttempt();
    try {
      const data = await api.login(document.getElementById('lg-user').value.trim(), document.getElementById('lg-pass').value);
      if (!signedIn(attempt, data, isCurrentView(navigation) && isLatest())) return;
      toast(`Hallo, ${data.user.displayName}!`);
      location.hash = '#/';
    } catch (err) {
      if (!isCurrentView(navigation) || !isLatest()) return;
      errEl.textContent = err.message || 'Anmeldung fehlgeschlagen.';
    }
  });
}

// Pro Tab läuft höchstens eine Registrierung; ihr Knopf bleibt so lange gesperrt.
let registrationPending = false;

function viewRegister() {
  const navigation = navigationGeneration;
  document.title = 'Registrieren – Würfelblock';
  app.innerHTML = `
    <section class="sheet auth-wrap">
      <div class="sheet-head"><h2>Konto erstellen</h2><span class="sub">Kostenlos · Spiele werden protokolliert</span></div>
      <div class="sheet-body">
        <form id="reg-form">
          <div class="field"><label for="rg-user">Benutzername</label><input type="text" id="rg-user" autocomplete="username" required minlength="3" maxlength="20" /></div>
          <div class="field"><label for="rg-display">Anzeigename (steht auf dem Spielbogen)</label><input type="text" id="rg-display" maxlength="20" value="${esc(defaultName())}" /></div>
          <div class="field"><label for="rg-pass">Passwort (mind. 8 Zeichen)</label><input type="password" id="rg-pass" autocomplete="new-password" required minlength="8" /></div>
          <div class="btn-row"><button class="btn red big" type="submit" id="rg-submit"${registrationPending ? ' disabled' : ''}>Registrieren</button></div>
          <p class="error-text" id="rg-error"></p>
        </form>
        <p class="auth-alt">Schon ein Konto? <a href="#/login">Anmelden</a></p>
      </div>
    </section>`;
  const submit = latestSubmission();
  document.getElementById('reg-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    // Ein erneutes Absenden würde denselben Namen ein zweites Mal anlegen wollen (409) und den Erfolg verdecken.
    if (registrationPending) return;
    registrationPending = true;
    document.getElementById('rg-submit').disabled = true;
    const errEl = document.getElementById('rg-error');
    errEl.textContent = '';
    const username = document.getElementById('rg-user').value.trim();
    const display = document.getElementById('rg-display').value.trim() || username;
    const isLatest = submit();
    const attempt = signInAttempt();
    try {
      const data = await api.register(username, display, document.getElementById('rg-pass').value);
      if (!signedIn(attempt, data, isCurrentView(navigation) && isLatest())) return;
      toast(`Willkommen, ${data.user.displayName}! Dein Konto ist bereit.`);
      location.hash = '#/';
    } catch (err) {
      if (!isCurrentView(navigation) || !isLatest()) return;
      errEl.textContent = err.message || 'Registrierung fehlgeschlagen.';
    } finally {
      registrationPending = false;
      finishPending('rg-submit');
    }
  });
}

// ===== Einstellungen =====

// Pro Tab läuft höchstens eine Namens- und eine Passwortänderung; ihr Knopf bleibt so lange gesperrt,
// auch wenn Einstellungen zwischendurch neu geöffnet werden.
let profileSavePending = false;
let passwordChangePending = false;

// Ein 401 kann auch „falsches Passwort“ heißen: Erst /auth/me zeigt, ob die Sitzung abgelaufen ist.
async function endExpiredSession(err, session) {
  if (err.status !== 401 || session !== getSession()) return false;
  const stillValid = await api.me().then(() => true, (check) => check.status !== 401);
  if (stillValid || session !== getSession()) return false;
  endSession();
  toast('Deine Sitzung ist abgelaufen. Bitte melde dich neu an.', true);
  return true;
}

function finishPending(buttonId) {
  const button = document.getElementById(buttonId);
  if (button) button.disabled = false;
}

async function viewSettings() {
  const navigation = navigationGeneration;
  const session = getSession();
  document.title = 'Einstellungen – Würfelblock';
  const user = getStoredUser();
  const inkKey = localStorage.getItem('wb_ink') || 'blau';

  const accountHTML = user
    ? `
      <section class="sheet">
        <div class="sheet-head"><h2>Konto</h2><span class="sub">@${esc(user.username)}</span></div>
        <div class="sheet-body">
          <form id="profile-form">
            <div class="field"><label for="st-display">Anzeigename</label><input type="text" id="st-display" maxlength="20" value="${esc(user.displayName)}" /></div>
            <div class="btn-row"><button class="btn small" type="submit" id="st-save"${profileSavePending ? ' disabled' : ''}>Speichern</button></div>
          </form>
          <hr class="divider" />
          <form id="pass-form">
            <div class="field"><label for="st-oldpass">Aktuelles Passwort</label><input type="password" id="st-oldpass" autocomplete="current-password" required /></div>
            <div class="field"><label for="st-newpass">Neues Passwort (mind. 8 Zeichen)</label><input type="password" id="st-newpass" autocomplete="new-password" required minlength="8" /></div>
            <div class="btn-row"><button class="btn small" type="submit" id="st-pass-save"${passwordChangePending ? ' disabled' : ''}>Passwort ändern</button></div>
          </form>
          <p class="error-text" id="st-error"></p>
        </div>
      </section>`
    : `
      <section class="sheet">
        <div class="sheet-head"><h2>Konto</h2></div>
        <div class="sheet-body">
          <p>Du bist nicht angemeldet. Mit einem kostenlosen Konto werden deine Spielergebnisse gespeichert und du siehst deine Statistiken.</p>
          <div class="btn-row"><a class="btn red" href="#/login">Anmelden</a><a class="btn ghost" href="#/register">Registrieren</a></div>
        </div>
      </section>`;

  app.innerHTML = `
    <h1 class="section-title settings">Einstellungen</h1>
    <div class="settings-grid">
      <div>
        ${accountHTML}
      </div>
      <div>
        <section class="sheet">
          <div class="sheet-head"><h2>Darstellung</h2><span class="sub">Dein Stift</span></div>
          <div class="sheet-body">
            <p class="muted tight">Tintenfarbe für Einträge auf dem Spielbogen:</p>
            <div class="ink-swatches">
              ${Object.entries(INK_COLORS)
                .map(([key, color]) => `<button type="button" class="ink-swatch${key === inkKey ? ' selected' : ''}" data-ink="${key}" style="background:${color}" aria-label="Tinte ${key}"></button>`)
                .join('')}
            </div>
            <p class="scribble">So sieht deine Handschrift aus ✎</p>
          </div>
        </section>
        <section class="sheet install-help">
          <div class="sheet-head"><h2>Als App</h2><span class="sub">Ohne App-Store</span></div>
          <div class="sheet-body">
            <p class="tight"><strong>Android (Chrome):</strong> Menü ⋮ → „Installieren und Verknüpfung erstellen“ → „Installieren“.</p>
            <p class="tight"><strong>iPhone (Safari):</strong> Teilen → „Zu Home-Bildschirm hinzufügen“, dabei „Als Web-App öffnen“ aktivieren. Die App teilt ihren Speicher nicht mit Safari: Spiele eine laufende Runde in Safari zu Ende und tritt der nächsten in der App per Code bei. Auch anmelden musst du dich dort neu.</p>
          </div>
        </section>
      </div>
    </div>
    <div id="history-area"></div>
  `;

  app.querySelectorAll('.ink-swatch').forEach((el) => {
    el.addEventListener('click', () => {
      localStorage.setItem('wb_ink', el.dataset.ink);
      applyInk();
      app.querySelectorAll('.ink-swatch').forEach((s) => s.classList.toggle('selected', s === el));
      toast('Tintenfarbe gespeichert!');
    });
  });

  if (user) {
    document.getElementById('profile-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      // Das Formular gehört zum angezeigten Konto – nie mit einer anderen Sitzung absenden.
      if (session !== getSession()) { route(); return; }
      if (profileSavePending) return;
      profileSavePending = true;
      document.getElementById('st-save').disabled = true;
      const errEl = document.getElementById('st-error');
      errEl.textContent = '';
      try {
        const stored = storedUserRecord();
        const data = await api.updateProfile(document.getElementById('st-display').value.trim());
        // Gespeichert ist gespeichert – auch wenn die Ansicht inzwischen gewechselt hat.
        if (session !== getSession()) return;
        // Hat inzwischen auch ein anderer Tab gespeichert, weiß nur der Server, welcher Name gilt.
        if (stored === storedUserRecord()) setSession(session, data.user);
        renderNav();
        validateSession();
        if (!isCurrentView(navigation)) return;
        toast('Anzeigename gespeichert!');
      } catch (err) {
        if (await endExpiredSession(err, session)) return;
        if (!isCurrentView(navigation)) return;
        errEl.textContent = err.message;
      } finally {
        profileSavePending = false;
        finishPending('st-save');
      }
    });

    document.getElementById('pass-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (session !== getSession()) { route(); return; }
      if (passwordChangePending) return;
      passwordChangePending = true;
      document.getElementById('st-pass-save').disabled = true;
      const errEl = document.getElementById('st-error');
      errEl.textContent = '';
      try {
        await api.changePassword(document.getElementById('st-oldpass').value, document.getElementById('st-newpass').value);
        if (!isCurrentView(navigation)) return;
        document.getElementById('pass-form').reset();
        toast('Passwort geändert!');
      } catch (err) {
        if (await endExpiredSession(err, session)) return;
        if (!isCurrentView(navigation)) return;
        errEl.textContent = err.message;
      } finally {
        passwordChangePending = false;
        finishPending('st-pass-save');
      }
    });

    // Historie & Statistik laden
    try {
      const { games, stats } = await api.history();
      // Gehört zur noch offenen Seite und ihrem Formular, auch wenn ein anderer Tab das Token erneuert hat.
      if (!isCurrentView(navigation)) return;
      const statHTML = stats.length
        ? `<div class="stats-row">${stats
            .map(
              (s) => `
              <div class="stat"><div class="num">${s.games}</div><div class="lbl">${esc(MODES[s.mode].name)}-Spiele</div></div>
              <div class="stat"><div class="num">${s.wins}</div><div class="lbl">${esc(MODES[s.mode].name)}-Siege</div></div>
              ${
                // Punkte verschiedener Spiele lassen sich nicht vergleichen.
                MODES[s.mode].rounds ? '' : `
              <div class="stat"><div class="num">${s.best}</div><div class="lbl">${esc(MODES[s.mode].name)}-Bestwert</div></div>
              <div class="stat"><div class="num">${s.avg}</div><div class="lbl">${esc(MODES[s.mode].name)}-Schnitt</div></div>`}`
            )
            .join('')}</div>`
        : '';
      const rowsHTML = games.length
        ? games
            .map((g) => {
              const date = new Date(g.finished_at).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
              return `<tr>
                <td>${date}</td>
                <td>${esc(MODES[g.mode].name)}</td>
                <td class="score">${g.score}</td>
                <td>${g.placement}. von ${g.player_count}</td>
                <td>${g.placement === 1 ? '🏆' : ''}</td>
              </tr>`;
            })
            .join('')
        : '<tr><td colspan="5" class="muted">Noch keine protokollierten Spiele – spiel eine Runde!</td></tr>';
      document.getElementById('history-area').innerHTML = `
        <h2 class="section-title history">Deine Spiele</h2>
        ${statHTML}
        <section class="sheet"><div class="sheet-body">
          <table class="history">
            <thead><tr><th>Datum</th><th>Spiel</th><th>Punkte</th><th>Platz</th><th></th></tr></thead>
            <tbody>${rowsHTML}</tbody>
          </table>
        </div></section>`;
    } catch (err) {
      // Eine abgelaufene Sitzung endet auch, wenn der Nutzer Einstellungen schon verlassen hat.
      if (err.status === 401 && session === getSession()) endSession();
    }
  }
}

// ===== Router =====

function route() {
  stopPolling();
  closeEntryModal();
  closeInviteQr();
  const hash = currentHash();
  routedHash = hash;
  const gameMatch = hash.match(/^#\/(game|watch)\/(.*)$/);

  if (gameMatch) {
    const spectator = gameMatch[1] === 'watch';
    const code = gameMatch[2].toUpperCase();
    // Ohne Platz auf diesem Gerät ist der Spiellink eine Einladung: erst beitreten.
    if (GAME_CODE.test(code) && (spectator || playerTokenFor(code))) viewGame(code, spectator);
    else viewLanding(code);
  } else if (hash.startsWith('#/login')) {
    viewLogin();
  } else if (hash.startsWith('#/register')) {
    viewRegister();
  } else if (hash.startsWith('#/settings')) {
    viewSettings();
  } else {
    viewLanding();
  }
  window.scrollTo({ top: 0 });
}

// Session beim Start validieren (Token könnte abgelaufen sein).
async function validateSession() {
  const session = getSession();
  if (!session) return;
  const stored = storedUserRecord();
  try {
    const data = await api.me();
    if (session !== getSession()) return;
    // Ein inzwischen gespeicherter Anzeigename ist neuer als diese Antwort, auch aus einem anderen Tab.
    if (stored === storedUserRecord()) setSession(session, data.user);
  } catch (err) {
    if (session !== getSession()) return;
    if (err.status === 401) endSession();
  }
  renderNav();
}

applyInk();
renderNav();
route();
validateSession();
window.addEventListener('hashchange', route);
// An- oder Abmeldung in einem anderen Tab: nur die Navigation nachziehen. Offene Seiten werden nicht neu
// aufgebaut, damit Eingaben und laufende Rückmeldungen erhalten bleiben (wie bisher). Ein offenes
// Einstellungsformular einer anderen Sitzung speichert nichts, sondern zeigt beim Absenden das aktuelle Konto.
window.addEventListener('storage', (e) => {
  if (e.key === null || e.key === 'wb_session' || e.key === 'wb_user') renderNav();
  if (e.key === null || e.key === LAST_GAME_KEY || e.key.startsWith('wb_player_')) renderResume();
});
