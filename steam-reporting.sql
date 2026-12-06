-- Additive analytics objects, compatible with Steam v4.
CREATE INDEX IF NOT EXISTS games_by_app ON games(appid,snapshot_id);
CREATE INDEX IF NOT EXISTS published_by_finish ON snapshots(steamid,finished_at DESC,id DESC)
  WHERE status IN ('complete','partial');

-- One row per observed owned game. Compare only with the exact preceding JST day.
CREATE VIEW IF NOT EXISTS daily_game_playtime AS
SELECT s.steamid,s.day_jst,g.snapshot_id,g.appid,g.name,g.minutes AS total_minutes,
       prev.id AS baseline_snapshot_id,pg.minutes AS baseline_minutes,
       CASE WHEN coverage.status='ok' AND g.minutes>=pg.minutes THEN g.minutes-pg.minutes END AS increase_minutes,
       CASE WHEN prev.id IS NULL THEN 'no_baseline'
            WHEN coverage.status IS NOT 'ok' THEN 'baseline_library_unavailable'
            WHEN pg.appid IS NULL THEN 'added'
            WHEN g.minutes<pg.minutes THEN 'counter_decreased'
            ELSE 'compared' END AS comparison_status
FROM games g JOIN snapshots s ON s.id=g.snapshot_id
JOIN capture_sections library ON library.snapshot_id=s.id AND library.section='games' AND library.status='ok'
LEFT JOIN snapshots prev ON prev.steamid=s.steamid AND prev.day_jst=date(s.day_jst,'-1 day')
                        AND prev.status IN ('complete','partial')
LEFT JOIN capture_sections coverage ON coverage.snapshot_id=prev.id AND coverage.section='games'
LEFT JOIN games pg ON pg.snapshot_id=prev.id AND pg.appid=g.appid
WHERE s.status IN ('complete','partial');
