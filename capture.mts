import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  backDate,
  configCategories,
  coverage,
  dayJST,
  healthy,
  historyPath,
  ensureDataDirectories,
  items,
  lockPath,
  mark,
  missing,
  now,
  openHistory,
  putCatalog,
  putRows,
  steamConfig,
  toMeta,
  transaction,
  type DB,
  type Row,
  type TableSection,
} from './history.mts';
import {
  achievementIcon,
  failure,
  matchProgress,
  parseBadges,
  parseDefinitions,
  parseLevel,
  parseProgress,
  Steam,
  SteamError,
} from './steam.mts';
import { completionFacts } from './reports.mts';

function sectionDone(db: DB, id: number, section: string) {
  return Boolean(db.prepare('SELECT 1 FROM capture_sections WHERE snapshot_id=? AND section=?').get(id, section));
}
async function captureSection(db: DB, id: number, section: TableSection, fetchRows: () => Promise<Row[]>) {
  if (sectionDone(db, id, section)) return;
  try {
    const rows = await fetchRows();
    transaction(db, () => {
      putRows(db, id, section, rows);
      mark(db, id, section, healthy(rows.length));
    });
  } catch (error) {
    mark(db, id, section, missing(failure(error)));
  }
}
async function captureBadges(db: DB, id: number, steam: Steam) {
  if (sectionDone(db, id, 'level') && sectionDone(db, id, 'badges')) return;
  let raw: unknown, reason: string | undefined;
  try {
    raw = await steam.badges();
  } catch (error) {
    reason = failure(error);
  }
  for (const section of ['level', 'badges'] as const) {
    await captureSection(db, id, section, async () => {
      if (reason) throw new SteamError(reason);
      return section === 'level' ? parseLevel(raw) : parseBadges(raw);
    });
  }
}

async function captureCatalog(db: DB, id: number, steam: Steam) {
  if (sectionDone(db, id, 'catalog')) return;
  const ids = [
    ...new Set([...items(db, id, 'games'), ...items(db, id, 'wishlist')].map((row) => Number(row.appid))),
  ];
  const hasLists = db
    .prepare(
      "SELECT 1 FROM capture_sections WHERE snapshot_id=? AND section IN ('games','wishlist') AND status='ok'",
    )
    .get(id);
  if (!hasLists) {
    mark(db, id, 'catalog', missing('lists_unavailable'));
    return;
  }
  const cache = db.prepare(
    'SELECT * FROM catalog_details WHERE appid=? ORDER BY checked_at DESC,snapshot_id DESC LIMIT 1',
  );
  const catalog = new Map<number, Row>(),
    previous = new Map<number, Row>(),
    todo: number[] = [];
  const cutoff = backDate(now(), 30);
  for (const appid of ids) {
    const old = cache.get(appid);
    if (old) {
      const { snapshot_id: _, ...row } = old;
      previous.set(appid, row);
      if (String(row.checked_at) >= cutoff) catalog.set(appid, row);
    }
    if (!catalog.get(appid)?.artwork_checked) todo.push(appid);
  }
  let tags = new Map<number, string>(),
    reason: string | null = null;
  if (todo.length) {
    try {
      tags = await steam.tagNames();
    } catch (error) {
      reason = failure(error);
    }
  }
  for (let start = 0; start < todo.length; start += 40) {
    try {
      for (const row of await steam.catalog(todo.slice(start, start + 40), tags)) {
        const old = previous.get(row.appid);
        catalog.set(row.appid, {
          ...row,
          logo_url: old?.logo_url ?? null,
          logo_checked_at: old?.logo_checked_at ?? null,
        });
      }
    } catch (error) {
      reason = failure(error);
    }
  }
  for (const row of catalog.values()) {
    if (row.logo_checked_at && row.logo_checked_at >= cutoff) continue;
    try {
      row.logo_url = await steam.logo(row.appid);
      row.logo_checked_at = now();
    } catch (error) {
      const logoFailure = failure(error);
      if (['rate_limited', 'service_unavailable', 'http_401', 'http_403'].includes(logoFailure)) break;
    }
  }
  transaction(db, () => {
    putCatalog(db, id, [...catalog.values()]);
    mark(db, id, 'catalog', coverage(ids.length, catalog.size, reason ?? 'store_metadata_unavailable'));
  });
}

async function collectGame(db: DB, id: number, steam: Steam, game: Row) {
  const appid = game.appid;
  const previous = db.prepare('SELECT 1 FROM achievement_definitions WHERE appid=? LIMIT 1').get(appid);
  const definitions = async () => {
    try {
      return parseDefinitions(
        await steam.api('IPlayerService/GetGameAchievements', { appid, language: 'japanese' }),
      );
    } catch (error) {
      if (error instanceof SteamError && error.message === 'no_match') return null;
      throw error;
    }
  };
  let defs = previous ? undefined : await definitions();
  if (defs === null || (defs && !defs.achievements.length && !defs.groups.length)) return null;
  const raw = await steam.api('IPlayerService/GetUserAchievements', { steamid: steam.account, appid });
  // A removed game schema can leave an empty progress envelope. Make one explicit schema check.
  if (previous && raw.schema_hash === undefined) {
    defs = await definitions();
    if (defs === null || (!defs.achievements.length && !defs.groups.length)) return null;
  }
  const user = parseProgress(raw);
  const old = db
    .prepare('SELECT * FROM achievement_definitions WHERE appid=? AND schema_hash=?')
    .get(appid, String(user.schema_hash));
  if (old) {
    const stored = {
      schema_hash: user.schema_hash,
      achievements: JSON.parse(String(old.achievements)),
      groups: JSON.parse(String(old.groups_json)),
    };
    if (!db.prepare('SELECT 1 FROM achievement_icons WHERE definition_id=?').get(old.id) && !defs) {
      try {
        defs = await definitions();
      } catch (error) {
        failure(error); // Optional artwork must not block reading known progress.
      }
    }
    if (defs?.schema_hash !== user.schema_hash) defs = undefined;
    matchProgress(stored, user);
    if (defs) recordDefinitionMetadata(db, id, appid, Number(old.id), defs);
    defs = stored;
  } else if (defs === undefined || defs?.schema_hash !== user.schema_hash) {
    defs = await definitions();
  }
  if (!defs) throw new SteamError('definition_changed_during_capture');
  matchProgress(defs, user);
  let definitionId = old?.id;
  if (definitionId === undefined) {
    definitionId = db
      .prepare('INSERT INTO achievement_definitions(appid,schema_hash,achievements,groups_json) VALUES (?,?,?,?)')
      .run(
        appid,
        String(defs.schema_hash),
        JSON.stringify(defs.achievements.map(({ icon, icon_gray, player_percent_unlocked, ...base }) => base)),
        JSON.stringify(defs.groups),
      ).lastInsertRowid;
    recordDefinitionMetadata(db, id, appid, Number(definitionId), defs);
  }
  const groupIds = new Set(user.groups.map((g) => g.groupid));
  const setsKnown =
    defs.groups.length > 0 &&
    defs.groups.filter((g) => g.ispublic !== false && !g.developeronly).every((g) => groupIds.has(g.groupid));
  return { definitionId, user, setsKnown };
}

function recordDefinitionMetadata(
  db: DB, id: number, appid: number, definitionId: number, defs: ReturnType<typeof parseDefinitions>,
) {
  const icons: Record<string, { icon_url: string | null; icon_gray_url: string | null }> = Object.create(null);
  const percentages: Record<string, number> = Object.create(null);
  for (const achievement of defs.achievements) {
    const name = achievement.internal_name;
    const icon_url = achievementIcon(appid, achievement.icon);
    const icon_gray_url = achievementIcon(appid, achievement.icon_gray);
    if (icon_url || icon_gray_url) icons[name] = { icon_url, icon_gray_url };
    if (achievement.player_percent_unlocked !== undefined) percentages[name] = achievement.player_percent_unlocked;
  }
  transaction(db, () => {
    db.prepare('INSERT OR IGNORE INTO achievement_icons VALUES (?,?,?)').run(
      definitionId, id, JSON.stringify(icons),
    );
    if (Object.keys(percentages).length)
      db.prepare("INSERT OR IGNORE INTO achievement_global_rates VALUES (?,?,?,?,NULL,'definitions')").run(
        id, appid, now(), JSON.stringify(percentages),
      );
  });
}

async function captureAchievements(db: DB, id: number, steam: Steam) {
  if (sectionDone(db, id, 'achievements') && sectionDone(db, id, 'sets')) return;
  const libraryState = db
    .prepare("SELECT status FROM capture_sections WHERE snapshot_id=? AND section='games'")
    .get(id);
  if (libraryState?.status !== 'ok') {
    for (const section of ['achievements', 'sets'] as const) mark(db, id, section, missing('library_unavailable'));
    return;
  }
  // Per-game checkpoints keep a long capture resumable without repeating successful requests.
  const games = items(db, id, 'games').sort((a, b) => b.minutes - a.minutes || a.appid - b.appid);
  const exists = db.prepare('SELECT 1 FROM achievement_games WHERE snapshot_id=? AND appid=?');
  const insert = db.prepare('INSERT INTO achievement_games VALUES (?,?,?,?,?,?,?,?)');
  for (const game of games) {
    if (exists.get(id, game.appid)) continue;
    try {
      const data = await collectGame(db, id, steam, game);
      insert.run(
        id,
        game.appid,
        data ? 'ok' : 'no_schema',
        data && !data.setsKnown ? 'set_state_missing' : null,
        data?.definitionId ?? null,
        data ? JSON.stringify(data.user.achievements) : null,
        data ? JSON.stringify(data.user.groups) : null,
        now(),
      );
    } catch (error) {
      insert.run(id, game.appid, 'unavailable', failure(error), null, null, null, now());
    }
  }
  const states = db.prepare('SELECT status,reason FROM achievement_games WHERE snapshot_id=?').all(id);
  for (const section of ['achievements', 'sets'] as const) {
    const failed = states.filter(
      (row) => row.status === 'unavailable' || (section === 'sets' && row.reason === 'set_state_missing'),
    );
    const reasons = [...new Set(failed.map((x) => x.reason))].join(',') || null;
    mark(db, id, section, coverage(games.length, states.length - failed.length, reasons));
  }
}

async function refreshGlobalRates(db: DB, id: number, steam: Steam, snapshot: Row) {
  const previous = db.prepare(
    "SELECT finished_at FROM snapshots WHERE steamid=? AND id<? AND status IN ('complete','partial') ORDER BY id DESC LIMIT 1",
  ).get(snapshot.steamid, id);
  const since = Math.floor(Date.parse(String(previous?.finished_at ?? backDate(snapshot.started_at, 1))) / 1000);
  const games = db.prepare(
    `SELECT a.appid, a.user_achievements, g.minutes, g.playtime_2weeks_minutes, r.observed_at, r.reason
       FROM achievement_games a JOIN games g USING(snapshot_id,appid)
       LEFT JOIN achievement_global_rates r ON r.appid=a.appid AND r.snapshot_id=(
         SELECT MAX(snapshot_id) FROM achievement_global_rates WHERE appid=a.appid AND snapshot_id<=a.snapshot_id
       )
      WHERE a.snapshot_id=? AND a.status='ok' AND (r.snapshot_id IS NULL OR r.snapshot_id<a.snapshot_id)`,
  ).all(id);
  const eligible = games.map((row) => ({
    ...row,
    newUnlock: JSON.parse(String(row.user_achievements)).some(
      (achievement: Row) => achievement.unlocked && achievement.unlock_time >= since,
    ),
  })).filter((row) => !row.observed_at ||
    String(row.observed_at) <= backDate(snapshot.started_at, row.reason ? 3 : row.newUnlock ? 7 : 30),
  );
  eligible.sort((a, b) =>
    Number(b.newUnlock) - Number(a.newUnlock) ||
    Number(b.playtime_2weeks_minutes ?? 0) - Number(a.playtime_2weeks_minutes ?? 0) ||
    String(a.observed_at ?? '').localeCompare(String(b.observed_at ?? '')) ||
    Number(b.minutes) - Number(a.minutes) || Number(a.appid) - Number(b.appid),
  );
  const remaining = 12 - Number(db.prepare(
    "SELECT COUNT(*) AS count FROM achievement_global_rates WHERE snapshot_id=? AND source='global_api'",
  ).get(id)!.count);
  const save = db.prepare(
    "INSERT INTO achievement_global_rates(snapshot_id,appid,observed_at,percentages,reason,source) VALUES (?,?,?,?,?,'global_api')",
  );
  for (const row of eligible.slice(0, Math.max(remaining, 0))) {
    try {
      const rates = await steam.globalAchievementRates(Number(row.appid));
      save.run(id, row.appid, now(), JSON.stringify(rates), null);
    } catch (error) {
      const reason = failure(error);
      save.run(id, row.appid, now(), null, reason);
      if (['rate_limited', 'service_unavailable', 'http_401', 'http_403'].includes(reason)) break;
    }
  }
}

export async function collect(db: DB, steam: Steam, started = now()) {
  const account = steam.account,
    day = dayJST(started);
  // The caller holds the local SQLite process lock. Only a previous crashed or interrupted run can remain running.
  const snapshot = transaction(db, () => {
    db.prepare(
      "UPDATE snapshots SET status='interrupted',finished_at=? WHERE status='running' AND (day_jst<>? OR steamid<>?)",
    ).run(started, day, account);
    const old = db
      .prepare(
        "SELECT * FROM snapshots WHERE steamid=? AND day_jst=? AND status IN ('running','partial','complete')",
      )
      .get(account, day);
    if (old) return old;
    const id = db
      .prepare("INSERT INTO snapshots(steamid,day_jst,started_at,status) VALUES (?,?,?,'running')")
      .run(account, day, started).lastInsertRowid;
    return db.prepare('SELECT * FROM snapshots WHERE id=?').get(id)!;
  });
  if (snapshot.status !== 'running') return toMeta(snapshot);
  const id = Number(snapshot.id);
  await captureSection(db, id, 'games', () => steam.games());
  await captureBadges(db, id, steam);
  await captureSection(db, id, 'wishlist', () => steam.wishlist());
  await captureCatalog(db, id, steam);
  await captureAchievements(db, id, steam);
  await refreshGlobalRates(db, id, steam, snapshot);
  const outcomes = db.prepare('SELECT section,status FROM capture_sections WHERE snapshot_id=?').all(id);
  const sections = outcomes.filter((x) => configCategories.some((section) => section === x.section));
  if (sections.length !== configCategories.length) throw new Error('Capture lacks section outcomes.');
  const status = sections.every((x) => x.status === 'ok')
    ? 'complete'
    : sections.some((x) => x.section !== 'catalog' && x.status !== 'unavailable')
      ? 'partial'
      : 'failed';
  transaction(db, () => {
    const save = db.prepare('INSERT OR IGNORE INTO first_completions VALUES (?,?,?,?,?)');
    for (const fact of completionFacts(db, id))
      save.run(account, fact.appid, fact.kind, fact.group_id, fact.observed_at);
    db.prepare('UPDATE snapshots SET status=?,finished_at=? WHERE id=?').run(status, now(), id);
  });
  return toMeta(db.prepare('SELECT * FROM snapshots WHERE id=?').get(id));
}

export async function withCollectorLock<T>(file: string, work: () => Promise<T>) {
  const lock = new DatabaseSync(file, { timeout: 0 });
  try {
    try {
      lock.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if ((error as { errcode?: number }).errcode === 5) return { status: 'already_running' };
      throw error;
    }
    return await work();
  } finally {
    lock.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  // RunAtLoad catches up after a login. Before the scheduled time, wait for the calendar trigger.
  if (process.argv.includes('--scheduled') && (new Date().getUTCHours() + 9) % 24 < 6) {
    console.log('Waiting for 06:00 JST.');
    process.exit(0);
  }
  ensureDataDirectories(lockPath, historyPath);
  const result = await withCollectorLock(lockPath, async () => {
    const db = openHistory(historyPath, false, true);
    try {
      return await collect(db, new Steam(db, steamConfig()));
    } finally {
      db.close();
    }
  });
  console.log(JSON.stringify(result));
  if (result?.status === 'failed') process.exitCode = 1;
}
