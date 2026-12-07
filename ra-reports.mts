import { targetDates, toMeta, type DB, type Row } from './history.mts';
import { leaderboardData, part, publishedRA, raSnapshot } from './ra-history.mts';

export const raSections = [
  'profile',
  'games',
  'achievements',
  'awards',
  'want_to_play',
  'leaderboards',
  'leaderboard_checks',
  'milestones',
] as const;
type Section = (typeof raSections)[number];
type Records = Map<string, Row>;
type View = ReturnType<typeof load>;
const order = (m: Records) => [...m.keys()].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
function load(db: DB, snap: Row, onlyGame?: number) {
  const rows = Object.fromEntries(raSections.map((s) => [s, new Map<string, Row>()])) as Record<Section, Records>;
  const health: Record<string, Row> = {};
  const available = (s: string) => {
    const p = part(db, snap.id, s);
    health[s] = {
      status: p?.status ?? 'unavailable',
      reason: p?.reason ?? null,
      observed_at: p?.observed_at ?? null,
    };
    return p?.status === 'fresh' ? p.data : null;
  };
  const profileBase = available('profile'),
    rank = available('site_rank'),
    profile = profileBase ? { ...profileBase, site_rank: rank?.site_rank ?? null, total_ranked: rank?.total_ranked ?? null, site_rank_percent: rank?.site_rank_percent ?? null, site_rank_observed_at: health.site_rank.observed_at } : null,
    wishlist = available('want_to_play'),
    awards = available('awards');
  const games = available('games'),
    recent = available('recent');
  if (profile && !onlyGame) rows.profile.set('profile', profile);
  const matches = (id: number) => onlyGame === undefined || onlyGame === id;
  for (const g of wishlist ?? []) if (matches(g.game_id)) rows.want_to_play.set(String(g.game_id), g);
  for (const a of awards?.items ?? []) {
    const gid = ['Mastery/Completion', 'Game Beaten'].includes(a.type) ? a.data : null;
    if (matches(gid))
      rows.awards.set(JSON.stringify([a.type, a.data, a.extra, a.earned_at]), { ...a, game_id: gid });
  }
  for (const g of [...(games ?? []), ...(recent ?? [])]) {
    if (matches(g.game_id)) {
      const k = String(g.game_id);
      rows.games.set(k, { ...rows.games.get(k), ...g });
    }
  }
  const scoped = onlyGame === undefined ? '' : ' AND game_id=?';
  const args = onlyGame === undefined ? [snap.id] : [snap.id, onlyGame];
  const parts = db
    .prepare('SELECT section,game_id FROM parts WHERE snapshot_id=? AND game_id>0' + scoped + ' ORDER BY game_id')
    .all(...args);
  const failedDetails: number[] = [],
    failedBoards: number[] = [];
  for (const ref of parts) {
    const gid = Number(ref.game_id),
      source = part(db, snap.id, String(ref.section), gid)!;
    const g = rows.games.get(String(gid));
    const name = g?.title ?? null;
    if (ref.section === 'game_detail') {
      if (source.status === 'unavailable') failedDetails.push(gid);
      if (g) {
        g.detail_status = source.status;
        g.detail_reason = source.reason;
        g.detail_observed_at = source.observed_at;
        g.play_seconds = source.status === 'unavailable' ? null : (source.data?.play_seconds ?? null);
        g.parent_game_id = source.data?.parent_game_id ?? null;
      }
      if (source.status === 'unavailable') continue;
      for (const a of source.data?.achievements ?? []) {
        rows.achievements.set(gid + '/' + a.achievement_id, {
          game_id: gid,
          game: name,
          ...a,
          observed_at: source.observed_at,
        });
      }
    } else if (ref.section === 'leaderboards') {
      if (source.status === 'unavailable') failedBoards.push(gid);
      const status =
        source.status === 'fresh'
          ? 'checked_this_snapshot'
          : source.status === 'unavailable'
            ? 'check_failed'
            : source.data === null
              ? 'never_checked'
              : 'last_known';
      const data = leaderboardData(source.data);
      const meta = {
        game_id: gid,
        game: name,
        check_status: status,
        check_reason: source.reason,
        observed_at: source.observed_at,
        source_snapshot_id: source.source_snapshot_id,
      };
      const events: Row[] = Array.isArray(source.marker) ? source.marker : [];
      let attempted: Row[] = [];
      if (source.status === 'fresh') attempted = events;
      else if (source.status === 'unavailable') {
        attempted = db
          .prepare(
            `SELECT e.kind,e.earned_at FROM leaderboard_events e
          LEFT JOIN observations o ON o.id=e.checked_observation WHERE e.account=? AND e.game_id=? AND e.first_snapshot<=?
          AND (o.snapshot_id IS NULL OR o.snapshot_id>?) ORDER BY e.earned_at,e.kind`,
          )
          .all(snap.account, gid, snap.id, snap.id);
      }
      rows.leaderboard_checks.set(String(gid), {
        ...meta,
        leaderboards_available: data.leaderboards_available,
        entries_at_last_check: data.items?.length ?? null,
        last_check_triggers: events,
        attempted_triggers: attempted,
      });
      for (const b of data.items ?? []) rows.leaderboards.set(gid + '/' + b.board_id, { ...meta, ...b });
    }
  }
  const events = db
    .prepare(
      `SELECT game_id,kind,earned_at,first_snapshot FROM leaderboard_events WHERE account=? AND first_snapshot<=?
    AND kind<>'baseline'` +
        scoped +
        ' ORDER BY earned_at DESC,game_id,kind',
    )
    .all(snap.account, snap.id, ...args.slice(1));
  for (const e of events)
    rows.milestones.set([e.game_id, e.kind, e.earned_at].join('/'), {
      ...e,
      game: rows.games.get(String(e.game_id))?.title ?? null,
    });
  const inputsOK = games !== null && recent !== null;
  const progressOK = games !== null;
  health.games = {
    status: inputsOK ? 'ok' : games !== null || recent !== null ? 'partial' : 'unavailable',
    progress: health.games,
    recent: health.recent,
  };
  health.achievements = {
    status: inputsOK && !failedDetails.length ? 'ok' : 'partial',
    failed_games: failedDetails,
  };
  health.leaderboards = {
    status: !failedBoards.length && progressOK && awards !== null ? 'ok' : 'partial',
    failed_games: failedBoards,
    scope: 'beaten games checked daily; confirmed no-leaderboard games are skipped until a milestone or monthly recheck; legacy observations retained',
  };
  health.leaderboard_checks = health.leaderboards;
  health.milestones = {
    status: progressOK && awards !== null ? 'ok' : 'partial',
    scope: 'ever observed awards; earned_at is the official date',
  };
  return {
    rows,
    health,
    profile,
    rank,
    awardTotals: awards ? Object.fromEntries(Object.entries(awards).filter(([key]) => key !== 'items')) : null,
    listedGames: games as Row[] | null,
    wantCount: wishlist?.length ?? null,
  };
}
function usable(v: View, s: Section) {
  return ['ok', 'fresh'].includes(v.health[s].status);
}
function boardSnapshot(v: View) {
  const checks = [...v.rows.leaderboard_checks.values()],
    boards = [...v.rows.leaderboards.values()];
  const milestones = checks.filter(
    (c) => c.attempted_triggers.length && !c.attempted_triggers.some((t: Row) => t.kind === 'baseline'),
  );
  return {
    milestone_check_count: milestones.length,
    milestone_results: milestones.slice(0, 10).map((c) => {
      const checked = c.check_status === 'checked_this_snapshot';
      return {
        game_id: c.game_id,
        game: c.game,
        triggers: c.attempted_triggers,
        status: c.check_status,
        reason: c.check_reason,
        leaderboards_available: checked ? c.leaderboards_available : null,
        ranked_entries: checked ? c.entries_at_last_check : null,
        observed_at: checked ? c.observed_at : null,
        best_entries: checked
          ? boards
              .filter((b) => b.game_id === c.game_id)
              .sort((a, b) => a.rank - b.rank)
              .slice(0, 3)
              .map((b) => ({
                board_id: b.board_id,
                title: b.title,
                rank: b.rank,
                formatted_score: b.formatted_score,
              }))
          : null,
      };
    }),
    checked_games: checks.filter((c) => c.check_status === 'checked_this_snapshot').length,
    games_with_no_leaderboards: checks.filter(c => c.leaderboards_available === false).length,
    games_with_leaderboards_but_no_entries: checks.filter(c => c.leaderboards_available === true && c.entries_at_last_check === 0).length,
    daily_checked_games: checks.filter(c => c.check_status === 'checked_this_snapshot' && c.check_reason === 'daily_beaten').length,
    games_with_failed_checks: checks.filter((c) => c.check_status === 'check_failed').length,
    not_beaten_games: checks.filter(c => c.check_reason === 'not_beaten').length,
    never_checked_games: checks.filter((c) => c.observed_at === null && c.check_reason !== 'not_beaten').length,
    entries_at_last_checks: checks.some((c) => c.observed_at) ? boards.length : null,
    first_places_at_last_checks: checks.some((c) => c.observed_at)
      ? boards.filter((b) => b.rank === 1).length
      : null,
    first_place_examples: boards
      .filter((b) => b.rank === 1)
      .slice(0, 5)
      .map((b) => ({
        game: b.game,
        title: b.title,
        formatted_score: b.formatted_score,
        check_status: b.check_status,
        observed_at: b.observed_at,
      })),
    scope: 'Only the stored check time establishes a rank. Other players may have moved since then.',
  };
}
function playtime(v: View) {
  const games = [...v.rows.games.values()];
  return usable(v, 'games') && games.every((g) => typeof g.play_seconds === 'number')
    ? games.reduce((n, g) => n + g.play_seconds, 0)
    : null;
}
function metrics(v: View) {
  const games = v.listedGames;
  return {
    profile: v.profile,
    site_rank: v.rank ? { ...v.rank, observed_at: v.health.site_rank.observed_at } : null,
    played_games: usable(v, 'games') ? v.rows.games.size : null,
    progress_games: games?.length ?? null,
    unique_unlocks: games?.reduce((n, g) => n + g.unlocked, 0) ?? null,
    hardcore_unlocks: games?.reduce((n, g) => n + g.hardcore, 0) ?? null,
    total_play_seconds: playtime(v),
    recently_played: [...v.rows.games.values()]
      .filter((g) => g.last_played_at)
      .sort((a, b) => b.last_played_at.localeCompare(a.last_played_at))
      .slice(0, 5)
      .map((g) => ({ game_id: g.game_id, title: g.title, console: g.console, last_played_at: g.last_played_at })),
    recent_milestones: [...v.rows.milestones.values()].slice(0, 5),
    want_to_play_count: v.wantCount,
    award_counts: v.awardTotals,
    leaderboards: boardSnapshot(v),
  };
}
const provenance = new Set([
  'observed_at',
  'site_rank_observed_at',
  'source_snapshot_id',
  'check_status',
  'check_reason',
  'detail_status',
  'detail_observed_at',
  'detail_reason',
  'first_snapshot',
  'last_check_triggers',
  'attempted_triggers',
]);
function comparable(row: Row) {
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(row)
        .filter(([k]) => !provenance.has(k))
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
  );
}
function between(at: string | null, old: Row, snap: Row) {
  return (
    at !== null && Date.parse(at) > Date.parse(old.finished_at) && Date.parse(at) <= Date.parse(snap.finished_at)
  );
}
function changes(s: Section, a: View, b: View, only = true) {
  const newer = a.rows[s],
    older = b.rows[s],
    out: Row[] = [];
  for (const key of order(new Map([...older, ...newer]))) {
    const after = newer.get(key) ?? null,
      before = older.get(key) ?? null;
    const change = !before
      ? 'added'
      : !after
        ? 'removed'
        : comparable(after) !== comparable(before)
          ? 'changed'
          : 'unchanged';
    if (only && change === 'unchanged') continue;
    if (s === 'leaderboards') {
      const gid = String(after?.game_id ?? before!.game_id),
        past = b.rows.leaderboard_checks.get(gid),
        latest = a.rows.leaderboard_checks.get(gid);
      out.push({
        key,
        change,
        before,
        after,
        previous_check_at: past?.observed_at ?? null,
        latest_check_at: latest?.observed_at ?? null,
        compared_two_checks: Boolean(
          past?.observed_at && latest?.observed_at && past.observed_at !== latest.observed_at,
        ),
      });
    } else out.push({ key, change, before, after });
  }
  return out;
}
function delta(a: View, b: View, snap: Row, old: Row) {
  const common = [...a.rows.games.values()].filter((g) => b.rows.games.has(String(g.game_id)));
  const time = common.flatMap((g) => {
    const prior = b.rows.games.get(String(g.game_id))!;
    return typeof g.play_seconds === 'number' && typeof prior.play_seconds === 'number'
      ? [{ game_id: g.game_id, title: g.title, seconds: g.play_seconds - prior.play_seconds }]
      : [];
  });
  const membership = (s: Section) => {
    if (!usable(a, s) || !usable(b, s)) return null;
    const aa = a.rows[s],
      bb = b.rows[s];
    return {
      added: [...aa.keys()].filter((k) => !bb.has(k)).length,
      removed: [...bb.keys()].filter((k) => !aa.has(k)).length,
      net: aa.size - bb.size,
    };
  };
  let unlocks: null | Row = null;
  if (usable(a, 'achievements') && usable(b, 'achievements')) {
    let unique = 0,
      hardcore = 0;
    const examples: Row[] = [];
    for (const [key, after] of a.rows.achievements) {
      const before = b.rows.achievements.get(key);
      const first = after.unlocked_at && !before?.unlocked_at && (before || between(after.unlocked_at, old, snap));
      const hc = after.hardcore_at && !before?.hardcore_at && (before || between(after.hardcore_at, old, snap));
      if (first) unique++;
      if (hc) hardcore++;
      if ((first || hc) && examples.length < 5)
        examples.push({
          game: after.game,
          title: after.title,
          new_unique: Boolean(first),
          new_hardcore: Boolean(hc),
        });
    }
    unlocks = { new_unique: unique, new_hardcore: hardcore, examples };
  }
  const awards =
    usable(a, 'milestones') && usable(b, 'milestones')
      ? [...a.rows.milestones]
          .filter(([k, r]) => !b.rows.milestones.has(k) && between(r.earned_at, old, snap))
          .map(([, r]) => r)
      : null;
  const boards =
    usable(a, 'leaderboards') && usable(b, 'leaderboards')
      ? changes('leaderboards', a, b).filter((c) => {
          const x = c.after ?? c.before;
          const earlier = b.rows.leaderboard_checks.get(String(x.game_id)),
            later = a.rows.leaderboard_checks.get(String(x.game_id));
          return earlier?.observed_at && later?.observed_at && earlier.observed_at !== later.observed_at;
        })
      : null;
  return {
    site_rank: typeof a.rank?.site_rank === 'number' && typeof b.rank?.site_rank === 'number' ? a.rank.site_rank - b.rank.site_rank : null,
    total_ranked: typeof a.rank?.total_ranked === 'number' && typeof b.rank?.total_ranked === 'number' ? a.rank.total_ranked - b.rank.total_ranked : null,
    site_rank_percent: typeof a.rank?.site_rank_percent === 'number' && typeof b.rank?.site_rank_percent === 'number' ? a.rank.site_rank_percent - b.rank.site_rank_percent : null,
    hardcore_points: a.profile && b.profile ? a.profile.hardcore_points - b.profile.hardcore_points : null,
    casual_points: a.profile && b.profile ? a.profile.casual_points - b.profile.casual_points : null,
    games: membership('games'),
    want_to_play: membership('want_to_play'),
    playtime:
      usable(a, 'games') && usable(b, 'games')
        ? {
            compared_games: time.length,
            unknown_common_games: common.length - time.length,
            positive_seconds:
              time.length === common.length ? time.reduce((n, t) => n + Math.max(0, t.seconds), 0) : null,
            top_played: time
              .filter((t) => t.seconds > 0)
              .sort((x, y) => y.seconds - x.seconds)
              .slice(0, 5),
          }
        : null,
    unlocks,
    new_milestone_count: awards?.length ?? null,
    new_milestone_examples: awards?.slice(0, 5) ?? null,
    leaderboard_changes_between_checks: boards?.length ?? null,
    leaderboard_examples: boards?.slice(0, 3) ?? null,
  };
}
export function raSummary(db: DB, account: string, q: { snapshot_id?: number; as_of?: string } = {}): Row {
  const latest = toMeta(
    db.prepare('SELECT * FROM snapshots WHERE account=? ORDER BY id DESC LIMIT 1').get(account),
  );
  if (q.snapshot_id && q.as_of) return { status: 'choose_snapshot_id_or_as_of' };
  const snap = raSnapshot(db, account, q.snapshot_id, q.as_of);
  if (!snap) return { status: 'no_matching_snapshot', latest_attempt: latest };
  const a = load(db, snap),
    periods: Record<string, Row> = {};
  for (const [period, day] of Object.entries(targetDates(snap.day_jst))) {
    const old = db
      .prepare(
        'SELECT * FROM snapshots WHERE account=? AND day_jst=? AND ' + publishedRA + ' ORDER BY id DESC LIMIT 1',
      )
      .get(account, day);
    periods[period] = {
      target_day_jst: day,
      available: Boolean(old),
      baseline: toMeta(old),
      reason: old ? null : 'no_published_snapshot_on_target_day',
      deltas: old ? delta(a, load(db, old), snap, old) : null,
    };
  }
  return {
    status: 'ok',
    snapshot_id: snap.id,
    snapshot: { ...toMeta(snap), kind: snap.kind },
    latest_attempt: latest,
    current: metrics(a),
    coverage: a.health,
    comparisons: periods,
  };
}
type Query = {
  section: Section;
  snapshot_id?: number;
  game_id?: number;
  compare_to?: number;
  changes_only?: boolean;
  limit?: number;
  cursor?: string;
};
export function raDetails(db: DB, account: string, query: Query): Row {
  let q = { ...query },
    offset = 0;
  if (q.cursor) {
    try {
      const c = JSON.parse(Buffer.from(q.cursor, 'base64url').toString());
      if (
        c.section !== q.section ||
        !Number.isSafeInteger(c.snapshot_id) ||
        c.snapshot_id < 1 ||
        !Number.isSafeInteger(c.offset) ||
        c.offset < 0 ||
        typeof c.changes_only !== 'boolean' ||
        ['game_id', 'compare_to'].some((k) => c[k] !== null && (!Number.isSafeInteger(c[k]) || c[k] < 1))
      )
        throw Error();
      for (const k of ['snapshot_id', 'game_id', 'compare_to', 'changes_only'] as const)
        if (q[k] !== undefined && q[k] !== c[k]) throw Error();
      q = {
        ...q,
        snapshot_id: c.snapshot_id,
        game_id: c.game_id ?? undefined,
        compare_to: c.compare_to ?? undefined,
        changes_only: c.changes_only,
      };
      offset = c.offset;
    } catch {
      return { status: 'invalid_cursor' };
    }
  }
  const snap = raSnapshot(db, account, q.snapshot_id);
  if (!snap) return { status: 'no_matching_snapshot' };
  const old = q.compare_to ? raSnapshot(db, account, q.compare_to) : null;
  if (q.compare_to && (!old || old.id >= snap.id)) return { status: 'invalid_compare_to' };
  if (q.changes_only && !old) return { status: 'compare_to_required' };
  const a = load(db, snap, q.game_id),
    s = q.section;
  const b = old ? load(db, old, q.game_id) : null;
  const meta = {
    snapshot_id: snap.id,
    snapshot: toMeta(snap),
    baseline: toMeta(old ?? undefined),
    section: s,
    coverage: a.health[s],
    baseline_coverage: b?.health[s] ?? null,
  };
  if (b && (!usable(a, s) || !usable(b, s)))
    return { ...meta, status: 'comparison_unavailable', items: null, next_cursor: null };
  if (a.health[s].status === 'unavailable')
    return { ...meta, status: 'unavailable', items: null, next_cursor: null };
  const all = b ? changes(s, a, b, q.changes_only ?? true) : order(a.rows[s]).map((k) => a.rows[s].get(k)!);
  const next = offset + (q.limit ?? 25);
  const nextCursor =
    next < all.length
      ? Buffer.from(
          JSON.stringify({
            section: s,
            snapshot_id: snap.id,
            game_id: q.game_id ?? null,
            compare_to: q.compare_to ?? null,
            changes_only: q.changes_only ?? Boolean(b),
            offset: next,
          }),
        ).toString('base64url')
      : null;
  return {
    ...meta,
    status: usable(a, s) ? 'ok' : 'partial',
    total: all.length,
    items: all.slice(offset, next),
    next_cursor: nextCursor,
  };
}
