// Only fixed schema identifiers are used to construct SQL here. Caller-owned write transactions
// include immutable versions, links and checkpoints together. No serialized records are persisted.
import { createHash } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import type { DB, Row } from './history.mts';
import type { parseDefinitions, parseProgress } from './steam.mts';

type Def = ReturnType<typeof parseDefinitions>;
type Player = Pick<ReturnType<typeof parseProgress>, 'achievements' | 'groups'>;
type Scalar = string | number | null | Uint8Array;
const statements = new WeakMap<DB, Map<string, StatementSync>>();
function stmt(db: DB, sql: string): StatementSync {
  let map = statements.get(db);
  if (!map) {
    map = new Map();
    statements.set(db, map);
  }
  let s = map.get(sql);
  if (!s) {
    s = db.prepare(sql);
    map.set(sql, s);
  }
  return s;
}
const scalar = (value: unknown): Scalar =>
  value == null ? null : typeof value === 'boolean' ? +value : (value as Scalar);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest();
const range = (values: readonly unknown[]) => values.map(() => '?').join(',');
const values = (row: Row, cols: readonly string[]) => cols.map((key) => scalar(row[key]));

// Each (identity, revision) is immutable. IS provides NULL-safe value equality.
function valueRevision(
  db: DB,
  table: string,
  keys: readonly string[],
  identity: Scalar[],
  cols: readonly string[],
  payload: Scalar[],
) {
  const where = keys.map((k) => k + '=?').join(' AND ');
  const old = stmt(
    db,
    'SELECT revision FROM ' + table + ' WHERE ' + where + ' AND ' + cols.map((c) => c + ' IS ?').join(' AND '),
  ).get(...identity, ...payload);
  if (old) return Number(old.revision);
  const next = Number(
    stmt(db, 'SELECT COALESCE(MAX(revision),0)+1 AS n FROM ' + table + ' WHERE ' + where).get(...identity)!.n,
  );
  const fields = [...keys, 'revision', ...cols];
  stmt(db, 'INSERT INTO ' + table + ' (' + fields.join(',') + ') VALUES (' + range(fields) + ')').run(
    ...identity,
    next,
    ...payload,
  );
  return next;
}
const sections = {
  games: [
    'game_states',
    'appid',
    [
      'name',
      'minutes',
      'last_played_at',
      'community_stats',
      'windows_minutes',
      'mac_minutes',
      'linux_minutes',
      'deck_minutes',
      'playtime_2weeks_minutes',
    ],
  ],
  wishlist: ['wishlist_states', 'appid', ['priority', 'added_at']],
  badges: ['badge_states', 'badge_key', ['badge_id', 'appid', 'border', 'level', 'xp', 'completed_at']],
  cards: ['card_states', 'card_key', ['appid', 'name', 'foil', 'quantity']],
} as const;
export function storeSection(db: DB, id: number, section: keyof typeof sections | 'level', rows: Row[]) {
  if (section === 'level') {
    for (const { level, xp } of rows) {
      stmt(db, 'INSERT INTO level_states(level,xp) VALUES (?,?) ON CONFLICT(level,xp) DO NOTHING').run(level, xp);
      stmt(db, 'INSERT INTO snapshot_levels SELECT ?,id FROM level_states WHERE level=? AND xp=?').run(
        id,
        level,
        xp,
      );
    }
    return;
  }
  const [table, key, cols] = sections[section];
  for (const row of rows) {
    const rev = valueRevision(db, table, [key], [row[key]], cols, values(row, cols));
    stmt(db, 'INSERT INTO snapshot_' + section + ' VALUES (?,?,?)').run(id, row[key], rev);
  }
}

export const artFields = [
  ['cover', 'cover_art_url'],
  ['wide_cover', 'wide_cover_art_url'],
  ['logo', 'logo_url'],
  ['background', 'background_url'],
] as const;
const artByKind = Object.fromEntries(artFields);
export function readCatalog(db: DB, appid?: number): Row[] {
  const rows = (select: string, tail = '') =>
    appid === undefined ? stmt(db, select + tail).all() : stmt(db, select + ' WHERE appid=?' + tail).all(appid);
  const result = new Map<number, Row>();
  for (const r of rows('SELECT * FROM catalog')) {
    result.set(Number(r.appid), {
      ...r,
      franchises: [],
      tags: [],
      cover_art_url: null,
      wide_cover_art_url: null,
      logo_url: null,
      background_url: null,
    });
  }
  for (const f of rows(
    'SELECT appid,name FROM catalog_franchises c JOIN franchises f ON f.id=c.franchise_id',
    ' ORDER BY appid,position',
  ))
    result.get(Number(f.appid))!.franchises.push(f.name);
  for (const t of rows(
    'SELECT appid,tag_id,CASE WHEN name_observed THEN name END AS name FROM catalog_tags c JOIN tags t ON t.id=c.tag_id',
    ' ORDER BY appid,position',
  ))
    result.get(Number(t.appid))!.tags.push({ id: t.tag_id, name: t.name });
  for (const a of rows('SELECT appid,kind,url FROM catalog_artwork'))
    result.get(Number(a.appid))![artByKind[String(a.kind)]] = a.url;
  return [...result.values()];
}
export function storeCatalog(db: DB, rows: Row[]) {
  for (const row of rows) {
    const { appid, name, checked_at, artwork_checked, logo_checked_at } = row;
    stmt(
      db,
      `INSERT INTO catalog VALUES (?,?,?,?,?) ON CONFLICT(appid) DO UPDATE SET
             name=excluded.name, checked_at=excluded.checked_at, artwork_checked=excluded.artwork_checked, logo_checked_at=excluded.logo_checked_at`,
    ).run(appid, name, checked_at, artwork_checked, logo_checked_at);
    for (const table of ['catalog_artwork', 'catalog_franchises', 'catalog_tags'])
      stmt(db, 'DELETE FROM ' + table + ' WHERE appid=?').run(appid);
    for (const [kind, field] of artFields) {
      if (row[field] != null) stmt(db, 'INSERT INTO catalog_artwork VALUES (?,?,?)').run(appid, kind, row[field]);
    }
    for (const [pos, f] of row.franchises.entries()) {
      stmt(db, 'INSERT INTO franchises(name) VALUES (?) ON CONFLICT(name) DO NOTHING').run(f);
      stmt(db, 'INSERT INTO catalog_franchises SELECT ?,?,id FROM franchises WHERE name=?').run(appid, pos, f);
    }
    for (const [pos, t] of row.tags.entries()) {
      stmt(
        db,
        'INSERT INTO tags VALUES (?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name WHERE excluded.name IS NOT NULL AND excluded.name IS NOT tags.name',
      ).run(t.id, t.name);
      stmt(db, 'INSERT INTO catalog_tags VALUES (?,?,?,?)').run(appid, pos, t.id, Number(t.name != null));
    }
  }
  if (rows.length) {
    // The catalog has no historical versions, not even orphaned labels or URLs.
    db.exec(
      'DELETE FROM franchises WHERE id NOT IN (SELECT franchise_id FROM catalog_franchises); DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM catalog_tags)',
    );
  }
}

const dAch = [
  'internal_key',
  'internal_name',
  'localized_name',
  'localized_desc',
  'groupid',
  'archived',
  'hidden',
] as const;
const dGroup = [
  'groupid',
  'localized_name',
  'dlcappid',
  'archived',
  'developeronly',
  'ispublic',
  'total_achievements',
  'completion_achievements',
] as const;
const pAch = ['unlocked', 'unlock_time', 'progress_int', 'progress_float'] as const;
const pGroup = ['is_achievable', 'is_completed', 'completed_achievements', 'time_completed'] as const;
const boolFields = new Set([
  'archived',
  'hidden',
  'developeronly',
  'ispublic',
  'unlocked',
  'is_achievable',
  'is_completed',
]);
// Undefined optional fields stay absent; Steam distinguishes unknown from observed false or zero.
function record(row: Row): Row {
  return Object.fromEntries(
    Object.entries(row)
      .filter(([, v]) => v !== null)
      .map(([k, v]) => [k, boolFields.has(k) ? Boolean(v) : v]),
  );
}
export function storeDefinition(
  db: DB,
  app: number,
  hash: string,
  achievements: Row[],
  groups: Row[],
  explicitId?: number,
): number {
  const id = Number(
    stmt(db, 'INSERT INTO achievement_definitions(id,appid,schema_hash) VALUES (?,?,?)').run(
      explicitId ?? null,
      app,
      hash,
    ).lastInsertRowid,
  );
  for (const [table, cols, data] of [
    ['defined_achievements', dAch, achievements],
    ['defined_groups', dGroup, groups],
  ] as const) {
    const fields = ['definition_id', ...cols];
    const put = stmt(db, 'INSERT INTO ' + table + ' (' + fields.join(',') + ') VALUES (' + range(fields) + ')');
    for (const row of data) put.run(id, ...values(row, cols));
  }
  return id;
}
export function readDefinition(db: DB, id: number, hash: number): Def {
  const read = (table: string, cols: readonly string[]) =>
    stmt(db, 'SELECT ' + cols.join(',') + ' FROM ' + table + ' WHERE definition_id=? ORDER BY ' + cols[0])
      .all(id)
      .map(record);
  return {
    schema_hash: hash,
    achievements: read('defined_achievements', dAch),
    groups: read('defined_groups', dGroup),
  } as Def;
}
function immutableSet(db: DB, table: string, key: string, keyValue: number, fingerprint: Uint8Array) {
  const old = stmt(db, 'SELECT revision FROM ' + table + ' WHERE ' + key + '=? AND fingerprint=?').get(
    keyValue,
    fingerprint,
  );
  if (old) return { revision: Number(old.revision), fresh: false };
  const revision = Number(
    stmt(db, 'SELECT COALESCE(MAX(revision),0)+1 AS n FROM ' + table + ' WHERE ' + key + '=?').get(keyValue)!.n,
  );
  stmt(db, 'INSERT INTO ' + table + ' VALUES (?,?,?)').run(keyValue, revision, fingerprint);
  return { revision, fresh: true };
}
export function storePlayer(db: DB, definitionId: number, player: Player): number {
  const achs = player.achievements
    .map((a) => [a.internal_key, ...values(a, pAch)])
    .sort((a, b) => Number(a[0]) - Number(b[0]));
  const groups = player.groups
    .map((g) => [g.groupid, ...values(g, pGroup)])
    .sort((a, b) => Number(a[0]) - Number(b[0]));
  const { revision, fresh } = immutableSet(
    db,
    'player_states',
    'definition_id',
    definitionId,
    digest([achs, groups]),
  );
  if (fresh) {
    for (const [table, key, cols, data, members] of [
      ['player_achievement_values', 'internal_key', pAch, achs, 'player_achievements'],
      ['player_group_values', 'groupid', pGroup, groups, 'player_groups'],
    ] as const) {
      for (const [member, ...payload] of data) {
        const value = valueRevision(db, table, ['definition_id', key], [definitionId, member], cols, payload);
        stmt(db, 'INSERT INTO ' + members + ' VALUES (?,?,?,?)').run(definitionId, revision, member, value);
      }
    }
  }
  return revision;
}
function readPlayer(db: DB, id: number, revision: number) {
  const read = (members: string, vals: string, key: string, cols: readonly string[]) =>
    stmt(
      db,
      'SELECT v.' +
        key +
        ',' +
        cols.map((c) => 'v.' + c).join(',') +
        ' FROM ' +
        members +
        ' m JOIN ' +
        vals +
        ' v ON v.definition_id=m.definition_id AND v.' +
        key +
        '=m.' +
        key +
        ' AND v.revision=m.value_revision WHERE m.definition_id=? AND m.revision=? ORDER BY m.' +
        key,
    )
      .all(id, revision)
      .map(record);
  return {
    achievements: read('player_achievements', 'player_achievement_values', 'internal_key', pAch),
    groups: read('player_groups', 'player_group_values', 'groupid', pGroup),
  };
}
function iconFile(db: DB, url?: string | null) {
  if (url == null) return null;
  const pos = url.lastIndexOf('/') + 1;
  const prefix = url.slice(0, pos),
    file = url.slice(pos);
  stmt(db, 'INSERT INTO icon_roots(prefix) VALUES (?) ON CONFLICT(prefix) DO NOTHING').run(prefix);
  const root = stmt(db, 'SELECT id FROM icon_roots WHERE prefix=?').get(prefix)!.id;
  stmt(db, 'INSERT INTO icon_files(root_id,filename) VALUES (?,?) ON CONFLICT(root_id,filename) DO NOTHING').run(
    root,
    file,
  );
  return stmt(db, 'SELECT id FROM icon_files WHERE root_id=? AND filename=?').get(root, file)!.id;
}
export function storeIcons(
  db: DB,
  def: number,
  snapshot: number,
  icons: Record<string, { icon_url: string | null; icon_gray_url: string | null }>,
) {
  const inserted = stmt(
    db,
    'INSERT INTO achievement_icon_checks VALUES (?,?) ON CONFLICT(definition_id) DO NOTHING',
  ).run(def, snapshot);
  if (!inserted.changes) return;
  for (const [name, urls] of Object.entries(icons)) {
    const key = stmt(
      db,
      'SELECT internal_key FROM defined_achievements WHERE definition_id=? AND internal_name=?',
    ).get(def, name);
    if (!key) throw new Error('Icon references an unknown achievement.');
    if (urls.icon_url !== null || urls.icon_gray_url !== null)
      stmt(db, 'INSERT INTO achievement_icons VALUES (?,?,?,?)').run(
        def,
        key.internal_key,
        iconFile(db, urls.icon_url),
        iconFile(db, urls.icon_gray_url),
      );
  }
}
export function storeRates(
  db: DB,
  snapshot: number,
  appid: number,
  observed: string,
  source: string,
  rates: Record<string, number> | null,
  reason: string | null,
) {
  if (stmt(db, 'SELECT 1 FROM achievement_global_rates WHERE snapshot_id=? AND appid=?').get(snapshot, appid))
    return;
  let rev: null | number = null;
  if (rates !== null) {
    const entries = Object.entries(rates).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const state = immutableSet(db, 'global_rate_sets', 'appid', appid, digest(entries));
    rev = state.revision;
    if (state.fresh)
      for (const [name, percent] of entries)
        stmt(db, 'INSERT INTO global_rate_values VALUES (?,?,?,?)').run(appid, rev, name, percent);
  }
  stmt(db, 'INSERT INTO achievement_global_rates VALUES (?,?,?,?,?,?)').run(
    snapshot,
    appid,
    observed,
    rev,
    reason,
    source,
  );
}
export function achievementRows(db: DB, snapshot: number, appid?: number): Row[] {
  const sql = `SELECT a.*,d.schema_hash,c.snapshot_id AS icon_snapshot,r.revision AS rates_revision,r.observed_at AS global_rates_observed_at
    FROM achievement_games a LEFT JOIN achievement_definitions d ON d.id=a.definition_id
    LEFT JOIN achievement_icon_checks c ON c.definition_id=a.definition_id AND c.snapshot_id<=a.snapshot_id
    LEFT JOIN achievement_global_rates r ON r.appid=a.appid AND r.snapshot_id=(
      SELECT snapshot_id FROM achievement_global_rates WHERE appid=a.appid AND snapshot_id<=a.snapshot_id AND revision IS NOT NULL ORDER BY snapshot_id DESC LIMIT 1)
    WHERE a.snapshot_id=?`;
  const records =
    appid === undefined
      ? stmt(db, sql + ' ORDER BY a.appid').all(snapshot)
      : stmt(db, sql + ' AND a.appid=?').all(snapshot, appid);
  return records.map((r) => {
    if (r.status !== 'ok') return r;
    const d = readDefinition(db, Number(r.definition_id), Number(r.schema_hash));
    const p = readPlayer(db, Number(r.definition_id), Number(r.revision));
    const icons =
      r.icon_snapshot === null
        ? []
        : stmt(
            db,
            `SELECT x.internal_name,b.prefix||f.filename AS icon_url,c.prefix||g.filename AS icon_gray_url
      FROM achievement_icons i JOIN defined_achievements x USING(definition_id,internal_key)
      LEFT JOIN icon_files f ON f.id=i.icon_id LEFT JOIN icon_roots b ON b.id=f.root_id
      LEFT JOIN icon_files g ON g.id=i.gray_id LEFT JOIN icon_roots c ON c.id=g.root_id WHERE i.definition_id=?`,
          ).all(r.definition_id);
    const rates =
      r.rates_revision === null
        ? []
        : stmt(db, 'SELECT api_name,percent FROM global_rate_values WHERE appid=? AND revision=?').all(
            r.appid,
            r.rates_revision,
          );
    return {
      ...r,
      achievements: d.achievements,
      groups: d.groups,
      user_achievements: p.achievements,
      user_groups: p.groups,
      icons: Object.fromEntries(
        icons.map((i) => [i.internal_name, { icon_url: i.icon_url, icon_gray_url: i.icon_gray_url }]),
      ),
      global_rates: Object.fromEntries(rates.map(({ api_name, percent }) => [api_name, percent])),
    };
  });
}
