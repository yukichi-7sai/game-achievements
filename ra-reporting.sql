-- Additive analytics objects, compatible with RetroAchievements v1.
CREATE INDEX IF NOT EXISTS published_by_day ON snapshots(account,day_jst,id DESC)
  WHERE status IN ('complete','partial');
CREATE INDEX IF NOT EXISTS published_by_finish ON snapshots(account,finished_at DESC,id DESC)
  WHERE status IN ('complete','partial');
