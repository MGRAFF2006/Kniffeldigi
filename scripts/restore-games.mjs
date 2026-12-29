// Holt einzelne Spiele aus einem D1-Export zurück:
//   node scripts/restore-games.mjs backup.sql ABC23 [WEITERE …] > restore.sql
//   npx wrangler d1 execute wuerfelblock-db --remote --file restore.sql
// Ist ein Code inzwischen neu vergeben, bricht das INSERT ab, statt das neue Spiel zu überschreiben.

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const quote = (value) => (typeof value === 'number' ? String(value) : `'${value.replaceAll("'", "''")}'`);

/** D1 erlaubt 100 KB pro Anweisung, ein Spielstand kann größer sein: Er wird in Stücken angehängt. */
export function restoreSql(dump, codes, now) {
  const db = new DatabaseSync(':memory:');
  db.exec(dump);
  const lines = [];
  for (const code of codes) {
    const row = db.prepare('SELECT * FROM games WHERE code = ?').get(code);
    if (!row) throw new Error(`Spiel ${code} ist nicht im Backup.`);
    // Mit dem alten Zeitpunkt würde die nächste Datenbereinigung das Spiel gleich wieder löschen.
    const { state, ...columns } = { ...row, updated_at: now };
    lines.push(`INSERT INTO games (${Object.keys(columns).join(', ')}, state) VALUES (${Object.values(columns).map(quote).join(', ')}, '');`);
    for (const part of state.match(/[^]{1,20000}/gu)) {
      lines.push(`UPDATE games SET state = state || ${quote(part)} WHERE code = ${quote(code)};`);
    }
  }
  return `${lines.join('\n')}\n`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [file, ...codes] = process.argv.slice(2);
  if (!codes.length) {
    console.error('Aufruf: node scripts/restore-games.mjs backup.sql CODE [CODE …] > restore.sql');
    process.exit(1);
  }
  process.stdout.write(restoreSql(readFileSync(file, 'utf8'), codes.map((c) => c.toUpperCase()), Date.now()));
}
