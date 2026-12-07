import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { configDir, dataDir, isPrivateFile, now, transaction, type DB, type Row } from './history.mts';

export const raHistoryPath = resolve(process.env.RA_HISTORY_DB ?? join(dataDir, 'ra-profile.sqlite3'));
export const raConfigPath = join(configDir, 'retroachievements.json');
export const raLockPath = join(dataDir, 'ra-collector-lock.sqlite3');
export function raConfig() {
  if (!existsSync(raConfigPath)) return null;
  if (!isPrivateFile(raConfigPath))
    throw Error('RA configuration requires owner-only access');
  const { username, key } = JSON.parse(readFileSync(raConfigPath, 'utf8'));
  if (typeof username !== 'string' || !username || typeof key !== 'string' || !key)
    throw Error('Invalid RA configuration');
  return { username: username as string, key: key as string };
}
export function openRA(file = raHistoryPath, readOnly = false) {
  const db = new DatabaseSync(file, { readOnly, timeout: 5000 });
  try {
    db.exec('PRAGMA foreign_keys=ON');
    if (!readOnly && !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table'").get()) {
      transaction(db, () => db.exec(readFileSync(new URL('./ra-schema.sql', import.meta.url), 'utf8')));
    }
    if (
      db.prepare('PRAGMA application_id').get()!.application_id !== 1380012098 ||
      db.prepare('PRAGMA user_version').get()!.user_version !== 1
    )
      throw Error('Unexpected RetroAchievements database');
    if (!readOnly)
      transaction(db, () => db.exec(readFileSync(new URL('./ra-reporting.sql', import.meta.url), 'utf8')));
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
export function findAccount(db: DB, alias: string): string | undefined {
  return db.prepare('SELECT ulid FROM accounts WHERE alias=?').get(alias)?.ulid as string | undefined;
}
export const publishedRA = "status IN ('complete','partial')";
export function raSnapshot(db: DB, account: string, id?: number, asOf?: string): Row | undefined {
  const sql = 'SELECT * FROM snapshots WHERE account=? AND ' + publishedRA;
  if (id !== undefined) return db.prepare(sql + ' AND id=?').get(account, id);
  if (!asOf) return db.prepare(sql + ' ORDER BY id DESC LIMIT 1').get(account);
  return db
    .prepare(sql + ' AND finished_at<=? ORDER BY finished_at DESC,id DESC LIMIT 1')
    .get(account, new Date(asOf).toISOString());
}
export function priorObservation(
  db: DB,
  id: number,
  account: string,
  section: string,
  gameId = 0,
): Row | undefined {
  return db
    .prepare(
      `SELECT o.* FROM observations o JOIN snapshots s ON o.snapshot_id=s.id
    WHERE s.account=? AND o.snapshot_id<? AND o.section=? AND o.game_id=? AND s.status IN ('complete','partial') ORDER BY o.snapshot_id DESC LIMIT 1`,
    )
    .get(account, id, section, gameId);
}
export type Part = {
  status: 'fresh' | 'cached' | 'unavailable';
  reason: string | null;
  observed_at: string | null;
  source_snapshot_id: number | null;
  data: any;
  marker: string | null;
};
export function part(db: DB, id: number, section: string, gameId = 0): Part | undefined {
  const row = db
    .prepare(
      `SELECT p.status,p.reason,o.payload,o.observed_at,o.snapshot_id AS source_snapshot_id,o.marker
    FROM parts p LEFT JOIN observations o ON o.id=p.observation_id WHERE p.snapshot_id=? AND p.section=? AND p.game_id=?`,
    )
    .get(id, section, gameId);
  return row
    ? {
        status: row.status as Part['status'],
        reason: row.reason as string | null,
        observed_at: row.observed_at as string | null,
        source_snapshot_id: row.source_snapshot_id as number | null,
        marker: row.marker as string | null,
        data: row.payload === null ? null : JSON.parse(String(row.payload)),
      }
    : undefined;
}
export function reference(
  db: DB,
  id: number,
  section: string,
  gameId: number,
  status: Part['status'],
  reason: string | null,
  observation: number | null,
) {
  db.prepare('INSERT INTO parts VALUES (?,?,?,?,?,?)').run(id, section, gameId, status, reason, observation);
}
export function observe(
  db: DB,
  id: number,
  section: string,
  gameId: number,
  data: any,
  marker: string | null = null,
  reason: string | null = null,
) {
  const oid = Number(
    db
      .prepare(
        'INSERT INTO observations(snapshot_id,section,game_id,observed_at,marker,payload) VALUES (?,?,?,?,?,?)',
      )
      .run(id, section, gameId, now(), marker, JSON.stringify(data)).lastInsertRowid,
  );
  reference(db, id, section, gameId, 'fresh', reason, oid);
  return oid;
}

// Legacy arrays did not distinguish a game without boards from a player without scores.
export function leaderboardData(data: any): { leaderboards_available: boolean | null; items: Row[] | null } {
  if (Array.isArray(data)) return { leaderboards_available: data.length ? true : null, items: data };
  if (data && Array.isArray(data.items)) return { leaderboards_available: typeof data.leaderboards_available === 'boolean' ? data.leaderboards_available : null, items: data.items };
  return { leaderboards_available: null, items: null };
}
