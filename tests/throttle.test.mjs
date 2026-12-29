// Unit-Tests der Versuchslimits: IP-Normalisierung, Datenbankfehler und gleichzeitige Anfragen.
// Ausführen: node --test tests/throttle.test.mjs

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA } from '../functions/api/_lib/schema.js';
import { LIMITS, normalizeIp } from '../functions/api/_lib/throttle.js';
import { hashPassword } from '../functions/api/_lib/util.js';
import { onRequestPost as login } from '../functions/api/auth/login.js';
import { onRequestPost as changePassword } from '../functions/api/auth/password.js';

// Echte Handler gegen SQLite. `beforeLookup` läuft vor der Abfrage des Passwort-Hashs.
async function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.prepare('INSERT INTO users VALUES (1, ?, ?, ?, ?, 0)').run('ada', 'Ada', await hashPassword('richtig123', 'salz'), 'salz');
  db.prepare('INSERT INTO sessions VALUES (?, 1, 0, ?)').run('sitzung', Date.now() + 1e6);
  const hooks = { beforeLookup: async () => {}, failDeletes: false };
  const statement = (sql, args = []) => {
    const all = async () => {
      if (/SELECT.*pass_hash/s.test(sql)) await hooks.beforeLookup();
      if (hooks.failDeletes && sql.startsWith('DELETE FROM auth_attempts WHERE id')) throw new Error('D1 noch weg');
      return { results: db.prepare(sql).all(...args) };
    };
    return { bind: (...values) => statement(sql, values), all, run: all, first: async () => (await all()).results[0] ?? null };
  };
  const env = { DB: {
    prepare: (sql) => statement(sql),
    batch: async (stmts) => { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
  } };
  const post = (handler, body) => handler({ env, request: new Request('https://example.invalid/', {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.7', Authorization: 'Bearer sitzung' },
  }) }).then((r) => r.status);
  const actions = {
    login: (password) => post(login, { username: 'ada', password }),
    password: (oldPassword) => post(changePassword, { oldPassword, newPassword: 'richtig123' }),
  };
  const count = (bucket) => db.prepare('SELECT COUNT(*) AS n FROM auth_attempts WHERE bucket LIKE ?').get(`${bucket}:%`).n;
  return { db, hooks, actions, count };
}

for (const [action, bucket] of [['login', 'loginUserIp'], ['password', 'passwordUser']]) {
  test(`${action}: ein Datenbankfehler kostet keinen Versuch`, async () => {
    const { hooks, actions, count } = await setup();
    const { max } = LIMITS[bucket];
    for (let i = 1; i < max; i++) assert.equal(await actions[action]('falsch'), 401);
    hooks.beforeLookup = async () => { throw new Error('D1 kurz weg'); };
    await assert.rejects(actions[action]('richtig123'), /D1 kurz weg/);
    assert.equal(count(bucket), max - 1);
    hooks.beforeLookup = async () => {};
    assert.equal(await actions[action]('richtig123'), 200);
    assert.equal(count(bucket), 0, 'Erfolg leert den Zähler');
  });

  test(`${action}: ein gleichzeitiger Erfolg löscht keinen laufenden Fehlversuch`, async () => {
    const { hooks, actions, count } = await setup();
    let resume;
    const reached = new Promise((onReached) => {
      hooks.beforeLookup = () => { onReached(); return new Promise((resolve) => { resume = resolve; }); };
    });
    const slow = actions[action]('falsch');
    await reached;
    hooks.beforeLookup = async () => {};
    assert.equal(await actions[action]('richtig123'), 200);
    resume();
    assert.equal(await slow, 401);
    assert.equal(count(bucket), 1);
  });

  test(`${action}: eine laufende Prüfung belegt auch nach einem Erfolg einen Platz`, async () => {
    const { hooks, actions, count } = await setup();
    const { max } = LIMITS[bucket];
    let resume;
    const reached = new Promise((onReached) => {
      hooks.beforeLookup = () => { onReached(); return new Promise((resolve) => { resume = resolve; }); };
    });
    const slow = actions[action]('falsch');
    await reached;
    hooks.beforeLookup = async () => {};
    assert.equal(await actions[action]('richtig123'), 200);
    for (let i = 1; i < max; i++) assert.equal(await actions[action]('falsch'), 401);
    assert.equal(await actions[action]('falsch'), 429);
    resume();
    assert.equal(await slow, 401);
    assert.equal(count(bucket), max);
  });

  test(`${action}: scheitert auch die Rückgabe, verfällt der Versuch von selbst`, async () => {
    const { db, hooks, actions } = await setup();
    for (let i = 1; i < LIMITS[bucket].max; i++) assert.equal(await actions[action]('falsch'), 401);
    hooks.beforeLookup = async () => { throw new Error('D1 kurz weg'); };
    hooks.failDeletes = true;
    await assert.rejects(actions[action]('richtig123'), /D1 kurz weg/);
    hooks.beforeLookup = async () => {};
    hooks.failDeletes = false;
    assert.equal(await actions[action]('richtig123'), 429, 'kurz noch vorgemerkt');
    db.exec('UPDATE auth_attempts SET created_at = created_at - 31000');
    assert.equal(await actions[action]('richtig123'), 200);
  });
}

test('IPv4 wird einheitlich geschrieben', () => {
  assert.equal(normalizeIp('203.0.113.7'), '203.0.113.7');
  assert.equal(normalizeIp(' 203.000.113.007 '), '203.0.113.7');
});

test('IPv4-gemappte IPv6-Adressen zählen wie die IPv4-Adresse', () => {
  assert.equal(normalizeIp('::ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(normalizeIp('::FFFF:102:304'), '1.2.3.4');
  assert.equal(normalizeIp('0:0:0:0:0:ffff:0102:0304'), '1.2.3.4');
  // Verschiedene gemappte Adressen teilen sich keinen Bucket.
  assert.notEqual(normalizeIp('::ffff:1.2.3.4'), normalizeIp('::ffff:5.6.7.8'));
});

test('IPv6 wird auf das /64-Netz gekürzt', () => {
  const a = normalizeIp('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
  assert.equal(a, '2001:db8:1:2::/64');
  assert.equal(normalizeIp('2001:0DB8:0001:0002::1'), a, 'andere Adresse und Schreibweise im selben /64');
  assert.equal(normalizeIp('2001:db8:1::5'), '2001:db8:1:0::/64');
  assert.notEqual(normalizeIp('2001:db8:1:3::1'), a, 'Nachbarnetz ist ein eigener Bucket');
  assert.equal(normalizeIp('::1'), '0:0:0:0::/64');
});

test('Ungültige Angaben ergeben keine IP', () => {
  for (const raw of [null, undefined, '', '   ', 'unknown', '1.2.3', '1.2.3.4.5', '256.1.1.1', '1.2.3.4/24',
    '2001:db8::1::2', '2001:db8:1:2:3:4:5:6:7', '2001:db8:1:2:3:4:5', '12345::1', 'g::1', ':1:2:3:4:5:6:7',
    '::ffff:1.2.3.999', '1.2.3.4:80']) {
    assert.equal(normalizeIp(raw), null, JSON.stringify(raw));
  }
});
