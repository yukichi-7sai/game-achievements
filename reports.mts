import { artworkFields, items, published, targetDates, toMeta, type DB, type Row } from './history.mts';

export const detailSections = [
  'level',
  'games',
  'wishlist',
  'badges',
  'cards',
  'achievements',
  'achievement_games',
  'sets',
  'completions',
] as const;
export type Detail = (typeof detailSections)[number];
type Entities = Map<string, Row>;
type View = { rows: Record<Detail, Entities>; health: Record<string, Row>; apps: Map<number, Row> };
const stamp = (s?: number) => (s ? new Date(s * 1000).toISOString() : null);
const percent = (n: number, d: number) => (d ? Math.round((10000 * n) / d) / 100 : null);
const round = (n: number) => Math.round(n * 100) / 100;
const publicGroup = (g: Row) => g.ispublic !== false && !g.developeronly;
const keyFor = (app: number, id: string | number) => app + '/' + id;
function allApps(db: DB, id: number, appid?: number): Row[] {
  const sql = `
    SELECT a.*,d.schema_hash,d.achievements,d.groups_json,i.icons,
           r.percentages AS global_rates,r.observed_at AS global_rates_observed_at
      FROM achievement_games a LEFT JOIN achievement_definitions d ON d.id=a.definition_id
      LEFT JOIN achievement_icons i ON i.definition_id=a.definition_id AND i.snapshot_id<=a.snapshot_id
      LEFT JOIN achievement_global_rates r ON r.appid=a.appid AND r.snapshot_id=(
        SELECT MAX(snapshot_id) FROM achievement_global_rates
         WHERE appid=a.appid AND snapshot_id<=a.snapshot_id AND percentages IS NOT NULL
      )
     WHERE a.snapshot_id=?`;
  return appid === undefined ? db.prepare(sql).all(id) : db.prepare(sql + ' AND a.appid=?').all(id, appid);
}
function decodeGame(row: Row) {
  const defs: Row[] = JSON.parse(row.achievements ?? '[]'),
    groups: Row[] = JSON.parse(row.groups_json ?? '[]');
  const progress: Map<number, Row> = new Map(
    JSON.parse(row.user_achievements ?? '[]').map((a: Row) => [a.internal_key, a]),
  );
  const groupProgress: Map<number, Row> = new Map(
    JSON.parse(row.user_groups ?? '[]').map((g: Row) => [g.groupid, g]),
  );
  const visible = new Set(groups.filter(publicGroup).map((g) => g.groupid));
  const icons: Record<string, Row> = JSON.parse(row.icons ?? '{}');
  const rates: Record<string, number> = JSON.parse(row.global_rates ?? '{}');
  const achievements = defs
    .filter((a) => !groups.length || visible.has(a.groupid))
    .map((a) => {
      const p = progress.get(a.internal_key);
      const icon = Object.hasOwn(icons, a.internal_name) ? icons[a.internal_name] : null;
      const rate = Object.hasOwn(rates, a.internal_name) ? rates[a.internal_name] : null;
      return {
        appid: row.appid,
        api_name: a.internal_name,
        name: a.localized_name || a.internal_name,
        description: a.localized_desc ?? null,
        group_id: a.groupid,
        archived: a.archived,
        hidden: a.hidden ?? null,
        unlocked: p?.unlocked ?? false,
        unlocked_at: stamp(p?.unlock_time),
        global_unlock_percent: rate,
        global_unlock_observed_at: rate === null ? null : row.global_rates_observed_at,
        icon_url: icon?.icon_url ?? null,
        icon_gray_url: icon?.icon_gray_url ?? null,
        progress: p?.progress_float ?? p?.progress_int ?? null,
      };
    });
  const members = new Map<number, typeof achievements>();
  for (const a of achievements) {
    const bucket = members.get(a.group_id);
    if (bucket) bucket.push(a);
    else members.set(a.group_id, [a]);
  }
  const sets = groups.filter(publicGroup).map((g) => {
    const p = groupProgress.get(g.groupid),
      groupMembers = members.get(g.groupid) ?? [];
    const active = groupMembers.filter((a) => !a.archived);
    const unlocked = active.filter((a) => a.unlocked).length;
    return {
      appid: row.appid,
      group_id: g.groupid,
      name: g.localized_name || null,
      dlc_appid: g.dlcappid || null,
      archived: g.archived ?? null,
      active_achievements: active.length,
      active_unlocked: unlocked,
      active_percent: percent(unlocked, active.length),
      steam_total_achievements: g.total_achievements ?? null,
      steam_completion_achievements: g.completion_achievements ?? null,
      steam_completed_achievements: p?.completed_achievements ?? null,
      steam_achievable: p?.is_achievable ?? null,
      steam_completed: p?.is_completed ?? null,
      steam_completed_at: stamp(p?.time_completed),
    };
  });
  const active = achievements.filter((a) => !a.archived);
  const unlocked = active.filter((a) => a.unlocked).length;
  const info = {
    appid: row.appid,
    status: row.status,
    reason: row.reason,
    definition_hash: row.schema_hash,
    total: achievements.length,
    unlocked: achievements.filter((a) => a.unlocked).length,
    active_total: active.length,
    active_unlocked: unlocked,
    active_percent: percent(unlocked, active.length),
    computed_all_unlocked: active.length > 0 && unlocked === active.length,
  };
  return { achievements, sets, info };
}
export function* completionFacts(db: DB, id: number) {
  for (const row of allApps(db, id)) {
    if (row.status !== 'ok') continue;
    const { sets, info } = decodeGame(row);
    if (info.computed_all_unlocked)
      yield { appid: row.appid, kind: 'game', group_id: -1, observed_at: row.observed_at };
    for (const set of sets)
      if (set.steam_completed)
        yield { appid: row.appid, kind: 'set', group_id: set.group_id, observed_at: row.observed_at };
  }
}
function view(db: DB, snapshot: Row, appid?: number): View {
  const rows = Object.fromEntries(detailSections.map((s) => [s, new Map<string, Row>()])) as Record<
    Detail,
    Entities
  >;
  const health: Record<string, Row> = {};
  for (const h of db
    .prepare(
      'SELECT section,status,reason,expected,received,observed_at FROM capture_sections WHERE snapshot_id=?',
    )
    .all(snapshot.id))
    health[String(h.section)] = h;
  const catalog = new Map(items(db, snapshot.id, 'catalog', appid).map((r) => [r.appid, r]));
  const library = new Map(items(db, snapshot.id, 'games', appid).map((r) => [r.appid, r]));
  const title = (id: number) => library.get(id)?.name ?? catalog.get(id)?.name ?? null;
  for (const section of ['level', 'games', 'wishlist', 'badges', 'cards'] as const) {
    for (const source of section === 'games' ? library.values() : items(db, snapshot.id, section, appid)) {
      const { snapshot_id: _, ...row } = source;
      if (section === 'games' || section === 'wishlist') {
        const meta = catalog.get(row.appid);
        row.name = row.name ?? title(row.appid);
        row.franchises = meta ? JSON.parse(meta.franchises) : null;
        row.tags = meta ? JSON.parse(meta.tags) : null;
        row.catalog_checked_at = meta?.checked_at ?? null;
        for (const [, field] of artworkFields) row[field] = meta?.[field] ?? null;
        if (section === 'games') {
          row.community_stats = Boolean(row.community_stats);
          row.playtime_total_minutes = row.minutes;
          row.achievement_total = null;
          row.achievement_unlocked = null;
        }
      } else if (section === 'cards' || section === 'badges') {
        row.game_name = title(row.appid);
        if (section === 'cards') row.foil = Boolean(row.foil);
      }
      rows[section].set(String(row.badge_key ?? row.card_key ?? row.appid ?? 'profile'), row);
    }
  }
  const firstSql = 'SELECT * FROM first_completions WHERE steamid=? AND observed_at<=?';
  const firstRows = appid === undefined
    ? db.prepare(firstSql).all(snapshot.steamid, snapshot.finished_at)
    : db.prepare(firstSql + ' AND appid=?').all(snapshot.steamid, snapshot.finished_at, appid);
  const first = new Map(
    firstRows.map((f) => [[f.kind, f.appid, f.group_id].join('/'), f.observed_at]),
  );
  const apps = new Map<number, Row>();
  const setAchievementCounts = (appid: number, total: number | null, unlocked: number | null) => {
    const game = rows.games.get(String(appid));
    if (game) {
      game.achievement_total = total;
      game.achievement_unlocked = unlocked;
    }
  };
  for (const row of allApps(db, snapshot.id, appid)) {
    apps.set(row.appid, row);
    if (row.status !== 'ok') {
      const count = row.status === 'no_schema' ? 0 : null;
      setAchievementCounts(row.appid, count, count);
      rows.achievement_games.set(String(row.appid), {
        appid: row.appid,
        name: title(row.appid),
        status: row.status,
        reason: row.reason,
        total: count,
        unlocked: count,
        computed_all_unlocked: null,
      });
      continue;
    }
    const { achievements, sets, info } = decodeGame(row);
    setAchievementCounts(row.appid, info.total, info.unlocked);
    const game_name = title(row.appid);
    const game = {
      ...info,
      name: game_name,
      first_observed_completed_at: first.get('game/' + row.appid + '/-1') ?? null,
    };
    rows.achievement_games.set(String(row.appid), game);
    if (game.computed_all_unlocked)
      rows.completions.set('game/' + row.appid, { ...game, kind: 'game', source: 'computed_active_achievements' });
    for (const a of achievements) rows.achievements.set(keyFor(row.appid, a.api_name), { ...a, game_name });
    for (const set of sets) {
      const key = keyFor(row.appid, set.group_id);
      const item = { ...set, game_name, first_observed_completed_at: first.get('set/' + key) ?? null };
      rows.sets.set(key, item);
      if (set.steam_completed)
        rows.completions.set('set/' + key, { ...item, kind: 'set', source: 'steam_user_group' });
    }
  }
  return { rows, health, apps };
}
function conditions(v: View, detail: Detail, appid?: number): Row {
  const section = detail === 'achievement_games' ? 'achievements' : detail;
  if (section === 'completions') {
    const a = conditions(v, 'achievements', appid),
      b = conditions(v, 'sets', appid);
    return {
      status:
        a.status === 'ok' && b.status === 'ok'
          ? 'ok'
          : a.status === 'unavailable' && b.status === 'unavailable'
            ? 'unavailable'
            : 'partial',
      reason: a.reason ?? b.reason,
      achievements: a,
      sets: b,
    };
  }
  if (appid !== undefined && (section === 'achievements' || section === 'sets')) {
    const game = v.apps.get(appid);
    if (game) {
      const ok = game.status !== 'unavailable' && !(section === 'sets' && game.reason === 'set_state_missing');
      return { status: ok ? 'ok' : 'unavailable', reason: ok ? null : game.reason, observed_at: game.observed_at };
    }
    if (v.rows.games.has(String(appid))) return { status: 'unavailable', reason: 'game_not_captured' };
    if (v.health.games?.status === 'ok') return { status: 'ok', reason: null, app_in_library: false };
  }
  return v.health[section] ?? {
    status: 'unavailable', reason: section === 'cards' ? 'collection_disabled' : 'section_not_captured',
  };
}
const sum = (rows: Row[], field: string) => rows.reduce((n, r) => n + r[field], 0);
function histogram(values: number[]) {
  const result: Record<string, number> = {};
  for (const n of values) result[n] = (result[n] ?? 0) + 1;
  return result;
}
function current(v: View) {
  const list = (s: Detail) => [...v.rows[s].values()];
  const games = list('games'),
    badges = list('badges'),
    cards = list('cards'),
    sets = list('sets');
  const stats = list('achievement_games').filter((g) => g.status === 'ok');
  const rated = stats.filter((g) => g.active_unlocked > 0 && g.active_total > 0);
  const cardCounts = (list: Row[]) => ({ types: list.length, quantity: sum(list, 'quantity') });
  function metric(section: Detail, value: Row) {
    const source = conditions(v, section);
    return {
      status: source.status,
      reason: source.reason,
      expected: source.expected ?? null,
      received: source.received ?? null,
      value: source.status === 'ok' ? value : null,
      observed_subset: source.status === 'partial' ? value : null,
    };
  }
  return {
    level: metric('level', list('level')[0] ?? {}),
    games: metric('games', {
      count: games.length,
      played: games.filter((g) => g.minutes > 0).length,
      total_minutes: sum(games, 'minutes'),
    }),
    wishlist: metric('wishlist', { count: v.rows.wishlist.size }),
    badges: metric('badges', { count: badges.length, by_level: histogram(badges.map((b) => b.level)) }),
    cards: metric('cards', {
      ...cardCounts(cards),
      normal: cardCounts(cards.filter((c) => !c.foil)),
      foil: cardCounts(cards.filter((c) => c.foil)),
    }),
    achievements: metric('achievements', {
      unlocked: sum(stats, 'unlocked'),
      games_with_definitions: stats.length,
      average_percent: rated.length
        ? round((100 * rated.reduce((n, r) => n + r.active_unlocked / r.active_total, 0)) / rated.length)
        : null,
      average_game_count: rated.length,
      computed_complete_games: stats.filter((r) => r.computed_all_unlocked).length,
    }),
    sets: metric('sets', {
      count: sets.length,
      steam_complete_sets: sets.filter((s) => s.steam_completed === true).length,
    }),
  };
}
function overlap(after: Entities, before: Entities) {
  const added = [...after.keys()].filter((k) => !before.has(k)),
    removed = [...before.keys()].filter((k) => !after.has(k));
  const common = [...after.keys()]
    .filter((k) => before.has(k))
    .map((k) => ({ after: after.get(k)!, before: before.get(k)! }));
  return { added, removed, common };
}
function membership(a: Entities, b: Entities) {
  const { added, removed } = overlap(a, b);
  return { added: added.length, removed: removed.length, net: a.size - b.size };
}
function observedAchievementChanges(after: Entities, before: Entities) {
  const comparedGames = new Set<number>(), affectedGames = new Set<number>();
  let compared = 0, unlocked = 0;
  for (const [key, achievement] of after) {
    const prior = before.get(key);
    if (!prior) continue;
    compared++;
    comparedGames.add(achievement.appid);
    if (prior.unlocked === false && achievement.unlocked === true) {
      unlocked++;
      affectedGames.add(achievement.appid);
    }
  }
  return {
    compared_games: comparedGames.size,
    compared_achievements: compared,
    newly_unlocked: unlocked,
    affected_games: affectedGames.size,
  };
}
function compare(a: View, b: View, ac: ReturnType<typeof current>, bc: ReturnType<typeof current>) {
  function delta(s: keyof typeof ac, calc: (newer: Row, older: Row) => Row) {
    const x = ac[s],
      y = bc[s];
    return x.value !== null && y.value !== null
      ? { status: 'compared', value: calc(x.value, y.value) }
      : { status: 'unavailable', value: null, current_reason: x.reason, baseline_reason: y.reason };
  }
  const list = (s: Detail) => overlap(a.rows[s], b.rows[s]);
  const observed = observedAchievementChanges(a.rows.achievements, b.rows.achievements);
  const coverageStatuses = [ac.achievements.status, bc.achievements.status];
  const partialComparison = coverageStatuses.includes('partial') && !coverageStatuses.includes('unavailable');
  return {
    level: delta('level', (x, y) => ({ level: x.level - y.level, xp: x.xp - y.xp })),
    games: delta('games', (x, y) => {
      const d = list('games'),
        changed = d.common.map((p) => ({
          appid: p.after.appid,
          name: p.after.name,
          minutes: p.after.minutes - p.before.minutes,
        }));
      const increased = changed.filter((g) => g.minutes > 0);
      return {
        ...membership(a.rows.games, b.rows.games),
        played_count_change: x.played - y.played,
        compared_games: d.common.length,
        unmatched_games: d.added.length + d.removed.length,
        playtime_increase_minutes: sum(increased, 'minutes'),
        counter_decreases: changed.filter((g) => g.minutes < 0).length,
        top_played: increased.sort((p, q) => q.minutes - p.minutes || p.appid - q.appid).slice(0, 5),
      };
    }),
    wishlist: delta('wishlist', () => ({
      ...membership(a.rows.wishlist, b.rows.wishlist),
      priority_changed: list('wishlist').common.filter(
        (p) => p.before.priority !== null && p.after.priority !== null && p.before.priority !== p.after.priority,
      ).length,
    })),
    badges: delta('badges', () => ({
      ...membership(a.rows.badges, b.rows.badges),
      level_ups: list('badges').common.filter((p) => p.after.level > p.before.level).length,
    })),
    cards: delta('cards', (x, y) => ({
      ...membership(a.rows.cards, b.rows.cards),
      quantity_change: x.quantity - y.quantity,
      normal_quantity_change: x.normal.quantity - y.normal.quantity,
      foil_quantity_change: x.foil.quantity - y.foil.quantity,
      normal_type_change: x.normal.types - y.normal.types,
      foil_type_change: x.foil.types - y.foil.types,
    })),
    achievements: {
      ...delta('achievements', (x, y) => {
        const complete = list('achievement_games').common.filter(
          (p) =>
            p.before.status === 'ok' &&
            p.before.computed_all_unlocked === false &&
            p.after.computed_all_unlocked === true,
        );
        return {
          newly_unlocked: observed.newly_unlocked,
          affected_games: observed.affected_games,
          average_change_points:
            x.average_percent === null || y.average_percent === null
              ? null
              : round(x.average_percent - y.average_percent),
          average_game_count_change: x.average_game_count - y.average_game_count,
          complete_game_count_change: x.computed_complete_games - y.computed_complete_games,
          newly_completed_games: complete.length,
          examples: complete.slice(0, 5).map((p) => ({ appid: p.after.appid, name: p.after.name })),
        };
      }),
      observed_subset: partialComparison && observed.compared_achievements > 0 ? observed : null,
    },
    sets: delta('sets', (x, y) => {
      const complete = list('sets').common.filter(
        (p) => p.before.steam_completed === false && p.after.steam_completed === true,
      );
      return {
        complete_set_count_change: x.steam_complete_sets - y.steam_complete_sets,
        newly_completed_sets: complete.length,
        examples: complete
          .slice(0, 5)
          .map((p) => ({
            appid: p.after.appid,
            group_id: p.after.group_id,
            game_name: p.after.game_name,
            name: p.after.name,
          })),
      };
    }),
  };
}
const methods = {
  playtime:
    'Positive lifetime-minute increases for games observed at both endpoints. New appearances and decreases are separate.',
  achievements:
    'Owned library, public non-developer groups. New unlocks require the same achievement observed locked then unlocked. For partial comparisons, observed_subset counts only achievements observed at both endpoints.',
  average:
    'Local unweighted mean of active (non-archived) achievement ratios in games with at least one active unlock. Changes are percentage points.',
  complete_game:
    'Local all-active-achievements calculation, including visible DLC. Complete sets use the Steam user-group flag, independently of achievement totals.',
};
export function summary(db: DB, account: string, options: { snapshot_id?: number; as_of?: string } = {}) {
  const latest = toMeta(
    db.prepare('SELECT * FROM snapshots WHERE steamid=? ORDER BY id DESC LIMIT 1').get(account),
  );
  const snap = options.as_of
    ? db
        .prepare(
          "SELECT * FROM snapshots WHERE steamid=? AND finished_at<=? AND status IN ('complete','partial') ORDER BY finished_at DESC,id DESC LIMIT 1",
        )
        .get(account, new Date(options.as_of).toISOString())
    : published(db, account, options.snapshot_id);
  if (!snap) return { status: 'no_matching_snapshot', snapshot: null, latest_attempt: latest };
  const a = view(db, snap),
    values = current(a),
    meta = toMeta(snap);
  const periods: Record<string, Row> = {};
  for (const [name, day] of Object.entries(targetDates(snap.day_jst))) {
    const other = db
      .prepare("SELECT * FROM snapshots WHERE steamid=? AND day_jst=? AND status IN ('complete','partial')")
      .get(account, day);
    const baseline = toMeta(other);
    const b = other ? view(db, other) : null;
    const attempt =
      !other &&
      db
        .prepare('SELECT status FROM snapshots WHERE steamid=? AND day_jst=? ORDER BY id DESC LIMIT 1')
        .get(account, day);
    periods[name] = {
      target_day_jst: day,
      available: Boolean(other),
      current: meta,
      baseline,
      reason: other ? null : attempt ? 'capture_' + attempt.status : 'no_snapshot_on_target_day',
      deltas: b ? compare(a, b, values, current(b)) : null,
    };
  }
  return {
    status: 'ok',
    snapshot_id: snap.id,
    snapshot: meta,
    latest_attempt: latest,
    current: values,
    catalog_coverage: a.health.catalog,
    comparisons: periods,
    methods,
  };
}

type Query = {
  section: Detail;
  snapshot_id?: number;
  compare_to?: number;
  changes_only?: boolean;
  appid?: number;
  limit?: number;
  cursor?: string;
};
const fieldsIgnored = new Set([
  'catalog_checked_at', 'game_name', 'first_observed_completed_at',
  'global_unlock_percent', 'global_unlock_observed_at', 'icon_url', 'icon_gray_url',
  ...artworkFields.map(([, field]) => field),
]);
function isChanged(a: Row, b: Row, section: Detail) {
  if (section === 'wishlist') return a.priority !== b.priority || a.added_at !== b.added_at;
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].some(
    (k) => !fieldsIgnored.has(k) && JSON.stringify(a[k]) !== JSON.stringify(b[k]),
  );
}
type DetailResult = {
  status: string;
  reason?: string;
  section?: Detail;
  snapshot_id?: number;
  snapshot?: ReturnType<typeof toMeta>;
  baseline?: ReturnType<typeof toMeta>;
  coverage?: Row;
  baseline_coverage?: Row;
  total?: number;
  items?: Row[] | null;
  next_cursor?: string | null;
};
export function details(db: DB, account: string, q: Query): DetailResult {
  let offset = 0;
  if (q.cursor) {
    try {
      const c = JSON.parse(Buffer.from(q.cursor, 'base64url').toString());
      if (
        c.section !== q.section ||
        !Number.isSafeInteger(c.snapshot_id) ||
        c.snapshot_id <= 0 ||
        !Number.isSafeInteger(c.offset) ||
        c.offset < 0 ||
        (c.compare_to !== null && (!Number.isSafeInteger(c.compare_to) || c.compare_to <= 0)) ||
        (c.appid !== null && (!Number.isSafeInteger(c.appid) || c.appid <= 0)) ||
        typeof c.changes_only !== 'boolean'
      )
        throw new Error();
      for (const key of ['snapshot_id', 'compare_to', 'appid', 'changes_only'] as const)
        if (q[key] !== undefined && q[key] !== c[key]) throw new Error();
      q = {
        ...q,
        snapshot_id: c.snapshot_id,
        compare_to: c.compare_to ?? undefined,
        appid: c.appid ?? undefined,
        changes_only: c.changes_only,
      };
      offset = c.offset;
    } catch {
      return { status: 'invalid_cursor' };
    }
  }
  const snap = published(db, account, q.snapshot_id);
  if (!snap) return { status: 'no_matching_snapshot' };
  const baseline = q.compare_to === undefined ? undefined : published(db, account, q.compare_to);
  if (q.compare_to !== undefined && (!baseline || baseline.day_jst >= snap.day_jst))
    return { status: 'invalid_compare_to', reason: 'choose_an_earlier_published_snapshot' };
  if (q.changes_only && !baseline) return { status: 'compare_to_required' };
  const a = view(db, snap, q.appid),
    health = conditions(a, q.section, q.appid),
    aa = a.rows[q.section];
  const meta = {
    section: q.section,
    snapshot_id: snap.id,
    snapshot: toMeta(snap),
    baseline: toMeta(baseline),
    coverage: health,
  };
  let entries: Row[] = [];
  if (baseline) {
    const b = view(db, baseline, q.appid),
      earlier = conditions(b, q.section, q.appid),
      bb = b.rows[q.section];
    if (health.status !== 'ok' || earlier.status !== 'ok')
      return {
        ...meta,
        status: 'comparison_unavailable',
        baseline_coverage: earlier,
        items: null,
        next_cursor: null,
      };
    const only = q.changes_only ?? true;
    for (const key of [...new Set([...aa.keys(), ...bb.keys()])].sort()) {
      const after = aa.get(key) ?? null,
        before = bb.get(key) ?? null;
      const change = !before
        ? 'added'
        : !after
          ? 'removed'
          : isChanged(after, before, q.section)
            ? 'changed'
            : 'unchanged';
      if (only && change === 'unchanged') continue;
      const row: Row = { key, change, before, after };
      if (q.section === 'games') row.delta_minutes = after && before ? after.minutes - before.minutes : null;
      if (q.section === 'achievements') row.new_unlock = before?.unlocked === false && after?.unlocked === true;
      entries.push(row);
    }
  } else {
    if (health.status === 'unavailable') return { ...meta, status: 'unavailable', items: null, next_cursor: null };
    entries = [...aa.keys()].sort().map((k) => aa.get(k)!);
  }
  const size = q.limit ?? 25,
    next = offset + size;
  const cursor =
    next < entries.length
      ? Buffer.from(
          JSON.stringify({
            section: q.section,
            snapshot_id: snap.id,
            compare_to: q.compare_to ?? null,
            appid: q.appid ?? null,
            changes_only: q.changes_only ?? Boolean(baseline),
            offset: next,
          }),
        ).toString('base64url')
      : null;
  return {
    ...meta,
    status: health.status === 'partial' ? 'partial' : 'ok',
    total: entries.length,
    items: entries.slice(offset, next),
    next_cursor: cursor,
  };
}
