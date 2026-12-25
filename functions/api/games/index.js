import { MODES } from '../_lib/rules.js';
import { addPlayer, createGame, publicState, saveGame } from '../_lib/game.js';
import { apiError, getUser, json, readJson, validName } from '../_lib/util.js';

// POST /api/games – neues Spiel anlegen, Ersteller tritt sofort bei.
// entry: 'manual' (analog spielen, Punkte digital führen – Standard) oder 'digital' (App würfelt).
export async function onRequestPost({ request, env }) {
  const body = await readJson(request);
  const mode = String(body.mode || '');
  if (!Object.hasOwn(MODES, mode)) return apiError('Unbekannter Spielmodus. Verfügbar: ' + Object.keys(MODES).join(', '));
  // Der Punkteblock kennt nur eingetragene Punkte, keine Würfel.
  const entry = body.entry === 'digital' && !MODES[mode].rounds ? 'digital' : 'manual';
  // Papierblock-Modus: Host trägt für alle ein und kann Plätze hinzufügen (nur Analog, opt-in).
  const hostPaper = entry === 'manual' && body.hostPaper === true;

  // Nur Punkteblock: Name des Spiels und Wertungsrichtung.
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (title.length > 20) return apiError('Name des Spiels: höchstens 20 Zeichen.');
  const lowWins = body.lowWins === true;

  const user = await getUser(env, request);
  const name = validName(body.name || (user && user.display_name));
  if (!name) return apiError('Spielername: 2–20 Zeichen.');

  const game = await createGame(env, mode, entry, { hostPaper, title, lowWins });
  const player = addPlayer(game.state, name, user && user.id);
  await saveGame(env, game);

  return json(
    {
      code: game.code,
      playerToken: player.token,
      version: game.version,
      state: publicState(game.state, player.token),
    },
    201
  );
}
