-- One row per observed owned game. Compare only with the exact preceding JST day.
-- Probe its membership and state directly: LEFT JOIN of the composed games view
-- can materialize the entire archive even when only one game/day was requested.
CREATE VIEW IF NOT EXISTS daily_game_playtime AS
SELECT s.steamid,s.day_jst,m.snapshot_id,m.appid,g.name,g.minutes AS total_minutes,
       prev.id AS baseline_snapshot_id,pg.minutes AS baseline_minutes,
       CASE WHEN coverage.status='ok' AND g.minutes>=pg.minutes THEN g.minutes-pg.minutes END AS increase_minutes,
       CASE WHEN prev.id IS NULL THEN 'no_baseline'
            WHEN coverage.status IS NOT 'ok' THEN 'baseline_library_unavailable'
            WHEN pm.appid IS NULL THEN 'added'
            WHEN g.minutes<pg.minutes THEN 'counter_decreased'
            ELSE 'compared' END AS comparison_status
FROM snapshot_games m JOIN game_states g ON g.appid=m.appid AND g.revision=m.revision
JOIN snapshots s ON s.id=m.snapshot_id
JOIN capture_sections library ON library.snapshot_id=s.id AND library.section='games' AND library.status='ok'
LEFT JOIN snapshots prev ON prev.steamid=s.steamid AND prev.day_jst=date(s.day_jst,'-1 day')
                        AND prev.status IN ('complete','partial')
LEFT JOIN capture_sections coverage ON coverage.snapshot_id=prev.id AND coverage.section='games'
LEFT JOIN snapshot_games pm ON pm.snapshot_id=prev.id AND pm.appid=m.appid
LEFT JOIN game_states pg ON pg.appid=pm.appid AND pg.revision=pm.revision
WHERE s.status IN ('complete','partial');
