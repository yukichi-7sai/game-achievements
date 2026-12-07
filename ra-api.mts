import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { now, type DB } from './history.mts';

const n = z
  .union([z.int().nonnegative(), z.string().regex(/^\d+$/).transform(Number)])
  .pipe(z.int().nonnegative());
const id = n.pipe(z.int().positive());
const date = z
  .string()
  .min(1)
  .transform((s, ctx) => {
    const value = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(s) ? s.replace(' ', 'T') + 'Z' : s;
    if (!/(Z|[+-]\d\d:\d\d)$/i.test(value) || !Number.isFinite(Date.parse(value))) {
      ctx.addIssue({ code: 'custom', message: 'Invalid timestamp' });
      return z.NEVER;
    }
    return new Date(value).toISOString();
  });
const nullableDate = date.nullish().transform((s) => s ?? null);
export class RAError extends Error {}
export function reason(err: unknown) {
  if (err instanceof RAError) return err.message;
  if (err instanceof z.ZodError) return 'unexpected_response';
  throw err;
}
function complete(ok: unknown) {
  if (!ok) throw new RAError('incomplete_response');
}
const game = z
  .object({
    GameID: id,
    Title: z.string(),
    ConsoleID: id,
    ConsoleName: z.string(),
    MaxPossible: n,
    NumAwarded: n,
    NumAwardedHardcore: n,
    MostRecentAwardedDate: nullableDate,
    HighestAwardKind: z.string().nullable(),
    HighestAwardDate: nullableDate,
  })
  .transform((r) => ({
    game_id: r.GameID,
    title: r.Title,
    console_id: r.ConsoleID,
    console: r.ConsoleName,
    total: r.MaxPossible,
    unlocked: r.NumAwarded,
    hardcore: r.NumAwardedHardcore,
    last_unlock_at: r.MostRecentAwardedDate,
    highest_award: r.HighestAwardKind,
    award_at: r.HighestAwardDate,
  }));
const recent = z
  .object({ GameID: id, Title: z.string(), ConsoleID: id, ConsoleName: z.string(), LastPlayed: date })
  .transform((r) => ({
    game_id: r.GameID,
    title: r.Title,
    console_id: r.ConsoleID,
    console: r.ConsoleName,
    last_played_at: r.LastPlayed,
  }));
const want = z
  .object({ ID: id, Title: z.string(), ConsoleID: id, ConsoleName: z.string() })
  .transform((r) => ({ game_id: r.ID, title: r.Title, console_id: r.ConsoleID, console: r.ConsoleName }));
const award = z
  .object({
    AwardedAt: date,
    AwardType: z.string(),
    AwardData: n,
    AwardDataExtra: n.nullish(),
    Title: z.string(),
    ConsoleName: z.string().nullish(),
  })
  .transform((r) => ({
    type: r.AwardType,
    data: r.AwardData,
    extra: r.AwardDataExtra ?? null,
    title: r.Title,
    console: r.ConsoleName ?? null,
    earned_at: r.AwardedAt,
  }));
const achievement = z
  .object({
    ID: id,
    Title: z.string(),
    Description: z.string(),
    Points: n,
    Type: z.string().nullish(),
    DateEarned: nullableDate,
    DateEarnedHardcore: nullableDate,
  })
  .transform((a) => ({
    achievement_id: a.ID,
    title: a.Title,
    description: a.Description,
    points: a.Points,
    type: a.Type ?? null,
    unlocked_at: a.DateEarned,
    hardcore_at: a.DateEarnedHardcore,
  }));
const board = z
  .object({
    ID: id,
    Title: z.string(),
    Description: z.string(),
    Format: z.string(),
    RankAsc: z.boolean(),
    UserEntry: z.object({
      ULID: z.string().optional(),
      Score: z.int(),
      FormattedScore: z.string(),
      Rank: id,
      DateUpdated: date,
    }),
  })
  .transform((r) => ({
    board_id: r.ID,
    title: r.Title,
    description: r.Description,
    format: r.Format,
    lower_is_better: r.RankAsc,
    rank: r.UserEntry.Rank,
    score: r.UserEntry.Score,
    formatted_score: r.UserEntry.FormattedScore,
    entry_updated_at: r.UserEntry.DateUpdated,
    user_ulid: r.UserEntry.ULID,
  }));
const page = z.object({ Count: n, Total: n, Results: z.array(z.unknown()) });
export class RAApi {
  db: DB;
  user: string;
  private key: string;
  private stopped?: string;
  private faults = 0;
  constructor(db: DB, config: { username: string; key: string }) {
    this.db = db;
    this.user = config.username;
    this.key = config.key;
  }
  private async get(method: string, params: Record<string, number | string> = {}): Promise<unknown> {
    if (this.stopped) throw new RAError(this.stopped);
    const gate = this.db.prepare('SELECT * FROM request_state WHERE id=1').get()!;
    if (gate.retry_at && String(gate.retry_at) > now()) throw new RAError('rate_limited');
    if (gate.next_at) await delay(Math.max(0, Date.parse(String(gate.next_at)) - Date.now()));
    const url = new URL('https://retroachievements.org/API/API_' + method + '.php');
    url.searchParams.set('u', this.user);
    url.searchParams.set('y', this.key);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    try {
      let r: Response;
      try {
        r = await fetch(url, {
          redirect: 'error',
          signal: AbortSignal.timeout(25000),
          headers: { Accept: 'application/json' },
        });
      } catch {
        throw new RAError('network_or_timeout');
      }
      if (r.status === 429) {
        const header = r.headers.get('retry-after') ?? '';
        const until = /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header);
        const retry = new Date(
          Number.isFinite(until) && until > Date.now() ? Math.min(until, 253402300799000) : Date.now() + 86400000,
        ).toISOString();
        this.db.prepare('UPDATE request_state SET retry_at=? WHERE id=1').run(retry);
        this.stopped = 'rate_limited';
        throw new RAError(this.stopped);
      }
      if (!r.ok) {
        // The API explicitly returns 422 for these two successful empty cases.
        if (method === 'GetUserGameLeaderboards' && r.status === 422) {
          const body = await r.json().catch(() => null);
          if (
            Array.isArray(body) &&
            body.length === 1 &&
            ['User has no leaderboards on this game', 'Game has no leaderboards'].includes(body[0])
          )
            throw new RAError(body[0] === 'Game has no leaderboards' ? 'game_has_no_leaderboards' : 'user_has_no_leaderboard_entries');
        }
        if (r.status === 401 && method === 'GetUserProfile') this.stopped = 'http_401';
        throw new RAError('http_' + r.status);
      }
      this.faults = 0;
      try {
        return await r.json();
      } catch {
        throw new RAError('invalid_json');
      }
    } catch (err) {
      if (err instanceof RAError && /^(network_or_timeout|http_5)/.test(err.message) && ++this.faults >= 2)
        this.stopped = 'service_unavailable';
      throw err;
    } finally {
      this.db
        .prepare('UPDATE request_state SET next_at=? WHERE id=1')
        .run(new Date(Date.now() + 10000).toISOString());
    }
  }
  private async pages<T>(
    method: string,
    schema: z.ZodType<T>,
    key: (row: T) => number,
    params: Record<string, number> = {},
  ) {
    const all: T[] = [],
      seen = new Set<number>();
    let total: number | undefined;
    do {
      let raw;
      try {
        raw = await this.get(method, { ...params, c: 500, o: all.length });
      } catch (error) {
        if (all.length && error instanceof RAError && ['game_has_no_leaderboards','user_has_no_leaderboard_entries'].includes(error.message))
          throw new RAError('incomplete_response');
        throw error;
      }
      const p = page.parse(raw);
      complete(p.Count === p.Results.length && (total === undefined || total === p.Total));
      total = p.Total;
      for (const raw of p.Results) {
        const row = schema.parse(raw);
        complete(!seen.has(key(row)));
        seen.add(key(row));
        all.push(row);
      }
      complete(all.length <= total && (p.Count > 0 || all.length === total));
    } while (all.length < total);
    return all;
  }
  async profile() {
    const p = z
      .object({
        User: z.string(),
        ULID: z.string().regex(/^[A-Z0-9]{26}$/i),
        TotalPoints: n,
        TotalSoftcorePoints: n,
        TotalTruePoints: n,
      })
      .parse(await this.get('GetUserProfile'));
    return {
      username: p.User,
      ulid: p.ULID,
      hardcore_points: p.TotalPoints,
      casual_points: p.TotalSoftcorePoints,
      retro_points: p.TotalTruePoints,
    };
  }
  async siteRank() {
    const p = z
      .object({
        ULID: z.string().regex(/^[A-Z0-9]{26}$/i),
        Rank: id.nullable(),
        TotalRanked: n,
      })
      .parse(await this.get('GetUserSummary', { g: 0, a: 0 }));
    complete(p.ULID === this.user && (p.Rank === null || p.Rank <= p.TotalRanked));
    return {
      site_rank: p.Rank,
      total_ranked: p.TotalRanked,
      site_rank_percent: p.Rank !== null && p.TotalRanked > 0 ? 100 * p.Rank / p.TotalRanked : null,
    };
  }
  games() {
    return this.pages('GetUserCompletionProgress', game, (x) => x.game_id);
  }
  want() {
    return this.pages('GetUserWantToPlayList', want, (x) => x.game_id);
  }
  async recent() {
    const all: z.output<typeof recent>[] = [],
      seen = new Set<number>();
    for (;;) {
      const rows = z.array(recent).parse(await this.get('GetUserRecentlyPlayedGames', { c: 50, o: all.length }));
      complete(rows.length <= 50);
      for (const r of rows) {
        complete(!seen.has(r.game_id));
        seen.add(r.game_id);
        all.push(r);
      }
      if (rows.length < 50) return all;
    }
  }
  async awards() {
    const p = z
      .object({
        TotalAwardsCount: n,
        HiddenAwardsCount: n,
        VisibleUserAwards: z.array(award),
        MasteryAwardsCount: n,
        CompletionAwardsCount: n,
        BeatenHardcoreAwardsCount: n,
        BeatenSoftcoreAwardsCount: n,
        EventAwardsCount: n,
        SiteAwardsCount: n,
      })
      .parse(await this.get('GetUserAwards'));
    complete(p.VisibleUserAwards.length + p.HiddenAwardsCount === p.TotalAwardsCount);
    return {
      total: p.TotalAwardsCount,
      hidden: p.HiddenAwardsCount,
      mastered: p.MasteryAwardsCount,
      completed: p.CompletionAwardsCount,
      beaten_hardcore: p.BeatenHardcoreAwardsCount,
      beaten_casual: p.BeatenSoftcoreAwardsCount,
      event: p.EventAwardsCount,
      site: p.SiteAwardsCount,
      items: p.VisibleUserAwards,
    };
  }
  async detail(gameId: number) {
    const p = z
      .object({
        ID: id,
        Title: z.string(),
        ParentGameID: n.nullish(),
        UserTotalPlaytime: n.nullish(),
        NumAchievements: n,
        Achievements: z.union([z.record(z.string(), achievement), z.array(achievement)]),
      })
      .parse(await this.get('GetGameInfoAndUserProgress', { g: gameId }));
    const achievements = Object.values(p.Achievements);
    complete(
      p.ID === gameId &&
        achievements.length === p.NumAchievements &&
        new Set(achievements.map((x) => x.achievement_id)).size === achievements.length,
    );
    return {
      game_id: p.ID,
      title: p.Title,
      parent_game_id: p.ParentGameID ?? null,
      play_seconds: p.UserTotalPlaytime ?? null,
      achievements,
    };
  }
  async boards(gameId: number) {
    try {
      const rows = await this.pages('GetUserGameLeaderboards', board, (x) => x.board_id, { i: gameId });
      complete(rows.every((r) => !r.user_ulid || r.user_ulid === this.user));
      return { leaderboards_available: rows.length > 0 ? true : null, items: rows.map(({ user_ulid: _, ...r }) => r) };
    } catch (error) {
      if (error instanceof RAError && error.message === 'game_has_no_leaderboards')
        return { leaderboards_available: false, items: [] };
      if (error instanceof RAError && error.message === 'user_has_no_leaderboard_entries')
        return { leaderboards_available: true, items: [] };
      throw error;
    }
  }
}
