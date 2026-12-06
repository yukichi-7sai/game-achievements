import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const configDir = resolve(process.env.GAME_CONFIG_DIR ?? join(homedir(), '.config/game-achievements'));
export const dataDir = resolve(process.env.GAME_DATA_DIR ?? join(homedir(), '.local/share/game-achievements'));
export const historyPath = resolve(process.env.GAME_HISTORY_DB ?? join(dataDir, 'steam-profile.sqlite3'));
export const lockPath = join(dataDir, 'collector-lock.sqlite3');
export function ensureDataDirectories(...files: string[]) {
  for (const file of files) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
}
export function isPrivateFile(path: string) {
  const info = statSync(path);
  return info.isFile() && (process.platform === 'win32' || ((info.mode & 0o077) === 0 && info.uid === process.getuid?.()));
}
export const now = () => new Date().toISOString();
export const dayJST = (iso: string) => new Date(Date.parse(iso) + 9 * 3600000).toISOString().slice(0, 10);
export const backDate = (iso: string, days: number) => new Date(Date.parse(iso) - days * 86400000).toISOString();
export const configCategories = [
  'level',
  'games',
  'wishlist',
  'badges',
  'achievements',
  'sets',
  'catalog',
] as const;
export type Section = (typeof configCategories)[number];
export type DB = DatabaseSync;
export type Row = Record<string, any>;
export const artworkFields = [
  ['cover', 'cover_art_url'],
  ['wide_cover', 'wide_cover_art_url'],
  ['logo', 'logo_url'],
  ['background', 'background_url'],
] as const;
export type Health = {
  status: 'ok' | 'partial' | 'unavailable';
  reason: string | null;
  expected: number | null;
  received: number | null;
};

export function steamConfig(): { steamid: string; key: string } {
  const path = join(configDir, 'steam.json');
  if (!isPrivateFile(path))
    throw new Error('Steam configuration requires a private owner-only file.');
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (!/^\d{17}$/.test(data.steamid) || !/^[a-f0-9]{32}$/i.test(data.key))
    throw new Error('Invalid Steam configuration.');
  return { steamid: data.steamid, key: data.key };
}
export function openHistory(file = historyPath, readOnly = false, initialize = false): DB {
  const db = new DatabaseSync(file, { readOnly, timeout: 5000 });
  try {
    db.exec('PRAGMA foreign_keys=ON');
    const version = db.prepare('PRAGMA user_version').get()!.user_version;
    const schema = () => readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
    if (version !== 5) {
      if (!initialize || readOnly) throw new Error('Unexpected Steam profile DB schema.');
      transaction(db, () => {
        // A concurrent initializer can finish while this connection waits for the lock.
        const current = Number(db.prepare('PRAGMA user_version').get()!.user_version);
        if (current === 5) return;
        if (current === 0 && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table'").get()) {
          db.exec(schema());
          return;
        }
        const hasColumn = (table: string, name: string) =>
          Boolean(db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, name));
        if (![1, 2, 3, 4].includes(current) || !hasColumn('snapshots', 'steamid'))
          throw new Error('Unexpected Steam profile DB schema.');
        db.exec('PRAGMA secure_delete=ON; DROP TABLE IF EXISTS analysis_notes');
        if (current === 4) {
          db.exec('PRAGMA user_version=5');
          return;
        }
        const addColumn = (table: string, name: string, definition: string) => {
          if (!hasColumn(table, name))
            db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
        };
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='catalog'").get()) {
          addColumn('catalog', 'artwork_checked', 'INTEGER NOT NULL DEFAULT 0 CHECK(artwork_checked IN (0,1))');
          addColumn('catalog', 'logo_checked_at', 'TEXT');
          db.exec('DROP INDEX IF EXISTS catalog_by_app');
        }
        db.exec(schema());
        addColumn('games', 'playtime_2weeks_minutes', 'INTEGER CHECK(playtime_2weeks_minutes>=0)');
        if (hasColumn('catalog', 'cover_art_url')) {
          db.exec(`
            INSERT INTO artwork_urls(url)
              SELECT DISTINCT cover_art_url FROM catalog WHERE cover_art_url IS NOT NULL
              ON CONFLICT(url) DO NOTHING;
            INSERT INTO catalog_artwork(snapshot_id,appid,kind,artwork_id)
              SELECT c.snapshot_id,c.appid,'cover',a.id
              FROM catalog c JOIN artwork_urls a ON a.url=c.cover_art_url
              WHERE c.cover_art_url IS NOT NULL
              ON CONFLICT(snapshot_id,appid,kind) DO NOTHING;
            ALTER TABLE catalog DROP COLUMN cover_art_url;
          `);
        }
        if (hasColumn('catalog', 'cover_art_checked')) db.exec('ALTER TABLE catalog DROP COLUMN cover_art_checked');
      });
    }
    if (initialize && !readOnly)
      transaction(db, () => db.exec(readFileSync(new URL('./steam-reporting.sql', import.meta.url), 'utf8')));
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
export function transaction<T>(db: DB, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
export function targetDates(day: string) {
  const date = new Date(day + 'T00:00:00Z');
  function monthsBack(months: number) {
    const first = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - months, 1));
    const end = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0));
    first.setUTCDate(Math.min(date.getUTCDate(), end.getUTCDate()));
    return first.toISOString().slice(0, 10);
  }
  return {
    day: backDate(date.toISOString(), 1).slice(0, 10),
    week: backDate(date.toISOString(), 7).slice(0, 10),
    month: monthsBack(1),
    year: monthsBack(12),
  };
}
const tables = {
  level: 'levels',
  games: 'games',
  wishlist: 'wishlist',
  badges: 'badges',
  cards: 'cards',
  catalog: 'catalog',
} as const;
export type TableSection = keyof typeof tables;
export function items(db: DB, id: number, section: TableSection, appid?: number): Row[] {
  const source = section === 'catalog' ? 'catalog_details' : tables[section];
  const sql = 'SELECT * FROM ' + source + ' WHERE snapshot_id=?';
  if (appid === undefined) return db.prepare(sql).all(id);
  if (section === 'level') return [];
  return db.prepare(sql + ' AND appid=?').all(id, appid);
}
export function putCatalog(db: DB, id: number, rows: Row[]) {
  putRows(db, id, 'catalog', rows.map(({
    appid, name, franchises, tags, checked_at, artwork_checked, logo_checked_at,
  }) => ({ appid, name, franchises, tags, checked_at, artwork_checked, logo_checked_at })));
  const insertUrl = db.prepare('INSERT INTO artwork_urls(url) VALUES (?) ON CONFLICT(url) DO NOTHING');
  const findUrl = db.prepare('SELECT id FROM artwork_urls WHERE url=?');
  const insertLink = db.prepare('INSERT INTO catalog_artwork VALUES (?,?,?,?)');
  const urls = new Map<string, number>();
  for (const row of rows) {
    for (const [kind, field] of artworkFields) {
      const url = row[field];
      if (!url) continue;
      let artworkId = urls.get(url);
      if (artworkId === undefined) {
        insertUrl.run(url);
        artworkId = Number(findUrl.get(url)!.id);
        urls.set(url, artworkId);
      }
      insertLink.run(id, row.appid, kind, artworkId);
    }
  }
}
export function putRows(db: DB, id: number, section: TableSection, rows: Row[]) {
  if (!rows.length) return;
  const columns = Object.keys(rows[0]);
  // Columns are the fixed fields produced by the local adapters.
  const insert = db.prepare(
    'INSERT INTO ' +
      tables[section] +
      '(snapshot_id,' +
      columns.join(',') +
      ') VALUES (?' +
      ',?'.repeat(columns.length) +
      ')',
  );
  for (const row of rows) insert.run(id, ...columns.map((k) => row[k]));
}
export function mark(db: DB, id: number, section: Section, health: Health) {
  db.prepare('INSERT OR REPLACE INTO capture_sections VALUES (?,?,?,?,?,?,?)').run(
    id,
    section,
    health.status,
    health.reason,
    health.expected,
    health.received,
    now(),
  );
}
export function healthy(count: number): Health {
  return { status: 'ok', reason: null, expected: count, received: count };
}
export function missing(reason: string): Health {
  return { status: 'unavailable', reason, expected: null, received: null };
}
export function coverage(expected: number, received: number, reason: string | null): Health {
  if (received === expected) return healthy(received);
  return {
    status: received ? 'partial' : 'unavailable',
    reason: reason ?? 'incomplete_response',
    expected,
    received,
  };
}
export function toMeta(row?: Row) {
  return row
    ? {
        snapshot_id: row.id,
        day_jst: row.day_jst,
        started_at: row.started_at,
        captured_at: row.finished_at,
        status: row.status,
      }
    : null;
}
export function published(db: DB, account: string, id?: number): Row | undefined {
  const sql = "SELECT * FROM snapshots WHERE steamid=? AND status IN ('complete','partial')";
  return id === undefined
    ? db.prepare(sql + ' ORDER BY day_jst DESC,id DESC LIMIT 1').get(account)
    : db.prepare(sql + ' AND id=?').get(account, id);
}
