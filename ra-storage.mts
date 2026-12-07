import { createHash } from 'node:crypto';
import { type DB, type Row } from './history.mts';

const statements = new WeakMap<DB, Map<string, ReturnType<DB['prepare']>>>();
function sql(db: DB, text: string) {
  let cache = statements.get(db);
  if (!cache) statements.set(db, (cache = new Map()));
  let statement = cache.get(text);
  if (!statement) cache.set(text, (statement = db.prepare(text)));
  return statement;
}
const fields = (s: string) => s.split(' ');
const profileFields = fields('username ulid hardcore_points casual_points retro_points');
const countFields = fields('total hidden mastered completed beaten_hardcore beaten_casual event site');
const progressFields = fields('total unlocked hardcore last_unlock_at highest_award award_at');
const achievementDef = fields('achievement_id title description points type');
const boardDef = fields('board_id title description format lower_is_better');
const boardEntry = fields('rank score formatted_score entry_updated_at');
const awardFields = fields('type data extra title console earned_at');
const activityFields = fields('total unlocked hardcore last_unlock_at last_played_at highest_award award_at');
export type Activity = {
  total: number | null; unlocked: number | null; hardcore: number | null; last_unlock_at: string | null;
  last_played_at: string | null; highest_award: string | null; award_at: string | null;
};
export type Triggers = { kind: string; earned_at: string }[];
export type Marker = Activity | Triggers | null;
export function activityOf(g: Row): Activity {
  return Object.fromEntries(activityFields.map(k => [k, g[k] ?? null])) as Activity;
}
const args = (r: Row, keys: string[]) => keys.map(k => r[k]);
const project = (r: Row, keys: string[]): Row => Object.fromEntries(keys.map(k => [k, r[k]]));
function insert(db: DB, table: string, keys: string[], values: any[]) {
  return Number(sql(db, `INSERT INTO ${table}(${keys}) VALUES(${keys.map(() => '?')})`).run(...values).lastInsertRowid);
}
function intern(db: DB, table: string, keys: string[], values: any[]) {
  // Called inside the observation's writer transaction. IS compares NULL safely;
  // changing a label creates a new immutable revision without rewriting older snapshots.
  const old = sql(db, `SELECT id FROM ${table} WHERE ${keys.map(k => k + ' IS ?').join(' AND ')}`).get(...values);
  return old ? Number(old.id) : insert(db, table, keys, values);
}
function gameVersion(db: DB, r: Row) {
  const consoleId = intern(db, 'console_versions', ['console_id','name'], [r.console_id,r.console]);
  return intern(db, 'game_versions', ['game_id','title','console_version'], [r.game_id,r.title,consoleId]);
}
const itemWriters = {
  progress(db: DB, r: Row) {
    return intern(db,'progress_states',['game_version',...progressFields],[gameVersion(db,r),...args(r,progressFields)]);
  },
  recent(db: DB,r: Row) {
    return intern(db,'recent_states',['game_version','last_played_at'],[gameVersion(db,r),r.last_played_at]);
  },
  wish: gameVersion,
  award(db: DB,r: Row) { return intern(db,'award_states',awardFields,args(r,awardFields)); },
  achievement(db: DB,r: Row) {
    const def = intern(db,'achievement_definitions',achievementDef,args(r,achievementDef));
    return intern(db,'achievement_states',['definition_id','unlocked_at','hardcore_at'],[def,r.unlocked_at,r.hardcore_at]);
  },
  board(db: DB,r: Row) {
    const def = intern(db,'board_definitions',boardDef,[r.board_id,r.title,r.description,r.format,Number(r.lower_is_better)]);
    return intern(db,'board_entries',['definition_id',...boardEntry],[def,...args(r,boardEntry)]);
  },
} as const;
type List = keyof typeof itemWriters;
function saveList(db: DB, kind: List, rows: Row[]) {
  const ids = rows.map(row => itemWriters[kind](db,row));
  const digest = createHash('sha256'), word = Buffer.allocUnsafe(8);
  for (const id of ids) { word.writeBigInt64BE(BigInt(id)); digest.update(word); }
  const key = digest.digest();
  const found = sql(db,`SELECT id FROM ${kind}_lists WHERE fingerprint=?`).get(key);
  if (found) {
    // A digest is an index, not proof of equality.
    const members = sql(db,`SELECT item_id FROM ${kind}_members WHERE list_id=? ORDER BY position`).all(found.id);
    if (members.length !== ids.length || members.some((m,i) => m.item_id !== ids[i]))
      throw Error('RetroAchievements list fingerprint collision');
    return Number(found.id);
  }
  const id = insert(db,kind+'_lists',['fingerprint'],[key]);
  const write = sql(db,`INSERT INTO ${kind}_members(list_id,position,item_id) VALUES (?,?,?)`);
  ids.forEach((item,pos) => write.run(id,pos,item));
  return id;
}

const gameCols = 'g.game_id,g.title,c.console_id,c.name AS console';
const gameJoin = ' JOIN console_versions c ON c.id=g.console_version';
const reads: Record<List,string> = {
  wish: `SELECT ${gameCols} FROM wish_members m JOIN game_versions g ON g.id=m.item_id${gameJoin}`,
  progress: `SELECT ${gameCols},${progressFields.map(k=>'p.'+k)} FROM progress_members m JOIN progress_states p ON p.id=m.item_id
    JOIN game_versions g ON g.id=p.game_version${gameJoin}`,
  recent: `SELECT ${gameCols},r.last_played_at FROM recent_members m JOIN recent_states r ON r.id=m.item_id
    JOIN game_versions g ON g.id=r.game_version${gameJoin}`,
  award: `SELECT ${awardFields.map(k=>'a.'+k)} FROM award_members m JOIN award_states a ON a.id=m.item_id`,
  achievement: `SELECT ${achievementDef.map(k=>'d.'+k)},s.unlocked_at,s.hardcore_at FROM achievement_members m
    JOIN achievement_states s ON s.id=m.item_id JOIN achievement_definitions d ON d.id=s.definition_id`,
  board: `SELECT ${boardDef.map(k=>'d.'+k)},${boardEntry.map(k=>'b.'+k)} FROM board_members m
    JOIN board_entries b ON b.id=m.item_id JOIN board_definitions d ON d.id=b.definition_id`,
};
function readList(db: DB, kind: List, id: number) {
  const rows = sql(db, reads[kind] + ' WHERE m.list_id=? ORDER BY m.position').all(id);
  return kind === 'board' ? rows.map(r => ({...r,lower_is_better:Boolean(r.lower_is_better)})) : rows.map(r=>({...r}));
}
const simpleLists = new Map<string,List>([['games','progress'],['recent','recent'],['want_to_play','wish']]);
const subtype = new Map(Object.entries({
  profile:'profile',site_rank:'rank',games:'progress',recent:'recent',want_to_play:'wish',
  awards:'award',game_detail:'detail',leaderboards:'board',
}));
function detail(db: DB, id: number, section: string): Row {
  const kind = subtype.get(section);
  if (!kind) throw Error('Unknown RetroAchievements section');
  const row = sql(db,`SELECT * FROM ${kind}_observations WHERE observation_id=?`).get(id);
  if (!row) throw Error('Incomplete RetroAchievements observation');
  return row;
}

// Caller atomically persists observation metadata, typed data and the snapshot's part.
export function saveContents(db: DB, oid: number, section: string, gid: number, data: any, marker: Marker) {
  if (!db.isTransaction) throw Error('RetroAchievements observation requires a transaction');
  const save = (kind: string, keys: string[], values: any[]) =>
    insert(db,kind+'_observations',['observation_id',...keys],[oid,...values]);
  if (marker !== null && section !== 'game_detail' && section !== 'leaderboards') throw Error('Unexpected observation marker');
  const list = simpleLists.get(section);
  if (list) { save(list,['list_id'],[saveList(db,list,data)]); return; }
  switch (section) {
    case 'profile': save('profile',profileFields,args(data,profileFields)); return;
    case 'site_rank':
      save('rank',['site_rank','total_ranked'],[data.site_rank,data.total_ranked]); return;
    case 'awards':
      save('award',['list_id',...countFields],[saveList(db,'award',data.items),...args(data,countFields)]); return;
    case 'game_detail':
      if (gid !== data.game_id || Array.isArray(marker)) throw Error('Invalid RetroAchievements game detail');
      save('detail',['list_id','title','parent_game_id','play_seconds'],
        [saveList(db,'achievement',data.achievements),data.title,data.parent_game_id,data.play_seconds]);
      if (marker !== null) insert(db,'detail_activity',['observation_id',...activityFields],[oid,...args(marker,activityFields)]);
      return;
    case 'leaderboards': {
      if (marker !== null && !Array.isArray(marker)) throw Error('Invalid RetroAchievements leaderboard triggers');
      const legacy = Array.isArray(data);
      const available = legacy ? (data.length ? true : null) : data.leaderboards_available;
      const items = legacy ? data : data.items;
      if ((!legacy && ![null,true,false].includes(available)) || (available === false && items.length))
        throw Error('Invalid RetroAchievements board presence');
      save('board',['list_id','leaderboards_available','legacy_array','triggers_known'],
        [saveList(db,'board',items),available === null ? null : Number(available),Number(legacy),Number(marker!==null)]);
      if (marker?.length) {
        const find = sql(db,`SELECT e.id FROM observations o JOIN snapshots s ON s.id=o.snapshot_id
          JOIN leaderboard_events e ON e.account=s.account AND e.game_id=o.game_id AND e.kind=? AND e.earned_at=?
          WHERE o.id=?`);
        for (const [pos,m] of marker.entries()) {
          const event = find.get(m.kind,m.earned_at,oid);
          if (!event) throw Error('Unrecognized RetroAchievements leaderboard event');
          insert(db,'board_triggers',['observation_id','position','event_id'],[oid,pos,event.id]);
        }
      }
      return;
    }
    default: throw Error('Unknown RetroAchievements section');
  }
}
export function readContents(db: DB, oid: number, section: string, gid: number): any {
  const r = detail(db,oid,section);
  const list = simpleLists.get(section);
  if (list) return readList(db,list,r.list_id);
  switch (section) {
    case 'profile': return project(r,profileFields);
    case 'site_rank': return {
      site_rank:r.site_rank,total_ranked:r.total_ranked,
      site_rank_percent:r.site_rank !== null && r.total_ranked > 0 ? 100*r.site_rank/r.total_ranked : null,
    };
    case 'awards': return {...project(r,countFields),items:readList(db,'award',r.list_id)};
    case 'game_detail': return {
      game_id:gid,title:r.title,parent_game_id:r.parent_game_id,play_seconds:r.play_seconds,
      achievements:readList(db,'achievement',r.list_id),
    };
    case 'leaderboards': {
      const items = readList(db,'board',r.list_id);
      return r.legacy_array ? items : {
        leaderboards_available:r.leaderboards_available === null ? null : Boolean(r.leaderboards_available),items,
      };
    }
    default: throw Error('Unknown RetroAchievements section');
  }
}
export function readMarker(db: DB, oid: number, section: string): Marker {
  if (section === 'game_detail') {
    const r = sql(db,`SELECT ${activityFields} FROM detail_activity WHERE observation_id=?`).get(oid);
    return r ? {...r} as Activity : null;
  }
  if (section === 'leaderboards') {
    const known = sql(db,'SELECT triggers_known FROM board_observations WHERE observation_id=?').get(oid);
    if (!known?.triggers_known) return null;
    return sql(db,`SELECT e.kind,e.earned_at FROM board_triggers t JOIN leaderboard_events e ON e.id=t.event_id
      WHERE t.observation_id=? ORDER BY t.position`).all(oid).map(e=>({kind:String(e.kind),earned_at:String(e.earned_at)}));
  }
  return null;
}
export function sameActivity(db: DB, oid: number, m: Activity) {
  return Boolean(sql(db,`SELECT 1 FROM detail_activity WHERE observation_id=? AND ${activityFields.map(k=>k+' IS ?').join(' AND ')}`).get(oid,...args(m,activityFields)));
}
export function confirmedNoBoards(db: DB, oid: number) {
  return sql(db,'SELECT leaderboards_available FROM board_observations WHERE observation_id=?').get(oid)?.leaderboards_available === 0;
}
