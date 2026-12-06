import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { collect, withCollectorLock } from './capture.mts';
import { dayJST, openHistory, targetDates } from './history.mts';
import { details, summary } from './reports.mts';
import { resumeTime, Steam, SteamError } from './steam.mts';

const account = '76561198000000000';
const previous = '2024-02-28T21:00:00.000Z',
  today = '2024-02-29T21:00:00.000Z';
const artworkBase = (appid: number) => 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/' + appid;
function fixture(later = false, broken = false) {
  const ids = later ? [1, 3] : [1, 2];
  return {
    account,
    games: async () =>
      ids.map((appid) => ({
        appid,
        name: 'Game ' + appid,
        minutes: appid === 1 ? (later ? 62 : 32) : 500,
        playtime_2weeks_minutes: appid === 1 ? (later ? 30 : 0) : 0,
        last_played_at: null,
        community_stats: 1,
        windows_minutes: null,
        mac_minutes: null,
        linux_minutes: null,
        deck_minutes: null,
      })),
    wishlist: async () =>
      [...(later ? [3] : [2]), 1].map((appid) => ({ appid, priority: later ? 2 : 1, added_at: null })),
    badges: async () => ({
      player_level: later ? 3 : 2,
      player_xp: later ? 120 : 95,
      badges: [{ badgeid: 4, level: later ? 2 : 1 }],
    }),
    globalAchievementRates: async () => ({ ACH_1: 0, ACH_2: 12.3 }),
    tagNames: async () => new Map(),
    catalog: async (ids: number[]) =>
      ids.map((appid) => ({
        appid,
        name: 'Game ' + appid,
        franchises: '[]',
        tags: '[]',
        checked_at: new Date().toISOString(),
        artwork_checked: 1,
        cover_art_url: artworkBase(appid) + '/library_600x900.jpg',
        wide_cover_art_url: artworkBase(appid) + '/header.jpg',
        background_url: artworkBase(appid) + '/library_hero.jpg',
      })),
    logo: async (appid: number) => artworkBase(appid) + '/logo.png',
    api: async (method: string, params: { appid: number }) => {
      const { appid } = params;
      if (broken && appid === 3) throw new SteamError('network_or_timeout');
      const group = {
        groupid: 0,
        localized_name: 'Base',
        ispublic: true,
        archived: false,
        dlcappid: 0,
        total_achievements: 2,
        completion_achievements: 2,
      };
      // A formerly complete set can stay complete after a new unearned achievement arrives.
      const definitions = appid === 1 && later ? [1, 2, 3] : [1, 2];
      const schema_hash = definitions.length;
      if (method.endsWith('/GetGameAchievements'))
        return {
          schema_hash,
          groups: [group],
          achievements: definitions.map((n) => ({
            internal_key: n,
            internal_name: 'ACH_' + n,
            localized_name: 'A' + n,
            groupid: 0,
            hidden: false,
            icon: 'a'.repeat(40) + '.jpg',
            archived: false,
          })),
        };
      return {
        schema_hash,
        achievements: [
          ...(appid !== 1 || later ? [1, 2] : [1]).map((n) => ({
            internal_key: n, unlocked: true, unlock_time: 10000 + n,
          })),
          ...(appid === 1 && !later ? [{ internal_key: 2, progress_int: 2 }] : []),
        ],
        groups: [
          {
            groupid: 0,
            is_achievable: true,
            is_completed: appid === 1 || later,
            completed_achievements: later ? 2 : 1,
            time_completed: appid === 1 ? 10000 : 0,
          },
        ],
      };
    },
  } as unknown as Steam;
}
test('JST calendar boundaries, leap day and short months', () => {
  assert.equal(dayJST('2024-02-29T15:00:00Z'), '2024-03-01');
  assert.deepEqual(targetDates('2024-03-31'), {
    day: '2024-03-30',
    week: '2024-03-24',
    month: '2024-02-29',
    year: '2023-03-31',
  });
  assert.equal(targetDates('2024-02-29').year, '2023-02-28');
});
test('historical definitions, stable pagination and observed changes', async () => {
  const db = openHistory(':memory:', false, true);
  try {
    assert.equal(summary(db, account).status, 'no_matching_snapshot');
    await collect(db, fixture(), previous);
    const first = summary(db, account);
    assert.equal(first.comparisons!.day.deltas, null);
    await collect(db, fixture(true), today);
    const result = summary(db, account),
      d = result.comparisons!.day.deltas;
    assert.equal(result.comparisons!.day.baseline.snapshot_id, 1);
    assert.equal(d.games.value.playtime_increase_minutes, 30);
    assert.equal(d.games.value.added, 1);
    assert.equal(d.games.value.removed, 1);
    assert.equal(d.games.value.unmatched_games, 2);
    assert.deepEqual(d.wishlist.value, { added: 1, removed: 1, net: 0, priority_changed: 1 });
    assert.equal(d.achievements.value.newly_unlocked, 1);
    assert.equal(d.achievements.value.affected_games, 1);
    assert.equal(d.sets.value.newly_completed_sets, 0);
    assert.equal(d.badges.value.level_ups, 1);
    assert.equal(d.cards.value, null);
    assert.equal(result.current!.cards.reason, 'collection_disabled');
    assert.equal(result.snapshot!.status, 'complete');
    const game = details(db, account, { section: 'games', snapshot_id: 2, appid: 1 }).items![0];
    assert.equal(game.playtime_total_minutes, 62);
    assert.equal(game.playtime_2weeks_minutes, 30);
    assert.equal(game.achievement_total, 3);
    assert.equal(game.achievement_unlocked, 2);
    assert.match(game.cover_art_url, /library_600x900\.jpg$/);
    assert.match(game.wide_cover_art_url, /header\.jpg$/);
    assert.match(game.background_url, /library_hero\.jpg$/);
    assert.match(game.logo_url, /logo\.png$/);
    const achievements = details(db, account, { section: 'achievements', snapshot_id: 1, appid: 1 }).items!;
    assert.equal(achievements[0].global_unlock_percent, 0);
    assert.ok(achievements[0].global_unlock_observed_at);
    assert.match(achievements[0].icon_url, /a{40}\.jpg$/);
    assert.equal(achievements[1].unlocked, false);
    assert.equal(achievements[1].progress, 2);
    const sets = details(db, account, { section: 'sets', snapshot_id: 2, appid: 1 }).items!;
    assert.equal(sets[0].active_percent, 66.67);
    assert.equal(sets[0].steam_completed, true);
    assert.ok(sets[0].first_observed_completed_at);
    assert.equal(details(db, account, { section: 'achievements', snapshot_id: 1, appid: 1 }).total, 2);
    const page = details(db, account, { section: 'achievements', snapshot_id: 2, compare_to: 1, limit: 1 });
    assert.ok(page.next_cursor);
    assert.equal(
      details(db, account, { section: 'achievements', cursor: page.next_cursor!, snapshot_id: 1 }).status,
      'invalid_cursor',
    );
    assert.equal(details(db, account, { section: 'achievements', cursor: page.next_cursor! }).snapshot_id, 2);
    assert.equal(
      details(db, account, { section: 'games', snapshot_id: 1, compare_to: 2 }).status,
      'invalid_compare_to',
    );
    assert.equal(summary(db, 'another').status, 'no_matching_snapshot');
    assert.equal((await collect(db, fixture(true), today))!.snapshot_id, 2);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
  } finally {
    db.close();
  }
});
test('failed sections give null; comparable app details remain independent', async () => {
  const db = openHistory(':memory:', false, true);
  try {
    await collect(db, fixture(), previous);
    await collect(db, fixture(true, true), today);
    const result = summary(db, account);
    assert.equal(result.current!.cards.value, null);
    assert.equal(result.current!.cards.reason, 'collection_disabled');
    assert.equal(result.current!.achievements.value, null);
    assert.ok(result.current!.achievements.observed_subset);
    const diff = result.comparisons!.day.deltas.achievements;
    assert.equal(diff.value, null);
    assert.deepEqual(diff.observed_subset, {
      compared_games: 1, compared_achievements: 2, newly_unlocked: 1, affected_games: 1,
    });
    assert.equal(result.comparisons!.day.deltas.cards.value, null);
    assert.equal(
      details(db, account, { section: 'achievements', snapshot_id: 2, compare_to: 1 }).status,
      'comparison_unavailable',
    );
    assert.equal(
      details(db, account, { section: 'achievements', snapshot_id: 2, compare_to: 1, appid: 1 }).status,
      'ok',
    );
    assert.equal(details(db, account, { section: 'cards' }).items, null);
    db.prepare("INSERT INTO snapshots(steamid,day_jst,started_at,status) VALUES (?,?,?,'running')").run(
      account,
      '2024-03-02',
      '2024-03-02T00:00:00Z',
    );
    assert.equal(summary(db, account).snapshot_id, 2);
    assert.equal(summary(db, account).latest_attempt!.status, 'running');
    assert.equal(summary(db, account, { snapshot_id: 3 }).status, 'no_matching_snapshot');
  } finally {
    db.close();
  }
});
test('partial unlock counts require shared app and API name; missing evidence differs from zero', async () => {
  const db = openHistory(':memory:', false, true);
  try {
    await collect(db, fixture(), previous);
    await collect(db, fixture(true, true), today);
    const diff = () => summary(db, account).comparisons!.day.deltas.achievements;
    db.prepare("UPDATE achievement_games SET user_achievements='[]' WHERE snapshot_id=2 AND appid=1").run();
    assert.equal(diff().observed_subset.newly_unlocked, 0);
    db.prepare("UPDATE achievement_definitions SET achievements=json_set(achievements,'$[0].internal_name','NEW_A','$[1].internal_name','NEW_B') WHERE appid=1 AND schema_hash='3'").run();
    assert.equal(diff().observed_subset, null);
    assert.equal(diff().value, null);
  } finally {
    db.close();
  }
});
test('daily SQL playtime uses published same-account JST neighbors and separates gaps and counter decreases', async () => {
  const db = openHistory(':memory:', false, true);
  try {
    await collect(db, fixture(), previous);
    await collect(db, fixture(true), today);
    const game = (snapshot: number, appid: number) =>
      db.prepare('SELECT * FROM daily_game_playtime WHERE snapshot_id=? AND appid=?').get(snapshot, appid)!;
    assert.equal(game(1, 1).comparison_status, 'no_baseline');
    assert.equal(game(2, 1).increase_minutes, 30);
    assert.equal(game(2, 3).comparison_status, 'added');
    assert.equal(game(2, 3).increase_minutes, null);
    db.exec("UPDATE games SET minutes=32 WHERE snapshot_id=2 AND appid=1");
    assert.equal(game(2, 1).increase_minutes, 0);
    db.exec("UPDATE games SET minutes=31 WHERE snapshot_id=2 AND appid=1");
    assert.equal(game(2, 1).comparison_status, 'counter_decreased');
    assert.equal(game(2, 1).increase_minutes, null);
    db.exec("UPDATE capture_sections SET status='unavailable' WHERE snapshot_id=1 AND section='games'");
    assert.equal(game(2, 1).comparison_status, 'baseline_library_unavailable');
    assert.equal(game(2, 1).increase_minutes, null);
    db.exec("UPDATE snapshots SET steamid='other' WHERE id=1");
    assert.equal(game(2, 1).comparison_status, 'no_baseline');
    db.prepare("UPDATE snapshots SET steamid=?,status='failed' WHERE id=1").run(account);
    assert.equal(game(2, 1).baseline_snapshot_id, null);
    db.exec("UPDATE snapshots SET status='complete',day_jst='2024-02-27' WHERE id=1");
    assert.equal(game(2, 1).baseline_snapshot_id, null);
  } finally {
    db.close();
  }
});
test('one capture process and host backoff survive retries', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'steam-profile-test-')),
    file = join(folder, 'capture-lock.sqlite3');
  const db = openHistory(':memory:', false, true),
    previousFetch = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(null, { status: 429, headers: { 'Retry-After': '7200' } });
    };
    const steam = new Steam(db, { steamid: account, key: 'fake' });
    await assert.rejects(steam.globalAchievementRates(1), /rate_limited/);
    await assert.rejects(steam.games(), /rate_limited/);
    await assert.rejects(new Steam(db, { steamid: account, key: 'fake' }).globalAchievementRates(1), /rate_limited/);
    assert.equal(calls, 1);
    assert.equal(resumeTime(null, 0), '1970-01-02T00:00:00.000Z');
    await withCollectorLock(file, async () =>
      assert.deepEqual(await withCollectorLock(file, async () => assert.fail()), { status: 'already_running' }),
    );
    assert.equal(await withCollectorLock(file, async () => 42), 42);
  } finally {
    globalThis.fetch = previousFetch;
    db.close();
    rmSync(folder, { recursive: true });
  }
});

test('recent playtime, store artwork URLs and global rate adapters preserve observed zeroes', async () => {
  const db = openHistory(':memory:', false, true);
  const original = globalThis.fetch;
  const clearPacing = () => db.prepare("DELETE FROM host_backoff WHERE host='local_pacing'").run();
  try {
    globalThis.fetch = async (url, options) => {
      const target = new URL(String(url));
      const method = target.pathname.split('/')[2];
      assert.equal(target.hostname, 'api.steampowered.com');
      assert.equal(new Headers(options?.headers).has('x-webapi-key'), method !== 'GetGlobalAchievementPercentagesForApp');
      if (method === 'GetOwnedGames') return Response.json({ response: {
        game_count: 2, games: [
          { appid: 1, playtime_forever: 50, playtime_2weeks: 20 },
          { appid: 2, playtime_forever: 10 },
        ],
      } });
      if (method === 'GetRecentlyPlayedGames') return Response.json({ response: {
        total_count: 1, games: [{ appid: 1, playtime_2weeks: 21 }],
      } });
      if (method === 'GetItems') {
        assert.equal(JSON.parse(target.searchParams.get('input_json')!).data_request.include_assets, true);
        return Response.json({ response: { store_items: [{
          id: 1, name: 'Game', success: 1, assets: {
            asset_url_format: 'steam/apps/1/${FILENAME}?t=123',
            library_capsule: 'aabbcc/library_capsule_japanese.jpg',
            header: 'header.jpg',
            library_hero: 'ddee/library_hero.jpg',
          },
        }] } });
      }
      assert.equal(target.pathname, '/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/');
      assert.equal(target.searchParams.get('gameid'), '1');
      return Response.json({ achievementpercentages: { achievements: [
        { name: 'ACH_1', percent: '0' }, { name: 'ACH_2', percent: '49.1' },
      ] } });
    };
    const steam = new Steam(db, { steamid: account, key: 'test' });
    const rows = await steam.games();
    assert.deepEqual(rows.map((row) => row.playtime_2weeks_minutes), [21, 0]);
    clearPacing();
    const catalog = await steam.catalog([1], new Map());
    assert.equal(catalog[0].cover_art_url, 'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/1/aabbcc/library_capsule_japanese.jpg?t=123');
    assert.equal(catalog[0].wide_cover_art_url, artworkBase(1) + '/header.jpg?t=123');
    assert.equal(catalog[0].background_url, artworkBase(1) + '/ddee/library_hero.jpg?t=123');
    clearPacing();
    assert.deepEqual(await steam.globalAchievementRates(1), { ACH_1: 0, ACH_2: 49.1 });
  } finally {
    globalThis.fetch = original;
    db.close();
  }
});

test('a private or incomplete response does not become an empty collection', async () => {
  const db = openHistory(':memory:', false, true),
    original = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      Response.json({ response: { game_count: 2, games: [{ appid: 1, playtime_forever: 0 }] } });
    const steam = new Steam(db, { steamid: account, key: 'test' });
    await assert.rejects(steam.games(), /incomplete_response/);
    db.prepare('DELETE FROM host_backoff').run();
    globalThis.fetch = async () => Response.json({ response: {} });
    await assert.rejects(steam.wishlist());
  } finally {
    globalThis.fetch = original;
    db.close();
  }
});

test('daily artwork links reuse URLs and retain older artwork through refreshes', async () => {
  const db = openHistory(':memory:', false, true);
  try {
    await collect(db, fixture(), previous);
    const cached = fixture();
    cached.catalog = async () => assert.fail('Fresh catalog entries must be reused.');
    cached.logo = async () => assert.fail('Fresh logo checks must be reused.');
    await collect(db, cached, today);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM artwork_urls').get()!.n, 8);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM catalog_artwork').get()!.n, 16);
    const links = db.prepare("SELECT artwork_id FROM catalog_artwork WHERE appid=1 AND kind='cover' ORDER BY snapshot_id").all();
    assert.equal(links[0].artwork_id, links[1].artwork_id);

    db.exec("UPDATE catalog SET checked_at='2020-01-01T00:00:00.000Z',logo_checked_at='2020-01-01T00:00:00.000Z'");
    const refreshed = fixture();
    const fetchCatalog = refreshed.catalog.bind(refreshed);
    refreshed.catalog = async (ids, tags) => (await fetchCatalog(ids, tags)).map((row) =>
      row.appid === 1 ? { ...row, cover_art_url: artworkBase(1) + '/new_cover.jpg' } : row,
    );
    refreshed.logo = async () => { throw new SteamError('rate_limited'); };
    await collect(db, refreshed, '2024-03-01T21:00:00.000Z');
    const game = (snapshot_id: number) => details(db, account, { section: 'games', snapshot_id, appid: 1 }).items![0];
    assert.equal(game(1).cover_art_url, artworkBase(1) + '/library_600x900.jpg');
    assert.equal(game(3).cover_art_url, artworkBase(1) + '/new_cover.jpg');
    assert.equal(game(3).logo_url, game(2).logo_url);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM artwork_urls').get()!.n, 9);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM catalog_artwork').get()!.n, 24);
    assert.deepEqual(details(db, account, { section: 'games', snapshot_id: 3, compare_to: 2 }).items, []);
    assert.throws(() => db.prepare("INSERT INTO catalog_artwork VALUES (1,999,'logo',1)").run(), /FOREIGN KEY/);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    db.close();
  }
});

test('fresh and upgraded Steam databases retain history and omit the retired notes table', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'steam-history-upgrade-'));
  try {
    for (const version of [1, 2, 3, 4]) {
      const file = join(dir, version + '.sqlite3');
      const db = openHistory(file, false, true);
      try {
        assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='analysis_notes'").get(), undefined);
        await collect(db, fixture(), previous);
        db.exec(`CREATE TABLE analysis_notes(snapshot_id INTEGER REFERENCES snapshots, summary TEXT);
          INSERT INTO analysis_notes VALUES(1,'retired'); PRAGMA user_version=` + version);
      } finally {
        db.close();
      }
      for (let pass = 0; pass < 2; pass++) {
        const migrated = openHistory(file, false, true);
        try {
          assert.equal(migrated.prepare('PRAGMA user_version').get()!.user_version, 5);
          assert.equal(migrated.prepare("SELECT name FROM sqlite_schema WHERE name='analysis_notes'").get(), undefined);
          assert.equal(summary(migrated, account).snapshot_id, 1);
          assert.equal(details(migrated, account, { section: 'games' }).total, 2);
          assert.deepEqual(migrated.prepare('PRAGMA foreign_key_check').all(), []);
        } finally {
          migrated.close();
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('v3 cover URLs migrate once and retain both old snapshot links', () => {
  const dir = mkdtempSync(join(tmpdir(), 'steam-artwork-migration-'));
  const file = join(dir, 'steam.sqlite3');
  const cover = artworkBase(1) + '/library_600x900.jpg';
  try {
    const old = new DatabaseSync(file);
    try {
      old.exec(`
        CREATE TABLE snapshots (
          id INTEGER PRIMARY KEY, steamid TEXT, day_jst TEXT, started_at TEXT, finished_at TEXT, status TEXT
        ) STRICT;
        CREATE TABLE catalog (
          snapshot_id INTEGER NOT NULL REFERENCES snapshots, appid INTEGER NOT NULL, name TEXT NOT NULL,
          franchises TEXT NOT NULL, tags TEXT NOT NULL, checked_at TEXT NOT NULL,
          cover_art_url TEXT, cover_art_checked INTEGER NOT NULL, PRIMARY KEY(snapshot_id,appid)
        ) STRICT;
        PRAGMA user_version=3;
      `);
      old.prepare("INSERT INTO snapshots VALUES (?,?,'2024-03-01',?,?,'complete')").run(1, account, previous, previous);
      old.prepare("INSERT INTO snapshots VALUES (?,?,'2024-03-02',?,?,'complete')").run(2, account, today, today);
      const insert = old.prepare("INSERT INTO catalog VALUES (?,1,'Game','[]','[]',?,?,1)");
      insert.run(1, previous, cover);
      insert.run(2, previous, cover);
    } finally {
      old.close();
    }
    const db = openHistory(file, false, true);
    try {
      assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 5);
      const rows = db.prepare('SELECT * FROM catalog_details ORDER BY snapshot_id').all();
      assert.deepEqual(rows.map((row) => row.cover_art_url), [cover, cover]);
      assert.deepEqual(rows.map((row) => row.artwork_checked), [0, 0]);
      assert.deepEqual(rows.map((row) => row.logo_url), [null, null]);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM artwork_urls').get()!.n, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM catalog_artwork').get()!.n, 2);
      assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('catalog') WHERE name='cover_art_url'").get(), undefined);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('logo checks send HEAD without credentials and honor CDN-only backoff', async () => {
  const db = openHistory(':memory:', false, true);
  const original = globalThis.fetch;
  try {
    let cdnCalls = 0;
    globalThis.fetch = async (url, options) => {
      const target = new URL(String(url));
      if (target.hostname === 'api.steampowered.com') {
        assert.equal(options?.method, 'GET');
        assert.equal(new Headers(options.headers).has('x-webapi-key'), true);
        return Response.json({ response: { items: [] } });
      }
      assert.equal(target.hostname, 'shared.fastly.steamstatic.com');
      assert.equal(options?.method, 'HEAD');
      assert.equal(new Headers(options?.headers).has('x-webapi-key'), false);
      assert.equal(target.pathname, '/store_item_assets/steam/apps/' + (cdnCalls + 1) + '/logo.png');
      cdnCalls++;
      if (cdnCalls === 1) return new Response(null, { headers: { 'Content-Type': 'image/png' } });
      if (cdnCalls === 2) return new Response(null, { status: 404 });
      return new Response(null, { status: 429, headers: { 'Retry-After': '7200' } });
    };
    const steam = new Steam(db, { steamid: account, key: 'test' });
    assert.equal(await steam.logo(1), artworkBase(1) + '/logo.png');
    assert.equal(await steam.logo(2), null);
    await assert.rejects(steam.logo(3), /rate_limited/);
    await assert.rejects(new Steam(db, { steamid: account, key: 'test' }).logo(4), /rate_limited/);
    assert.deepEqual(await steam.wishlist(), []);
    assert.equal(cdnCalls, 3);
  } finally {
    globalThis.fetch = original;
    db.close();
  }
});

test('a missed target date stays null and a failed latest attempt uses the last published snapshot', async () => {
  const db = openHistory(':memory:', false, true);
  try {
    await collect(db, fixture(), previous);
    await collect(db, fixture(true), '2024-03-02T21:00:00Z');
    assert.equal(summary(db, account).comparisons!.day.reason, 'no_snapshot_on_target_day');
    const failed = async () => {
      throw new SteamError('network_or_timeout');
    };
    const unavailable = Object.assign(fixture(), {
      games: failed,
      badges: failed,
      wishlist: failed,
    });
    await collect(db, unavailable, '2024-03-03T21:00:00Z');
    const s = summary(db, account);
    assert.equal(s.snapshot_id, 2);
    assert.equal(s.latest_attempt!.status, 'failed');
  } finally {
    db.close();
  }
});

test('a stopped same-day run resumes from durable sections and per-game checkpoints', async () => {
  const db = openHistory(':memory:', false, true);
  try {
    const source = fixture();
    const api = source.api.bind(source);
    const attempts: number[] = [];
    let interrupt = true;
    source.api = async (method, params) => {
      attempts.push(Number(params.appid));
      if (interrupt && Number(params.appid) === 1) throw new Error('simulated interruption');
      return api(method, params);
    };
    await assert.rejects(collect(db, source, previous), /simulated interruption/);
    assert.equal(summary(db, account).status, 'no_matching_snapshot');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM achievement_games').get()!.n, 1);
    const before = attempts.filter((id) => id === 2).length;
    interrupt = false;
    source.games = async () => assert.fail('The published library section must not be fetched twice.');
    const completed = await collect(db, source, previous);
    assert.equal(completed!.snapshot_id, 1);
    assert.equal(summary(db, account).current!.games.value!.count, 2);
    assert.equal(attempts.filter((id) => id === 2).length, before);
  } finally {
    db.close();
  }
});
