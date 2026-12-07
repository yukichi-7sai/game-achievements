import { artFields, readCatalog, storeCatalog, storeSection } from './steam-storage.mts';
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
export const artworkFields = artFields;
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
    if (version !== 6) {
      const unexpected = (v: unknown) => new Error('Unsupported Steam DB schema v'+v+'. The existing database was not changed. Use a migrated copy or a new data directory.');
      if (!initialize || readOnly) throw unexpected(version);
      transaction(db, () => {
        const current = db.prepare('PRAGMA user_version').get()!.user_version;
        if (current === 6) return; // Another initializer won the write lock.
        if (current !== 0 || db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get())
          throw unexpected(current);
        db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
        db.exec(readFileSync(new URL('./steam-reporting.sql', import.meta.url), 'utf8'));
      });
    }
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
  if (section === 'catalog') return readCatalog(db, appid);
  const sql = 'SELECT * FROM ' + tables[section] + ' WHERE snapshot_id=?';
  if (appid === undefined) return db.prepare(sql).all(id);
  if (section === 'level') return [];
  return db.prepare(sql + ' AND appid=?').all(id, appid);
}
export function putCatalog(db: DB, _id: number, rows: Row[]) { storeCatalog(db, rows); }
export function putRows(db: DB, id: number, section: TableSection, rows: Row[]) {
  if (section === 'catalog') storeCatalog(db, rows);
  else storeSection(db, id, section, rows);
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
