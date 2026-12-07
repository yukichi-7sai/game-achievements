import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { collectRA } from './ra-capture.mts';
import { RAApi, RAError } from './ra-api.mts';
import { openRA, raSnapshot } from './ra-history.mts';
import { raDetails, raSummary } from './ra-reports.mts';
const account = '01LOCALFIXTURE012345678901';
function setup() {
  const db = openRA(':memory:');
  let day = 1,
    cleared = false,
    mastered = false,
    ordinary = false,
    failBoard = false,
    failLists = false,
    failRank = false;
  let checks = 0,
    details = 0;
  const when = () => `2026-04-${String(day).padStart(2, '0')}T00:00:00.000Z`;
  const source = {
    user: 'player',
    profile: async () => ({
      username: 'player',
      ulid: account,
      hardcore_points: 15,
      casual_points: 8,
      retro_points: 21,
    }),
    siteRank: async () => {
      if (failRank) throw new RAError('http_503');
      return { site_rank: 100 - day, total_ranked: 1000, site_rank_percent: (100 - day) / 10 };
    },
    games: async () => {
      if (failLists) throw new RAError('rate_limited');
      return [
        {
          game_id: 8,
          title: 'Example',
          console_id: 1,
          console: 'Test console',
          total: 4,
          unlocked: ordinary ? 2 : 1,
          hardcore: mastered ? 1 : 0,
          highest_award: mastered ? 'mastered' : cleared ? 'beaten-hardcore' : null,
          award_at: mastered ? '2026-04-06T23:00:00Z' : cleared ? '2026-04-03T23:00:00Z' : null,
        },
      ];
    },
    recent: async () => {
      if (failLists) throw new RAError('rate_limited');
      return [
        {
          game_id: 8,
          title: 'Example',
          console: 'Test console',
          last_played_at: ordinary ? '2026-04-02T19:00:00Z' : '2026-03-31T10:00:00Z',
        },
      ];
    },
    want: async () => [],
    awards: async () => ({
      items: cleared
        ? [{ data: 8, title: 'Example', extra: 1, type: 'Game Beaten', earned_at: '2026-04-03T23:00:00Z' }]
        : [],
      total: cleared ? 1 : 0,
      hidden: 0,
    }),
    detail: async () => {
      details++;
      return {
        game_id: 8,
        parent_game_id: null,
        play_seconds: ordinary ? 300 : 200,
        achievements: [
          {
            achievement_id: 4,
            title: 'First',
            unlocked_at: '2026-03-31T21:00:00Z',
            hardcore_at: mastered ? '2026-04-06T23:00:00Z' : null,
          },
          {
            achievement_id: 5,
            title: 'Next',
            unlocked_at: ordinary ? '2026-04-02T19:00:00Z' : null,
            hardcore_at: null,
          },
        ],
      };
    },
    boards: async () => {
      checks++;
      if (failBoard) throw new RAError('rate_limited');
      return [
        {
          board_id: 9,
          title: 'Fast',
          rank: cleared ? 1 : 3,
          score: cleared ? 60 : 80,
          formatted_score: cleared ? '1:00' : '1:20',
        },
      ];
    },
  } as unknown as RAApi;
  async function run(d: number, kind: 'baseline' | 'daily' = 'daily') {
    day = d;
    const snapshot = (await collectRA(db, source, 'player', kind, when()))!;
    db.prepare('UPDATE snapshots SET finished_at=? WHERE id=?').run(when(), snapshot.snapshot_id);
    db.prepare('UPDATE observations SET observed_at=? WHERE snapshot_id=?').run(when(), snapshot.snapshot_id);
    return snapshot.snapshot_id;
  }
  return {
    db,
    run,
    get checks() {
      return checks;
    },
    get details() {
      return details;
    },
    play() {
      ordinary = true;
    },
    clear() {
      cleared = true;
    },
    master() {
      mastered = true;
    },
    failRank(v: boolean) {
      failRank = v;
    },
    failBoard(v: boolean) {
      failBoard = v;
    },
    failLists(v: boolean) {
      failLists = v;
    },
  };
}
test('baseline, daily cache, ordinary play, new clear and mastery; ranks carry their measured date', async () => {
  const x = setup();
  try {
    const a = await x.run(1, 'baseline');
    assert.equal(x.checks, 1);
    await x.run(2);
    assert.equal(x.checks, 1);
    assert.equal(x.details, 1);
    x.play();
    await x.run(3);
    assert.equal(x.checks, 1);
    assert.equal(x.details, 2);
    const stale = raDetails(x.db, account, { section: 'leaderboards', game_id: 8 }).items[0];
    assert.equal(stale.rank, 3);
    assert.equal(stale.check_status, 'last_known');
    assert.equal(stale.source_snapshot_id, a);
    x.clear();
    const b = await x.run(4);
    assert.equal(x.checks, 2);
    assert.equal(
      raDetails(x.db, account, { section: 'leaderboard_checks', snapshot_id: b }).items[0].last_check_triggers
        .length,
      1,
    );
    const compare = raDetails(x.db, account, { section: 'leaderboards', snapshot_id: b, compare_to: a }).items[0];
    assert.equal(compare.before.rank, 3);
    assert.equal(compare.after.rank, 1);
    assert.equal(compare.compared_two_checks, true);
    const summary = raSummary(x.db, account, { snapshot_id: b });
    assert.equal(summary.comparisons.day.deltas.new_milestone_count, 1);
    assert.equal(summary.current.leaderboards.checked_games, 1);
    const [result] = summary.current.leaderboards.milestone_results;
    assert.equal(result.ranked_entries, 1);
    assert.equal(result.best_entries[0].rank, 1);
    assert.equal(result.best_entries[0].formatted_score, '1:00');
    assert.equal(result.status, 'checked_this_snapshot');
    assert.equal(summary.comparisons.week.deltas, null);
    await x.run(5);
    assert.equal(x.checks, 2);
    assert.deepEqual(raSummary(x.db, account).current.leaderboards.milestone_results, []);
    x.master();
    await x.run(7);
    assert.equal(x.checks, 3);
    const paged = raDetails(x.db, account, { section: 'achievements', snapshot_id: a, limit: 1 });
    assert.ok(paged.next_cursor);
    assert.equal(raDetails(x.db, account, { section: 'achievements', cursor: paged.next_cursor }).snapshot_id, a);
    assert.equal(
      raDetails(x.db, account, { section: 'awards', cursor: paged.next_cursor }).status,
      'invalid_cursor',
    );
    assert.equal(raSnapshot(x.db, 'another', a), undefined);
  } finally {
    x.db.close();
  }
});
test('a failed event check keeps the last-known observation, retries once and does not poll thereafter', async () => {
  const x = setup();
  try {
    const seed = await x.run(1, 'baseline');
    x.clear();
    x.failBoard(true);
    await x.run(4);
    const stale = raDetails(x.db, account, { section: 'leaderboards' }).items[0];
    assert.equal(stale.check_status, 'check_failed');
    const [failed] = raSummary(x.db, account).current.leaderboards.milestone_results;
    assert.equal(failed.status, 'check_failed');
    assert.equal(failed.ranked_entries, null);
    assert.equal(failed.best_entries, null);
    assert.equal(stale.source_snapshot_id, seed);
    assert.equal(
      raDetails(x.db, account, { section: 'leaderboards', compare_to: seed }).status,
      'comparison_unavailable',
    );
    x.failBoard(false);
    await x.run(5);
    assert.equal(x.checks, 3);
    await x.run(6);
    assert.equal(x.checks, 3);
    x.failLists(true);
    await x.run(7);
    const s = raSummary(x.db, account);
    assert.equal(s.current.unique_unlocks, null);
    assert.equal(s.current.leaderboards.first_places_at_last_checks, 1);
    assert.equal(raDetails(x.db, account, { section: 'leaderboards' }).items[0].check_status, 'last_known');
    assert.equal(x.checks, 3);
  } finally {
    x.db.close();
  }
});
test('official unranked 422 is an observed empty list; invalid input, identity and 429 are not zero', async () => {
  const db = openRA(':memory:'),
    orig = globalThis.fetch;
  const api = new RAApi(db, { username: account, key: 'fixture' });
  let calls = 0;
  function mock(status: number, body: unknown) {
    db.prepare('UPDATE request_state SET next_at=NULL').run();
    globalThis.fetch = async (input) => {
      calls++;
      assert.equal(new URL(String(input)).hostname, 'retroachievements.org');
      return Response.json(body, { status });
    };
  }
  try {
    mock(422, ['Game has no leaderboards']);
    assert.deepEqual(await api.boards(8), []);
    mock(422, ['User has no leaderboards on this game']);
    assert.deepEqual(await api.boards(8), []);
    mock(422, ['Invalid parameter']);
    await assert.rejects(api.boards(8), /http_422/);
    mock(200, { Count: 1, Total: 2, Results: [] });
    await assert.rejects(api.boards(8), /incomplete_response/);
    mock(429, []);
    await assert.rejects(api.boards(8), /rate_limited/);
    const n = calls;
    await assert.rejects(new RAApi(db, { username: account, key: 'fixture' }).profile(), /rate_limited/);
    assert.equal(calls, n);
  } finally {
    globalThis.fetch = orig;
    db.close();
  }
});
test('RA as_of selects the latest published finish and breaks ties by ID within the account', () => {
  const db = openRA(':memory:');
  try {
    const insert = db.prepare("INSERT INTO snapshots(account,day_jst,kind,started_at,finished_at,status) VALUES (?,?,?,'2026-04-02T00:00:00.000Z',?,?)");
    const at = (hour: number) => '2026-04-02T0' + hour + ':00:00.000Z';
    insert.run(account, '2026-04-01', 'daily', at(2), 'complete');
    insert.run(account, '2026-04-02', 'baseline', at(1), 'partial');
    assert.equal(raSnapshot(db, account, undefined, at(2))!.id, 1);
    insert.run(account, '2026-04-02', 'daily', at(2), 'complete');
    insert.run('another', '2026-04-02', 'daily', at(3), 'complete');
    insert.run(account, '2026-04-02', 'daily', at(3), 'failed');
    assert.equal(raSnapshot(db, account, undefined, at(3))!.id, 3);
    assert.equal(raSnapshot(db, account, undefined, at(0)), undefined);
  } finally {
    db.close();
  }
});

test('daily site rank, comparison and unavailable observations are distinct', async () => {
  const t = setup();
  const older = await t.run(1);
  // Emulate a pre-feature historical record without rank data.
  t.db.prepare("DELETE FROM parts WHERE snapshot_id=? AND section='site_rank'").run(older);
  t.db.prepare("DELETE FROM observations WHERE snapshot_id=? AND section='site_rank'").run(older);
  const day2 = await t.run(2);
  const before = raSummary(t.db, account, { snapshot_id: day2 });
  assert.equal(before.current.profile.site_rank, 98);
  assert.equal(before.current.site_rank.total_ranked, 1000);
  assert.equal(before.comparisons.day.deltas.site_rank, null);
  assert.equal(raDetails(t.db, account, {section:'profile',snapshot_id:day2}).items[0].site_rank, 98);
  await t.run(3);
  const day3 = raSummary(t.db, account);
  assert.equal(day3.comparisons.day.deltas.site_rank, -1);
  assert.equal(day3.comparisons.day.deltas.total_ranked, 0);
  t.failRank(true);
  await t.run(4);
  const day4 = raSummary(t.db, account);
  assert.equal(day4.current.site_rank, null);
  assert.equal(day4.current.profile.hardcore_points, 15);
  assert.equal(day4.coverage.site_rank.status, 'unavailable');
  assert.equal(day4.comparisons.day.deltas.site_rank, null);
  t.db.close();
});
test('site rank API requests only summary metadata and validates identity and nullable rank', async () => {
  const db = openRA(':memory:'), orig = globalThis.fetch;
  const api = new RAApi(db, { username: account, key: 'fixture' });
  function mock(body: unknown) {
    db.prepare('UPDATE request_state SET next_at=NULL').run();
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, '/API/API_GetUserSummary.php');
      assert.equal(url.searchParams.get('g'), '0');
      assert.equal(url.searchParams.get('a'), '0');
      return Response.json(body);
    };
  }
  try {
    mock({ ULID: account, Rank: 10, TotalRanked: 200 });
    assert.deepEqual(await api.siteRank(), { site_rank: 10, total_ranked: 200, site_rank_percent: 5 });
    mock({ ULID: account, Rank: null, TotalRanked: 200 });
    assert.equal((await api.siteRank()).site_rank_percent, null);
    mock({ ULID: account, Rank: 201, TotalRanked: 200 });
    await assert.rejects(api.siteRank(), /incomplete_response/);
    mock({ ULID: '00000000000000000000000000', Rank: 10, TotalRanked: 200 });
    await assert.rejects(api.siteRank(), /incomplete_response/);
  } finally {
    globalThis.fetch=orig;
    db.close();
  }
});
