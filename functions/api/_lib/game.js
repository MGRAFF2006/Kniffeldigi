// Spiel-Engine: Zustandsverwaltung, Zugvalidierung und Persistenz in D1.

import {
  CAT_NAMES,
  MODES,
  allCategories,
  emptyScores,
  jokerApplies,
  lastRound,
  missingEntries,
  scoreCategory,
  sheetComplete,
  totals,
  validManualScore,
} from './rules.js';
import { RequestError, normalizeCode, randomDie, randomGameCode, randomToken } from './util.js';

export const MAX_PLAYERS = 8;
export const MAX_ROLLS = 3;
// Jeder Snapshot enthält alle Bögen, und D1 speichert höchstens 2 MB pro Zeile. Ein volles
// Yatzy-Spiel zu acht braucht 121 Einträge; der Rest ist Reserve für Korrekturen.
const MAX_SNAPSHOTS = 200;

export function newGameState(mode, entry = 'manual', options = {}) {
  const manual = entry === 'manual';
  return {
    mode,
    // 'manual' = analog spielen, Punkte digital eintragen; 'digital' = komplett digital würfeln
    entry: manual ? 'manual' : 'digital',
    // Optional: Host führt den Block wie Papier (für alle eintragen + Plätze hinzufügen).
    hostPaper: manual && options.hostPaper === true,
    // Punkteblock: Name des gespielten Spiels und ob die niedrigste Summe gewinnt.
    ...(MODES[mode].rounds && { title: options.title || '', lowWins: options.lowWins === true }),
    // Analogspiele laufen sofort – Mitspieler können jederzeit dazukommen.
    status: manual ? 'playing' : 'lobby', // lobby | playing | finished
    players: [], // { token, name, userId, scores, extraYahtzees }
    turn: null, // nur digital: { player, rolls, dice[5], held[5] }
    round: 0,
    results: null,
    log: [],
    logSeq: 0,
    createdAt: Date.now(),
    startedAt: manual ? Date.now() : null,
    finishedAt: null,
  };
}

export function addPlayer(state, name, userId, joinId = null) {
  const joinable = state.status === 'lobby' || (state.entry === 'manual' && state.status === 'playing');
  if (!joinable) throw new GameError(state.status === 'finished' ? 'Das Spiel ist schon beendet.' : 'Das Spiel läuft bereits.');
  if (state.players.length >= MAX_PLAYERS) throw new GameError('Das Spiel ist voll (max. 8 Spieler).');
  if (state.players.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
    throw new GameError('Dieser Name ist in diesem Spiel schon vergeben.');
  }
  const player = {
    token: randomToken(),
    name,
    userId: userId || null,
    scores: emptyScores(state.mode),
    extraYahtzees: 0,
    joinId, // geheim wie der Token: damit holt sich ein wiederholter Beitritt denselben Platz
  };
  state.players.push(player);
  pushLog(state, `${name} ist dem Spiel beigetreten.`);
  return player;
}

export class GameError extends RequestError {}

function cloneJson(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

/** Punktestand + Spielstatus für späteren Revert im Protokoll. */
function captureSnapshot(state) {
  return {
    version: 1,
    players: state.players.map((p) => ({
      token: p.token,
      scores: { ...p.scores },
      extraYahtzees: p.extraYahtzees,
    })),
    status: state.status,
    results: cloneJson(state.results),
    finishedAt: state.finishedAt,
    startedAt: state.startedAt,
    turn: cloneJson(state.turn),
    round: state.round,
  };
}

/**
 * Digitale Snapshots enthalten Zugindex und Rangliste der damaligen Spielerliste.
 * Nur Snapshots aus dem aktuellen Format und – außerhalb der Lobby – mit derselben
 * Spielerreihenfolge lassen sich konsistent wiederherstellen.
 */
function snapshotRestorable(state, snap) {
  if (!snap) return false;
  if (state.entry !== 'digital') return true;
  if (snap.version !== 1) return false;
  if (snap.status === 'lobby') return true;
  return snap.players.length === state.players.length
    && snap.players.every((p, i) => p.token === state.players[i].token);
}

function applySnapshot(state, snap) {
  const byToken = new Map(snap.players.map((p) => [p.token, p]));
  for (const player of state.players) {
    const saved = byToken.get(player.token);
    if (saved) {
      player.scores = { ...emptyScores(state.mode), ...saved.scores };
      // Ältere Snapshots können Boni zu einem später korrigierten Kniffel enthalten.
      player.extraYahtzees = player.scores.kniffel === 50 ? saved.extraYahtzees || 0 : 0;
    } else {
      // Spieler kam erst nach diesem Stand dazu – leerer Bogen.
      player.scores = emptyScores(state.mode);
      player.extraYahtzees = 0;
    }
  }
  state.status = snap.status;
  state.results = cloneJson(snap.results);
  state.finishedAt = snap.finishedAt;
  state.startedAt = snap.startedAt;
  state.turn = cloneJson(snap.turn);
  state.round = snap.round ?? 0;

  // Zug-Index absichern, falls Spieler zwischenzeitlich die Liste verlassen haben.
  if (state.entry === 'digital' && state.status === 'playing') {
    if (!state.turn || state.turn.player < 0 || state.turn.player >= state.players.length) {
      state.turn = freshTurn(0);
    }
  } else if (state.entry === 'manual') {
    // Nur mit denselben Spielern und vollen Bögen bleibt ein beendetes Spiel beendet. Sonst entscheiden
    // danach die Bögen (maybeFinishManual). Die Rangliste wird immer neu berechnet.
    const finished = snap.status === 'finished' && snap.players.length === state.players.length
      && state.players.every((p) => byToken.has(p.token))
      && (MODES[state.mode].rounds || state.players.every((p) => sheetComplete(state.mode, p.scores)));
    state.status = finished ? 'finished' : 'playing';
    state.results = finished ? ranking(state) : null;
    state.finishedAt = finished ? snap.finishedAt : null;
    state.turn = null;
  }
}

function pushLog(state, text) {
  state.logSeq = (state.logSeq || 0) + 1;
  state.log.push({
    id: state.logSeq,
    t: Date.now(),
    text,
    snap: captureSnapshot(state),
  });
  // Ältere Einträge bleiben lesbar, lassen sich aber nicht mehr wiederherstellen.
  for (const entry of state.log.slice(0, -MAX_SNAPSHOTS)) delete entry.snap;
}

function requirePlayer(state, token) {
  const index = state.players.findIndex((p) => p.token === token);
  if (index < 0) throw new GameError('Du bist kein Spieler in diesem Spiel.');
  return index;
}

function requireHost(state, token) {
  const index = requirePlayer(state, token);
  if (index !== 0) throw new GameError('Nur der Host darf das.');
  return index;
}

function requireCurrentPlayer(state, token) {
  const index = requirePlayer(state, token);
  if (state.entry !== 'digital') throw new GameError('In diesem Spiel wird analog gewürfelt – trage deine Punkte direkt ein.');
  if (state.status !== 'playing') throw new GameError('Das Spiel läuft gerade nicht.');
  if (state.turn.player !== index) throw new GameError('Du bist nicht an der Reihe.');
  return index;
}

/** Analogspiel beenden, sobald alle Bögen voll sind. */
function maybeFinishManual(state) {
  if (MODES[state.mode].rounds || state.status !== 'playing' || state.players.length === 0) return;
  if (state.players.every((p) => sheetComplete(state.mode, p.scores))) finishGame(state);
}

/** Beendetes Analogspiel für eine Korrektur wieder öffnen. */
function reopenManual(state) {
  if (state.entry !== 'manual' || state.status !== 'finished') return;
  state.status = 'playing';
  state.results = null;
  state.finishedAt = null;
}

function freshTurn(playerIndex) {
  return { player: playerIndex, rolls: 0, dice: [0, 0, 0, 0, 0], held: [false, false, false, false, false] };
}

function resolveManualTarget(state, actorIndex, action) {
  if (action.forPlayer == null || action.forPlayer === '') return actorIndex;
  if (!state.hostPaper || actorIndex !== 0) {
    throw new GameError('Für andere eintragen geht nur im Papierblock-Modus (Host).');
  }
  const target = Number(action.forPlayer);
  if (!Number.isInteger(target) || target < 0 || target >= state.players.length) {
    throw new GameError('Unbekannter Spieler.');
  }
  // Tritt jemand aus, rücken die Spalten auf. Der Name stellt sicher, dass die gemeinte noch dort steht.
  if (action.forName != null && state.players[target].name !== action.forName) {
    throw new GameError('Die Spielerliste hat sich geändert. Bitte das Feld neu auswählen.');
  }
  return target;
}

/** Eine Änderung gilt nur für den Wert, den man dabei vor sich hatte (`previous`). */
function requireUnchanged(score, action) {
  if (action.previous !== undefined && action.previous !== score) {
    throw new GameError('Der Wert wurde inzwischen geändert.');
  }
}

function resetScores(state) {
  for (const player of state.players) {
    player.scores = emptyScores(state.mode);
    player.extraYahtzees = 0;
  }
  state.results = null;
  state.finishedAt = null;
  state.round = 0;
  if (state.entry === 'digital') {
    state.status = 'lobby';
    state.turn = null;
    state.startedAt = null;
  } else {
    state.status = 'playing';
    state.turn = null;
    state.startedAt = Date.now();
  }
}

export function applyAction(state, token, action) {
  const logStart = state.log.length;
  applyGameAction(state, token, action);
  if (state.entry === 'digital') {
    // Alle Meldungen einer Aktion gehören zum fertigen Stand, inklusive neuem Zug/Spielende.
    for (let i = logStart; i < state.log.length; i++) {
      state.log[i].snap = captureSnapshot(state);
    }
  }
}

function applyGameAction(state, token, action) {
  switch (action.type) {
    case 'start': {
      const index = requirePlayer(state, token);
      if (state.entry !== 'digital') throw new GameError('Analogspiele laufen sofort – kein Start nötig.');
      if (index !== 0) throw new GameError('Nur wer das Spiel erstellt hat, kann es starten.');
      if (state.status !== 'lobby') throw new GameError('Das Spiel läuft bereits.');
      if (state.players.length < 1) throw new GameError('Es ist noch niemand beigetreten.');
      state.status = 'playing';
      state.startedAt = Date.now();
      state.round = 1;
      state.turn = freshTurn(0);
      pushLog(state, `Runde 1 beginnt – ${state.players[0].name} ist am Zug.`);
      return;
    }

    case 'leave': {
      const index = requirePlayer(state, token);
      const canLeave = state.status === 'lobby' || (state.entry === 'manual' && state.status === 'playing');
      if (!canLeave) throw new GameError('Während des Spiels kann man nicht austreten.');
      const [player] = state.players.splice(index, 1);
      pushLog(state, `${player.name} hat das Spiel verlassen.`);
      if (state.entry === 'manual') maybeFinishManual(state);
      return;
    }

    case 'reset': {
      requireHost(state, token);
      if (state.players.length === 0) throw new GameError('Keine Spieler vorhanden.');
      resetScores(state);
      pushLog(state, 'Neues Spiel – der Block wurde zurückgesetzt (Mitspieler bleiben).');
      return;
    }

    // --- Punkteblock: Die Zahl der Runden steht nicht fest, deshalb beendet der Host das Spiel ---
    case 'finish': {
      requireHost(state, token);
      if (!MODES[state.mode].rounds) throw new GameError('Dieses Spiel endet, sobald alle Bögen voll sind.');
      if (state.status !== 'playing') throw new GameError('Das Spiel läuft gerade nicht.');
      if (!lastRound(state.players)) throw new GameError('Es ist noch keine Runde eingetragen.');
      // `missing` sind die leeren Felder, die der Host bestätigt hat. Inzwischen können andere leer sein.
      const confirmed = Array.isArray(action.missing) ? action.missing : [];
      const missing = missingEntries(state.players)
        .filter(({ name, round }) => !confirmed.some((entry) => entry?.name === name && entry.round === round));
      if (missing.length) {
        throw new GameError(`Es fehlen noch Einträge bei: ${[...new Set(missing.map(({ name }) => name))].join(', ')}.`);
      }
      finishGame(state);
      return;
    }

    case 'addSeat': {
      requireHost(state, token);
      if (!state.hostPaper) throw new GameError('Mitspieler hinzufügen geht nur im Papierblock-Modus.');
      const name = String(action.name || '').trim();
      if (name.length < 2 || name.length > 20) throw new GameError('Spielername: 2–20 Zeichen.');
      addPlayer(state, name, null);
      return;
    }

    case 'revertLog': {
      const actor = requirePlayer(state, token);
      const logId = Number(action.logId);
      const entry = state.log.find((e) => e.id === logId);
      if (!entry || !entry.snap) throw new GameError('Dieser Protokolleintrag kann nicht wiederhergestellt werden.');
      if (state.entry === 'digital' && entry.snap.version !== 1) {
        throw new GameError('Dieser Eintrag stammt aus einem älteren Digitalspiel und kann nicht sicher wiederhergestellt werden.');
      }
      if (!snapshotRestorable(state, entry.snap)) {
        throw new GameError('Seit diesem Eintrag hat sich die Spielerliste geändert – er kann nicht wiederhergestellt werden.');
      }
      applySnapshot(state, entry.snap);
      // Gekürzt: Sonst zitiert jede Wiederherstellung die vorige, und das Protokoll wächst quadratisch.
      const label = entry.text.length > 100 ? `${entry.text.slice(0, 100)}…` : entry.text;
      pushLog(state, `${state.players[actor].name} stellt den Spielstand von „${label}“ wieder her.`);
      if (state.entry === 'manual') maybeFinishManual(state);
      return;
    }

    // --- Analogmodus: Ergebnis eines echten Wurfs eintragen (oder korrigieren) ---
    case 'enter': {
      const actor = requirePlayer(state, token);
      if (state.entry !== 'manual') throw new GameError('In diesem Spiel wird digital gewürfelt.');
      const index = resolveManualTarget(state, actor, action);
      const overwrite = action.overwrite === true;
      const cat = String(action.category);
      if (!allCategories(state.mode).includes(cat)) throw new GameError('Unbekanntes Feld.');
      const player = state.players[index];
      const previous = player.scores[cat];
      // Ein beendeter Punkteblock bleibt beendet: Vorhandene Einträge lassen sich korrigieren, neue nicht ergänzen.
      const { rounds } = MODES[state.mode];
      const rankingOnly = !!rounds && overwrite && state.status === 'finished' && previous !== null;
      if (overwrite && !rounds) reopenManual(state);
      if (state.status !== 'playing' && !rankingOnly) throw new GameError('Das Spiel läuft gerade nicht.');
      if (previous !== null && !overwrite) throw new GameError('Dieses Feld ist schon ausgefüllt.');
      requireUnchanged(previous, action);
      const { value } = action;
      if (!validManualScore(state.mode, cat, value)) {
        throw new GameError(`${value} ist bei „${CAT_NAMES[state.mode][cat]}“ nicht möglich.`);
      }
      player.scores[cat] = value;
      // Bonus-Kniffel zählen nur zu einem eingetragenen Kniffel (50).
      if (cat === 'kniffel' && value !== 50) player.extraYahtzees = 0;
      if (rankingOnly) state.results = ranking(state);
      const byHost = index !== actor;
      pushLog(
        state,
        previous !== null
          ? byHost
            ? `${state.players[actor].name} korrigiert für ${player.name} „${CAT_NAMES[state.mode][cat]}“ von ${previous} auf ${value} Punkte.`
            : `${player.name} korrigiert „${CAT_NAMES[state.mode][cat]}“ von ${previous} auf ${value} Punkte.`
          : value === 0 && !rounds
            ? byHost
              ? `${state.players[actor].name} streicht für ${player.name} „${CAT_NAMES[state.mode][cat]}“.`
              : `${player.name} streicht „${CAT_NAMES[state.mode][cat]}“.`
            : byHost
              ? `${state.players[actor].name} trägt für ${player.name} ${value} Punkte bei „${CAT_NAMES[state.mode][cat]}“ ein.`
              : `${player.name} trägt ${value} Punkte bei „${CAT_NAMES[state.mode][cat]}“ ein.`
      );
      maybeFinishManual(state);
      return;
    }

    // --- Analogmodus: Eintrag rückgängig machen (Feld wieder leeren) ---
    case 'clear': {
      const actor = requirePlayer(state, token);
      if (state.entry !== 'manual') throw new GameError('In diesem Spiel wird digital gewürfelt.');
      const index = resolveManualTarget(state, actor, action);
      reopenManual(state);
      if (state.status !== 'playing') throw new GameError('Das Spiel läuft gerade nicht.');
      const cat = String(action.category);
      if (!allCategories(state.mode).includes(cat)) throw new GameError('Unbekanntes Feld.');
      const player = state.players[index];
      if (player.scores[cat] === null) throw new GameError('Dieses Feld ist noch leer.');
      requireUnchanged(player.scores[cat], action);
      player.scores[cat] = null;
      if (cat === 'kniffel') player.extraYahtzees = 0;
      const byHost = index !== actor;
      pushLog(
        state,
        byHost
          ? `${state.players[actor].name} macht für ${player.name} den Eintrag bei „${CAT_NAMES[state.mode][cat]}“ rückgängig.`
          : `${player.name} macht den Eintrag bei „${CAT_NAMES[state.mode][cat]}“ rückgängig.`
      );
      return;
    }

    // --- Analogmodus (nur Kniffel): weiteren Kniffel als +50-Bonus verbuchen / zurücknehmen ---
    case 'extraBonus': {
      const actor = requirePlayer(state, token);
      if (state.entry !== 'manual' || state.mode !== 'kniffel') throw new GameError('Der Kniffel-Bonus ist hier nicht verfügbar.');
      const index = resolveManualTarget(state, actor, action);
      reopenManual(state);
      if (state.status !== 'playing') throw new GameError('Das Spiel läuft gerade nicht.');
      const player = state.players[index];
      const byHost = index !== actor;
      // Sonst zählt ein nach verlorener Antwort wiederholter Bonus doppelt.
      requireUnchanged(player.extraYahtzees, action);
      if (action.remove === true) {
        if (player.extraYahtzees < 1) throw new GameError('Es ist kein Kniffel-Bonus verbucht.');
        player.extraYahtzees--;
        pushLog(
          state,
          byHost
            ? `${state.players[actor].name} nimmt für ${player.name} einen Kniffel-Bonus (+50) zurück.`
            : `${player.name} nimmt einen Kniffel-Bonus (+50) zurück.`
        );
      } else {
        if (player.scores.kniffel !== 50) throw new GameError('Erst mit einem eingetragenen Kniffel (50) gibt es Bonuspunkte.');
        player.extraYahtzees++;
        pushLog(
          state,
          byHost
            ? `${state.players[actor].name} verbucht für ${player.name} einen weiteren Kniffel! +50 Bonuspunkte.`
            : `${player.name} würfelt einen weiteren Kniffel! +50 Bonuspunkte.`
        );
      }
      maybeFinishManual(state);
      return;
    }

    case 'roll': {
      const index = requireCurrentPlayer(state, token);
      const turn = state.turn;
      if (turn.rolls >= MAX_ROLLS) throw new GameError('Du hast schon dreimal gewürfelt.');
      for (let i = 0; i < 5; i++) {
        if (turn.rolls === 0 || !turn.held[i]) turn.dice[i] = randomDie();
      }
      turn.rolls++;
      if (turn.rolls === 1) turn.held = [false, false, false, false, false];
      return;
    }

    case 'hold': {
      requireCurrentPlayer(state, token);
      const turn = state.turn;
      const i = Number(action.die);
      if (!Number.isInteger(i) || i < 0 || i > 4) throw new GameError('Ungültiger Würfel.');
      if (turn.rolls === 0) throw new GameError('Erst würfeln, dann Würfel festhalten.');
      if (turn.rolls >= MAX_ROLLS) throw new GameError('Keine Würfe mehr übrig.');
      turn.held[i] = !turn.held[i];
      return;
    }

    case 'score': {
      const index = requireCurrentPlayer(state, token);
      const turn = state.turn;
      if (turn.rolls === 0) throw new GameError('Erst würfeln, dann eintragen.');
      const cat = String(action.category);
      if (!allCategories(state.mode).includes(cat)) throw new GameError('Unbekanntes Feld.');
      const player = state.players[index];
      if (player.scores[cat] !== null) throw new GameError('Dieses Feld ist schon ausgefüllt.');

      const joker = jokerApplies(state.mode, turn.dice, player.scores);
      if (joker) {
        player.extraYahtzees++;
        pushLog(state, `${player.name} würfelt einen weiteren Kniffel! +50 Bonuspunkte.`);
      }
      const points = scoreCategory(state.mode, cat, turn.dice, joker);
      player.scores[cat] = points;
      pushLog(state, `${player.name} trägt ${points} Punkte bei „${CAT_NAMES[state.mode][cat]}“ ein.`);

      advanceTurn(state, index);
      return;
    }

    default:
      throw new GameError('Unbekannte Aktion.');
  }
}

function advanceTurn(state, lastIndex) {
  if (state.players.every((p) => sheetComplete(state.mode, p.scores))) {
    finishGame(state);
    return;
  }
  let next = lastIndex;
  for (let i = 0; i < state.players.length; i++) {
    next = (next + 1) % state.players.length;
    if (!sheetComplete(state.mode, state.players[next].scores)) break;
  }
  if (next <= lastIndex) {
    state.round++;
    pushLog(state, `Runde ${state.round} beginnt.`);
  }
  state.turn = freshTurn(next);
}

function ranking(state) {
  const scored = state.players
    .map((p, i) => ({ index: i, name: p.name, userId: p.userId, total: totals(state.mode, p.scores, p.extraYahtzees).grandTotal }))
    .sort((a, b) => (state.lowWins ? a.total - b.total : b.total - a.total));
  let place = 0;
  let lastTotal = null;
  return scored.map((entry, i) => {
    if (entry.total !== lastTotal) {
      place = i + 1;
      lastTotal = entry.total;
    }
    return { ...entry, place };
  });
}

function finishGame(state) {
  state.status = 'finished';
  state.finishedAt = Date.now();
  state.turn = null;
  state.results = ranking(state);
  const winners = state.results.filter((r) => r.place === 1).map((r) => r.name);
  pushLog(state, `Spiel beendet! ${winners.join(' & ')} gewinnt mit ${state.results[0].total} Punkten.`);
}

/** Öffentliche Sicht auf den Zustand: keine Spieler-Tokens, aber "you"-Index für den Anfragenden. */
export function publicState(state, requesterToken) {
  const you = requesterToken ? state.players.findIndex((p) => p.token === requesterToken) : -1;
  return {
    mode: state.mode,
    modeName: state.title || MODES[state.mode].name,
    lowWins: !!state.lowWins,
    entry: state.entry || 'digital',
    hostPaper: !!state.hostPaper,
    status: state.status,
    round: state.round,
    turn: state.turn,
    results: state.results,
    // Vollständiges Protokoll (ohne Snapshots) – Revert läuft serverseitig über die Log-ID.
    log: (state.log || []).map(({ id, t, text, snap }) => ({
      id: id ?? null,
      t,
      text,
      canRevert: id != null && snapshotRestorable(state, snap),
    })),
    createdAt: state.createdAt,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    you: you >= 0 ? you : null,
    isHost: you === 0,
    players: state.players.map((p) => ({
      name: p.name,
      hasAccount: !!p.userId,
      scores: p.scores,
      extraYahtzees: p.extraYahtzees,
      totals: totals(state.mode, p.scores, p.extraYahtzees),
    })),
  };
}

// --- Persistenz ---

export async function loadGame(env, code) {
  const row = await env.DB.prepare('SELECT code, state, version, created_at FROM games WHERE code = ?')
    .bind(normalizeCode(code))
    .first();
  if (!row) return null;
  return { code: row.code, version: row.version, createdAt: row.created_at, state: JSON.parse(row.state) };
}

export async function createGame(env, mode, entry, options = {}) {
  const state = newGameState(mode, entry, options);
  // Bei Kollision des Codes einfach neu versuchen.
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = randomGameCode();
    const createdAt = Date.now();
    try {
      await env.DB.prepare(
        'INSERT INTO games (code, mode, status, state, version, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)'
      )
        .bind(code, mode, state.status, JSON.stringify(state), createdAt, createdAt)
        .run();
      return { code, version: 1, createdAt, state };
    } catch (err) {
      if (attempt === 4) throw err;
    }
  }
}

/**
 * Optimistisches Speichern; wirft bei Versionskonflikt (Status 409).
 * `created_at` gehört dazu, weil ein Code nach der Datenbereinigung neu vergeben werden kann.
 * Mit syncResults ersetzt derselbe D1-Batch die protokollierten Ergebnisse des Spiels
 * durch die aktuelle Rangliste (leer, solange das Spiel nicht beendet ist).
 */
export async function saveGame(env, game, { syncResults = false } = {}) {
  const sameGame = 'code = ? AND version = ? AND created_at = ?';
  const identity = [game.code, game.version, game.createdAt];
  const stmts = [];
  if (syncResults) {
    // Alle Schreibvorgänge prüfen die alte Version. Das Update steht zuletzt,
    // damit ein verlorener Versionskonflikt auch die Historie unangetastet lässt.
    const currentVersion = `EXISTS (SELECT 1 FROM games WHERE ${sameGame})`;
    stmts.push(env.DB.prepare(`DELETE FROM game_results WHERE game_code = ? AND ${currentVersion}`)
      .bind(game.code, ...identity));
    const results = game.state.status === 'finished' ? game.state.results || [] : [];
    for (const r of results) {
      stmts.push(env.DB.prepare(
        `INSERT INTO game_results (game_code, mode, user_id, player_name, score, placement, player_count, finished_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${currentVersion}`
      ).bind(game.code, game.state.mode, r.userId, r.name, r.total, r.place,
        game.state.players.length, game.state.finishedAt, ...identity));
    }
  }
  stmts.push(env.DB.prepare(
    `UPDATE games SET state = ?, status = ?, version = version + 1, updated_at = ? WHERE ${sameGame}`
  ).bind(JSON.stringify(game.state), game.state.status, Date.now(), ...identity));
  const results = await env.DB.batch(stmts);
  if (!results.at(-1).meta.changes) throw new GameError('Konflikt – bitte noch einmal versuchen.', 409);
  game.version++;
}
