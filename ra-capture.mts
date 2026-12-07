import { pathToFileURL } from 'node:url';
import { dayJST, ensureDataDirectories, now, toMeta, transaction, type DB, type Row } from './history.mts';
import { withCollectorLock } from './capture.mts';
import { RAApi, RAError, reason } from './ra-api.mts';
import {
  findAccount,
  leaderboardData,
  observe,
  openRA,
  part,
  priorObservation,
  raConfig,
  raHistoryPath,
  raLockPath,
  raSnapshot,
  reference,
} from './ra-history.mts';

type Source = Pick<RAApi, 'user' | 'profile' | 'siteRank' | 'games' | 'recent' | 'awards' | 'want' | 'detail' | 'boards'>;
type RunKind = 'baseline' | 'daily';
const awardKinds = new Set(['beaten-softcore', 'beaten-hardcore', 'completed', 'mastered']);
function awardKind(a: Row) {
  if (a.type === 'Game Beaten') return a.extra === 1 ? 'beaten-hardcore' : 'beaten-softcore';
  if (a.type === 'Mastery/Completion') return a.extra === 1 ? 'mastered' : 'completed';
  return null;
}
function existing(db: DB, account: string, day: string, kind: RunKind): Row | undefined {
  return db
    .prepare(
      "SELECT * FROM snapshots WHERE account=? AND day_jst=? AND kind=? AND status IN ('running','complete','partial') ORDER BY id DESC LIMIT 1",
    )
    .get(account, day, kind);
}
export async function collectRA(db: DB, api: Source, alias: string, kind: RunKind = 'daily', started = now()) {
  const day = dayJST(started);
  let account = findAccount(db, alias);
  let profile: Awaited<ReturnType<Source['profile']>> | undefined;
  if (!account) {
    profile = await api.profile();
    account = profile.ulid;
    db.prepare('INSERT INTO accounts VALUES (?,?)').run(alias, account);
  }
  api.user = account;
  const previous = raSnapshot(db, account);
  const old = existing(db, account, day, kind);
  if (old && old.status !== 'running') return toMeta(old);
  if (kind === 'baseline' && previous && !old) return toMeta(previous);
  transaction(db, () => {
    const abandoned = "SELECT id FROM snapshots WHERE status='running' AND (day_jst<>? OR account<>? OR kind<>?)";
    db.prepare(
      'UPDATE leaderboard_events SET checked_observation=NULL WHERE checked_observation IN (SELECT id FROM observations WHERE snapshot_id IN (' +
        abandoned +
        '))',
    ).run(day, account!, kind);
    db.prepare("UPDATE snapshots SET status='interrupted',finished_at=? WHERE id IN (" + abandoned + ')').run(
      started,
      day,
      account!,
      kind,
    );
  });
  const id = old
    ? Number(old.id)
    : Number(
        db
          .prepare("INSERT INTO snapshots(account,day_jst,kind,started_at,status) VALUES (?,?,?,?,'running')")
          .run(account, day, kind, started).lastInsertRowid,
      );
  const prior = (section: string, gid = 0) => priorObservation(db, id, account!, section, gid);
  async function record(
    section: string,
    gid: number,
    get: () => Promise<unknown>,
    marker: string | null = null,
    why: string | null = null,
    onSaved?: (oid: number) => void,
  ) {
    if (part(db, id, section, gid)) return;
    let data;
    try {
      data = await get();
    } catch (error) {
      reference(db, id, section, gid, 'unavailable', reason(error), prior(section, gid)?.id ?? null);
      return;
    }
    transaction(db, () => {
      const oid = observe(db, id, section, gid, data, marker, why);
      onSaved?.(oid);
    });
  }
  await record('profile', 0, async () => {
    const p = profile ?? (await api.profile());
    if (p.ulid !== account) throw new RAError('profile_identity_mismatch');
    return p;
  });
  await record('games', 0, () => api.games());
  await record('recent', 0, () => api.recent());
  await record('awards', 0, () => api.awards());
  await record('want_to_play', 0, () => api.want());
  const games = part(db, id, 'games')!,
    recent = part(db, id, 'recent')!,
    awards = part(db, id, 'awards')!;
  const observedGames: Row[] = games.status === 'fresh' ? games.data : [];
  const played: Row[] = recent.status === 'fresh' ? recent.data : [];
  const roster = new Map<number, Row>();
  for (const g of [...observedGames, ...played]) roster.set(g.game_id, { ...roster.get(g.game_id), ...g });
  const queue = db.prepare(
    'INSERT OR IGNORE INTO leaderboard_events(account,game_id,kind,earned_at,first_snapshot) VALUES (?,?,?,?,?)',
  );
  transaction(db, () => {
    for (const g of observedGames) {
      if (awardKinds.has(g.highest_award) && g.award_at)
        queue.run(account!, g.game_id, g.highest_award, g.award_at, id);
    }
    if (awards.status === 'fresh')
      for (const a of awards.data.items) {
        const type = awardKind(a);
        if (type) queue.run(account!, a.data, type, a.earned_at, id);
      }
  });
  const eligible = new Set<number>(observedGames.filter(g => awardKinds.has(g.highest_award)).map(g=>Number(g.game_id)));
  for (const row of db.prepare("SELECT DISTINCT game_id FROM leaderboard_events WHERE account=? AND kind<>'baseline'").all(account))
    eligible.add(Number(row.game_id));
  const pendingDetails = new Set(db.prepare("SELECT DISTINCT game_id FROM leaderboard_events WHERE account=? AND kind<>'baseline' AND checked_observation IS NULL").all(account).map(r=>Number(r.game_id)));
  const observedRoster = new Set(roster.keys());
  for (const gid of eligible)
    if (!roster.has(gid)) roster.set(gid, { game_id: gid });
  for (const [gid, g] of roster) {
    const saved = prior('game_detail', gid);
    const marker = JSON.stringify([
      g.total ?? null,
      g.unlocked ?? null,
      g.hardcore ?? null,
      g.last_unlock_at ?? null,
      g.last_played_at ?? null,
      g.highest_award ?? null,
      g.award_at ?? null,
    ]);
    if (!part(db, id, 'game_detail', gid) && (observedRoster.has(gid) || pendingDetails.has(gid))) {
      if (saved && saved.marker === marker && Date.parse(started) - Date.parse(saved.observed_at) < 30 * 86400000)
        reference(db, id, 'game_detail', gid, 'cached', 'activity_unchanged', saved.id);
      else await record('game_detail', gid, () => api.detail(gid), marker);
    }
    if (part(db, id, 'leaderboards', gid)) continue;
    const savedBoard = prior('leaderboards', gid);
    const savedData = leaderboardData(savedBoard ? JSON.parse(savedBoard.payload) : null);
    if (!eligible.has(gid)) {
      reference(db, id, 'leaderboards', gid, 'cached', 'not_beaten', savedBoard?.id ?? null);
      continue;
    }
    const pending = db
      .prepare("SELECT kind,earned_at FROM leaderboard_events WHERE account=? AND game_id=? AND kind<>'baseline' AND checked_observation IS NULL ORDER BY earned_at,kind")
      .all(account, gid);
    // A game confirmed to have no boards is skipped, with a monthly recheck
    // or a new completion milestone so newly created boards are discoverable.
    const noBoardsFresh = savedData.leaderboards_available === false && savedBoard &&
      Date.parse(started) - Date.parse(savedBoard.observed_at) < 30 * 86400000;
    if (!pending.length && noBoardsFresh) {
      reference(db, id, 'leaderboards', gid, 'cached', 'game_has_no_leaderboards', savedBoard.id);
      continue;
    }
    await record('leaderboards', gid, () => api.boards(gid), JSON.stringify(pending),
      pending.length ? 'milestone' : 'daily_beaten', (oid) => {
        db.prepare("UPDATE leaderboard_events SET checked_observation=? WHERE account=? AND game_id=? AND kind<>'baseline' AND checked_observation IS NULL").run(oid, account!, gid);
      });
  }
  // A temporarily missing roster (or a removed title) does not erase the last measured rank.
  db.prepare(
    `INSERT OR IGNORE INTO parts(snapshot_id,section,game_id,status,reason,observation_id)
    SELECT ?, 'leaderboards', o.game_id,'cached','not_in_observed_roster',MAX(o.id)
    FROM observations o JOIN snapshots s ON o.snapshot_id=s.id WHERE o.section='leaderboards' AND s.account=?
    AND s.id<? AND s.status IN ('complete','partial') GROUP BY o.game_id`,
  ).run(id, account, id);
  // Global rank is a distinct daily observation; its failure must not discard profile progress.
  await record('site_rank', 0, () => api.siteRank());
  const states = db.prepare('SELECT section,status FROM parts WHERE snapshot_id=?').all(id);
  const status = states.every((s) => s.status !== 'unavailable')
    ? 'complete'
    : states.some((s) => s.status === 'fresh')
      ? 'partial'
      : 'failed';
  db.prepare('UPDATE snapshots SET status=?,finished_at=? WHERE id=?').run(status, now(), id);
  return toMeta(db.prepare('SELECT * FROM snapshots WHERE id=?').get(id));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  if (process.argv.includes('--scheduled') && (new Date().getUTCHours() + 9) % 24 < 6) {
    console.log('Waiting for 06:00 JST.');
    process.exit(0);
  }
  try {
    const config = raConfig();
    if (!config) throw new RAError('not_configured');
    ensureDataDirectories(raLockPath, raHistoryPath);
    const result = await withCollectorLock(raLockPath, async () => {
      const db = openRA(raHistoryPath);
      try {
        return await collectRA(
          db,
          new RAApi(db, config),
          config.username,
          process.argv.includes('--baseline') ? 'baseline' : 'daily',
        );
      } finally {
        db.close();
      }
    });
    console.log(JSON.stringify(result));
    if (result?.status === 'failed') process.exitCode = 1;
  } catch (error) {
    // Never log the authenticated URL or raw upstream response.
    console.error(error instanceof RAError ? error.message : 'collector_failed');
    process.exitCode = 1;
  }
}
