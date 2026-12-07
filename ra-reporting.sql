CREATE INDEX IF NOT EXISTS published_by_day ON snapshots(account,day_jst,id DESC)
  WHERE status IN ('complete','partial');
CREATE INDEX IF NOT EXISTS published_by_finish ON snapshots(account,finished_at DESC,id DESC)
  WHERE status IN ('complete','partial');
-- Per-game detail/check provenance, in report order without a table scan or sort.
CREATE INDEX IF NOT EXISTS parts_by_snapshot_game ON parts(snapshot_id,game_id,section) WHERE game_id>0;
-- Historical milestone list, already ordered for reports; also bounds account-specific scans.
CREATE INDEX IF NOT EXISTS milestone_history ON leaderboard_events(account,earned_at DESC,game_id,kind)
  WHERE kind<>'baseline';
