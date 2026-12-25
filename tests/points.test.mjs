// Punkteblock: Runden, Wertungsrichtung, Spielende, Korrektur und Wiederherstellen.
import assert from 'node:assert/strict';
import test from 'node:test';
import { addPlayer, applyAction, newGameState, publicState } from '../functions/api/_lib/game.js';

function setup(options) {
  const state = newGameState('punkte', 'manual', options);
  const [host, guest] = ['Ada', 'Bo'].map((name) => addPlayer(state, name, null).token);
  return { state, host, guest, act: (token, action) => applyAction(state, token, action) };
}
const enter = (category, value, extra) => ({ type: 'enter', category, value, ...extra });
const places = (state) => state.results.map((r) => [r.name, r.total, r.place]);

test('der Host beendet das Spiel; die Wertungsrichtung entscheidet', () => {
  for (const lowWins of [false, true]) {
    const { state, host, guest, act } = setup({ lowWins });
    assert.throws(() => act(host, { type: 'finish' }), /noch keine Runde/);
    act(host, enter('r1', -2));
    act(guest, enter('r1', 0));
    act(host, enter('r2', 10));
    act(guest, enter('r2', 30));
    assert.equal(state.status, 'playing', 'volle Runden beenden das Spiel nicht');
    assert.throws(() => act(guest, { type: 'finish' }), /Nur der Host/);
    act(host, { type: 'finish' });
    assert.deepEqual(places(state), lowWins ? [['Ada', 8, 1], ['Bo', 30, 2]] : [['Bo', 30, 1], ['Ada', 8, 2]]);
    assert.ok(!state.log.some((entry) => entry.text.includes('streicht')), '0 Punkte sind keine Streichung');
  }
});

test('eine Korrektur nach dem Ende ändert nur die Rangliste, auch beim Wiederherstellen', () => {
  const { state, host, guest, act } = setup();
  act(host, enter('r1', 5));
  act(guest, enter('r1', 7));
  act(host, { type: 'finish' });
  state.finishedAt = 1234;
  act(host, enter('r1', 9, { overwrite: true, previous: 5 }));
  const corrected = state.log.at(-1).id;
  const check = () => {
    assert.equal(state.status, 'finished');
    assert.equal(state.finishedAt, 1234);
    assert.deepEqual(places(state), [['Ada', 9, 1], ['Bo', 7, 2]]);
  };
  check();
  assert.throws(() => act(guest, enter('r2', 3)), /läuft gerade nicht/);
  act(guest, { type: 'clear', category: 'r1' });
  assert.equal(state.status, 'playing');
  act(host, { type: 'revertLog', logId: corrected });
  check();
});

test('das alte Ende gilt nicht für jemanden, der erst danach den Platz bekam', () => {
  const { state, host, guest, act } = setup({ lowWins: true });
  act(host, enter('r1', 5));
  act(guest, enter('r1', 7));
  act(host, { type: 'finish' });
  const finished = state.log.at(-1).id;
  act(guest, { type: 'clear', category: 'r1' });
  act(guest, { type: 'leave' });
  addPlayer(state, 'Cora', null);
  act(host, { type: 'revertLog', logId: finished });
  assert.equal(state.status, 'playing');
  assert.equal(state.results, null);
});

test('Lücken muss der Host bestätigt haben; leere Werte sind keine 0', () => {
  const { state, host, guest, act } = setup();
  act(host, enter('r1', 5));
  for (const value of [null, '', false, '7']) assert.throws(() => act(guest, enter('r1', value)), /nicht möglich/);
  assert.throws(() => act(host, { type: 'finish', missing: [] }), /fehlen noch Einträge bei: Bo/);
  act(host, { type: 'finish', missing: [{ name: 'Bo', round: 'r1' }] });
  assert.deepEqual(places(state), [['Ada', 5, 1], ['Bo', 0, 2]]);
});

test('Wiederherstellen öffnet ein zu früh beendetes Spiel und führt auch zurück ans Ende', () => {
  const { state, host, guest, act } = setup({ lowWins: true });
  act(host, enter('r1', 5));
  act(guest, enter('r1', 7));
  const before = state.log.at(-1).id;
  act(host, { type: 'finish' });
  const finished = state.log.at(-1).id;
  act(host, { type: 'revertLog', logId: before });
  assert.equal(state.status, 'playing');
  assert.equal(state.results, null);
  act(guest, enter('r2', -9));
  act(host, { type: 'revertLog', logId: finished });
  assert.equal(state.status, 'finished');
  assert.deepEqual(places(state), [['Ada', 5, 1], ['Bo', 7, 2]]);
});

test('die Bestätigung gilt nur für die Lücken, die der Host gesehen hat', () => {
  const { state, host, guest, act } = setup({ lowWins: true });
  act(host, enter('r1', 5));
  act(guest, enter('r1', 12));
  act(host, enter('r2', 5));
  const finish = { type: 'finish', missing: [{ name: 'Bo', round: 'r2' }] };
  act(guest, { type: 'clear', category: 'r1' });
  assert.throws(() => act(host, finish), /fehlen noch Einträge bei: Bo\./);
  act(guest, { type: 'leave' });
  const replacement = addPlayer(state, 'Bo', null).token;
  assert.throws(() => act(host, finish), /fehlen noch Einträge bei: Bo\./);
  act(replacement, enter('r1', 12));
  act(host, finish);
  assert.deepEqual(places(state), [['Ada', 10, 1], ['Bo', 12, 2]]);
});

test('nach dem Ende lässt sich keine neue Runde ergänzen, auch nicht als Korrektur', () => {
  const { state, host, guest, act } = setup();
  act(host, enter('r1', 5));
  act(guest, enter('r1', 2));
  act(host, { type: 'finish' });
  const before = JSON.stringify(state);
  assert.throws(() => act(guest, enter('r2', 9, { overwrite: true, previous: null })), /läuft gerade nicht/);
  assert.equal(JSON.stringify(state), before);
});

test('Name und Wertungsrichtung gelten nur für den Punkteblock', () => {
  assert.equal(publicState(setup({ title: 'Rommé' }).state).modeName, 'Rommé');
  assert.equal(publicState(setup().state).modeName, 'Punkteblock');
  const kniffel = publicState(newGameState('kniffel', 'manual', { title: 'Rommé', lowWins: true }));
  assert.equal(kniffel.modeName, 'Kniffel');
  assert.equal(kniffel.lowWins, false);
  const state = newGameState('kniffel', 'manual');
  const { token } = addPlayer(state, 'Ada', null);
  assert.throws(() => applyAction(state, token, { type: 'finish' }), /alle Bögen voll/);
});

test('ein voller Block zu acht bleibt weit unter der D1-Grenze von 2 MB', () => {
  const state = newGameState('punkte', 'manual', { hostPaper: true });
  const { token } = addPlayer(state, 'Spielerin mit Namen', null);
  for (let i = 2; i <= 8; i++) applyAction(state, token, { type: 'addSeat', name: `Mitspieler Nr. ${i}` });
  for (let round = 1; round <= 40; round++) {
    for (let p = 0; p < 8; p++) applyAction(state, token, enter(`r${round}`, -9999, { forPlayer: p }));
  }
  assert.equal(state.status, 'playing', 'auch nach Runde 40 beendet nur der Host');
  applyAction(state, token, { type: 'finish' });
  const size = Buffer.byteLength(JSON.stringify(state));
  assert.ok(size < 1_500_000, `${size} Bytes`);
});
