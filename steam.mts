import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { now, type DB, type Row } from './history.mts';

const apiHost = 'api.steampowered.com';
const artworkHost = 'shared.fastly.steamstatic.com';
const artworkOrigin = 'https://' + artworkHost;
const count = z.int().nonnegative(),
  id = z.int().positive();
const unix = (n?: number) => (n ? new Date(n * 1000).toISOString() : null);
function artworkUrl(appid: number, format?: string, filename?: string) {
  const prefix = `steam/apps/${appid}/`;
  if (!format?.startsWith(prefix) || !filename || !/^(?:[a-f0-9]+\/)?[a-z0-9_-]+\.(?:jpe?g|png|webp)$/i.test(filename))
    return null;
  const template = format.slice(prefix.length);
  if (!/^\$\{FILENAME\}(?:\?t=\d+)?$/.test(template)) return null;
  return `${artworkOrigin}/store_item_assets/${prefix}${template.replace('${FILENAME}', filename)}`;
}
export function achievementIcon(appid: number, filename?: string) {
  return filename && /^[a-f0-9]{40}\.(?:jpg|png|webp)$/i.test(filename)
    ? `${artworkOrigin}/community_assets/images/apps/${appid}/${filename}`
    : null;
}
const unlockPercent = z.union([z.number(), z.string().regex(/^\d+(?:\.\d+)?$/).transform(Number)])
  .pipe(z.number().min(0).max(100));
export class SteamError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'SteamError';
  }
}
export function failure(error: unknown): string {
  if (error instanceof SteamError) return error.message;
  if (error instanceof z.ZodError) return 'unexpected_response';
  throw error; // A storage/programming error must not be published as missing Steam data.
}
function requireComplete(condition: unknown) {
  if (!condition) throw new SteamError('incomplete_response');
}
function unique<T>(values: T[]) {
  requireComplete(new Set(values).size === values.length);
}
export function resumeTime(header: string | null, millis = Date.now()) {
  const parsed = header && /^\d+$/.test(header) ? millis + Number(header) * 1000 : Date.parse(header ?? '');
  return new Date(
    Number.isFinite(parsed) && parsed > millis ? Math.min(parsed, 253402300799000) : millis + 86400000,
  ).toISOString();
}
export class Steam {
  db: DB;
  account: string;
  private key: string;
  private stopped = new Map<string, string>();
  private failures = new Map<string, number>();
  constructor(db: DB, config: { steamid: string; key: string }) {
    this.db = db;
    this.account = config.steamid;
    this.key = config.key;
  }
  async request(url: URL, authenticated = true, method: 'GET' | 'HEAD' = 'GET') {
    const host = url.hostname;
    const artwork = method === 'HEAD';
    if (url.protocol !== 'https:' || host !== (artwork ? artworkHost : apiHost))
      throw new Error('Unexpected Steam endpoint');
    const stop = this.stopped.get(host);
    if (stop) throw new SteamError(stop);
    const pause = this.db.prepare('SELECT resume_at FROM host_backoff WHERE host=?').get(host);
    if (pause && String(pause.resume_at) > now()) {
      this.stopped.set(host, 'rate_limited');
      throw new SteamError('rate_limited');
    }
    const paceKey = artwork ? 'artwork_pacing' : 'local_pacing';
    const pace = this.db.prepare('SELECT resume_at FROM host_backoff WHERE host=?').get(paceKey);
    if (pace) await sleep(Math.max(0, Date.parse(String(pace.resume_at)) - Date.now()));
    try {
      const response = await fetch(url, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(artwork ? 8000 : 25000),
        headers: authenticated && !artwork ? { 'x-webapi-key': this.key } : {},
      });
      if (response.status === 429) {
        this.db
          .prepare('INSERT OR REPLACE INTO host_backoff VALUES (?,?)')
          .run(host, resumeTime(response.headers.get('retry-after')));
        this.stopped.set(host, 'rate_limited');
        throw new SteamError('rate_limited');
      }
      if (artwork && (response.status === 404 || response.status === 410)) {
        this.failures.delete(host);
        return false;
      }
      if (!response.ok) throw new SteamError('http_' + response.status);
      this.failures.delete(host);
      if (artwork) return response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'image/png';
      const eresult = response.headers.get('x-eresult');
      if (eresult && eresult !== '1')
        throw new SteamError(eresult === '42' ? 'no_match' : 'steam_result_' + eresult);
      try {
        return await response.json();
      } catch {
        throw new SteamError('invalid_json');
      }
    } catch (error) {
      const reason = error instanceof SteamError ? error.message : 'network_or_timeout';
      if (reason === 'network_or_timeout' || /^http_5/.test(reason)) {
        const failures = (this.failures.get(host) ?? 0) + 1;
        this.failures.set(host, failures);
        if (failures >= 2) this.stopped.set(host, 'service_unavailable');
      }
      if (reason === 'http_401' || reason === 'http_403') this.stopped.set(host, reason);
      throw new SteamError(reason);
    } finally {
      this.db
        .prepare('INSERT OR REPLACE INTO host_backoff VALUES (?,?)')
        .run(paceKey, new Date(Date.now() + (artwork ? 500 : 10000)).toISOString());
    }
  }
  async api(method: string, params: Record<string, string | number>) {
    const url = new URL('https://' + apiHost + '/' + method + '/v1/');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const data = await this.request(url);
    return z.object({ response: z.object({}).passthrough() }).parse(data).response;
  }
  async games() {
    const response = await this.api('IPlayerService/GetOwnedGames', {
      steamid: this.account,
      include_appinfo: 1,
      include_played_free_games: 1,
    });
    const g = z.object({
      appid: id,
      name: z.string().optional(),
      playtime_forever: count,
      playtime_2weeks: count.optional().catch(undefined),
      has_community_visible_stats: z.boolean().optional(),
      rtime_last_played: count.optional(),
      playtime_windows_forever: count.optional(),
      playtime_mac_forever: count.optional(),
      playtime_linux_forever: count.optional(),
      playtime_deck_forever: count.optional(),
    });
    const { game_count, games = [] } = z
      .object({ game_count: count, games: z.array(g).optional() })
      .parse(response);
    requireComplete(game_count === games.length);
    unique(games.map((x) => x.appid));
    let recent: Map<number, number> | undefined;
    if (games.length) {
      try {
        const raw = await this.api('IPlayerService/GetRecentlyPlayedGames', { steamid: this.account });
        const recentGame = z.object({ appid: id, playtime_2weeks: count });
        const { total_count, games: played = [] } = z
          .object({ total_count: count, games: z.array(recentGame).optional() }).parse(raw);
        requireComplete(total_count === played.length);
        unique(played.map((game) => game.appid));
        recent = new Map(played.map((game) => [game.appid, game.playtime_2weeks]));
      } catch (error) {
        failure(error); // Keep the owned list usable, with only the explicitly observed recent values.
      }
    }
    return games.map((x) => ({
      appid: x.appid,
      name: x.name ?? String(x.appid),
      minutes: x.playtime_forever,
      playtime_2weeks_minutes: recent?.get(x.appid) ?? x.playtime_2weeks ?? (recent ? 0 : null),
      last_played_at: unix(x.rtime_last_played),
      community_stats: Number(x.has_community_visible_stats === true),
      windows_minutes: x.playtime_windows_forever ?? null,
      mac_minutes: x.playtime_mac_forever ?? null,
      linux_minutes: x.playtime_linux_forever ?? null,
      deck_minutes: x.playtime_deck_forever ?? null,
    }));
  }
  async badges() {
    return this.api('IPlayerService/GetBadges', { steamid: this.account });
  }
  async wishlist() {
    const raw = await this.api('IWishlistService/GetWishlist', { steamid: this.account });
    // An empty envelope can also mean that the wishlist isn't visible.
    const { items } = z
      .object({
        items: z.array(z.object({ appid: id, priority: count.optional(), date_added: count.optional() })),
      })
      .parse(raw);
    unique(items.map((x) => x.appid));
    return items.map((x) => ({ appid: x.appid, priority: x.priority ?? null, added_at: unix(x.date_added) }));
  }
  async catalog(appids: number[], tags: Map<number, string>) {
    const request = {
      ids: appids.map((appid) => ({ appid })),
      context: { language: 'japanese', country_code: 'JP' },
      data_request: { include_assets: true, include_basic_info: true, include_tag_count: 6, include_best_purchase_option: false },
    };
    const raw = await this.api('IStoreBrowseService/GetItems', { input_json: JSON.stringify(request) });
    const { store_items } = z
      .object({
        store_items: z.array(
          z.object({
            id,
            success: z.int(),
            name: z.string().optional(),
            basic_info: z.object({ franchises: z.array(z.object({ name: z.string() })).optional() }).optional(),
            tags: z.array(z.object({ tagid: id })).optional(),
            assets: z.object({
              asset_url_format: z.string(),
              library_capsule: z.string().optional().catch(undefined),
              header: z.string().optional().catch(undefined),
              library_hero: z.string().optional().catch(undefined),
            }).optional().catch(undefined),
          }),
        ),
      })
      .parse(raw);
    const found = store_items.filter((x) => x.success === 1 && x.name && appids.includes(x.id));
    unique(found.map((x) => x.id));
    const time = now();
    return found.map((x) => ({
      appid: x.id,
      name: x.name!,
      franchises: JSON.stringify((x.basic_info?.franchises ?? []).map((f) => f.name)),
      tags: JSON.stringify((x.tags ?? []).map((t) => ({ id: t.tagid, name: tags.get(t.tagid) ?? null }))),
      checked_at: time,
      artwork_checked: 1,
      cover_art_url: artworkUrl(x.id, x.assets?.asset_url_format, x.assets?.library_capsule),
      wide_cover_art_url: artworkUrl(x.id, x.assets?.asset_url_format, x.assets?.header),
      background_url: artworkUrl(x.id, x.assets?.asset_url_format, x.assets?.library_hero),
    }));
  }
  async logo(appid: number) {
    const url = new URL(`/store_item_assets/steam/apps/${appid}/logo.png`, artworkOrigin);
    return await this.request(url, false, 'HEAD') ? url.href : null;
  }
  async tagNames() {
    const raw = await this.api('IStoreService/GetTagList', { language: 'japanese' });
    const { tags } = z.object({ tags: z.array(z.object({ tagid: id, name: z.string() })) }).parse(raw);
    return new Map(tags.map((x) => [x.tagid, x.name]));
  }
  async globalAchievementRates(appid: number) {
    const url = new URL('https://' + apiHost + '/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/');
    url.searchParams.set('gameid', String(appid));
    const raw = await this.request(url, false);
    const { achievementpercentages: { achievements } } = z.object({
      achievementpercentages: z.object({
        achievements: z.array(z.object({ name: z.string().min(1), percent: unlockPercent })),
      }),
    }).parse(raw);
    unique(achievements.map((achievement) => achievement.name));
    return Object.fromEntries(achievements.map(({ name, percent }) => [name, percent]));
  }
}

export function parseLevel(raw: unknown) {
  const r = z.object({ player_level: count, player_xp: count }).parse(raw);
  return [{ level: r.player_level, xp: r.player_xp }];
}
export function parseBadges(raw: unknown) {
  const { badges } = z
    .object({
      badges: z.array(
        z.object({
          badgeid: id,
          appid: count.optional(),
          border_color: count.optional(),
          level: count,
          xp: count.optional(),
          completion_time: count.optional(),
        }),
      ),
    })
    .parse(raw);
  const rows = badges.map((x) => ({
    badge_key: [x.badgeid, x.appid ?? 0, x.border_color ?? 0].join(':'),
    badge_id: x.badgeid,
    appid: x.appid || null,
    border: x.border_color ?? 0,
    level: x.level,
    xp: x.xp ?? null,
    completed_at: unix(x.completion_time),
  }));
  unique(rows.map((x) => x.badge_key));
  return rows;
}
const group = z.object({
  groupid: count,
  localized_name: z.string().optional(),
  dlcappid: count.optional(),
  archived: z.boolean().optional(),
  developeronly: z.boolean().optional(),
  ispublic: z.boolean().optional(),
  total_achievements: count.optional(),
  completion_achievements: count.optional(),
});
const achievement = z.object({
  internal_key: count,
  internal_name: z.string().min(1),
  localized_name: z.string().optional(),
  localized_desc: z.string().optional(),
  groupid: count.default(0),
  archived: z.boolean().default(false),
  hidden: z.boolean().optional(),
  icon: z.string().optional().catch(undefined),
  icon_gray: z.string().optional().catch(undefined),
  player_percent_unlocked: unlockPercent.optional().catch(undefined),
});
export function parseDefinitions(raw: unknown) {
  const r = z
    .object({
      schema_hash: count,
      achievements: z.array(achievement).default([]),
      groups: z.array(group).default([]),
    })
    .parse(raw);
  unique(r.achievements.map((x) => x.internal_key));
  unique(r.achievements.map((x) => x.internal_name));
  unique(r.groups.map((x) => x.groupid));
  return r;
}
const userAchievement = z.object({
  internal_key: count,
  unlocked: z.boolean().default(false),
  unlock_time: count.optional(),
  progress_int: z.int().optional(),
  progress_float: z.number().optional(),
});
const userGroup = z.object({
  groupid: count,
  is_achievable: z.boolean(),
  is_completed: z.boolean(),
  completed_achievements: count,
  time_completed: count.optional(),
});
export function parseProgress(raw: unknown) {
  const r = z
    .object({
      schema_hash: count,
      achievements: z.array(userAchievement).default([]),
      groups: z.array(userGroup).default([]),
    })
    .parse(raw);
  unique(r.achievements.map((x) => x.internal_key));
  unique(r.groups.map((x) => x.groupid));
  return r;
}
export function matchProgress(defs: ReturnType<typeof parseDefinitions>, user: ReturnType<typeof parseProgress>) {
  const keys = new Set(defs.achievements.map((x) => x.internal_key)),
    groups = new Set(defs.groups.map((x) => x.groupid));
  requireComplete(
    defs.schema_hash === user.schema_hash &&
      user.achievements.every((x) => keys.has(x.internal_key)) &&
      user.groups.every((x) => groups.has(x.groupid)),
  );
}
