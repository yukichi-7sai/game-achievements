CREATE TABLE accounts (alias TEXT PRIMARY KEY COLLATE NOCASE, ulid TEXT NOT NULL) STRICT;
CREATE TABLE snapshots (
  id INTEGER PRIMARY KEY, account TEXT NOT NULL, day_jst TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('baseline','daily')),
  started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL CHECK(status IN ('running','complete','partial','failed','interrupted'))
) STRICT;
CREATE UNIQUE INDEX daily_runs ON snapshots(account,day_jst,kind) WHERE status IN ('running','complete','partial');
CREATE INDEX by_account_time ON snapshots(account,id DESC);

-- One complete API result (all pages) per section/game; daily snapshots can refer to an older observation.
CREATE TABLE observations (
  id INTEGER PRIMARY KEY, snapshot_id INTEGER NOT NULL REFERENCES snapshots, section TEXT NOT NULL, game_id INTEGER NOT NULL,
  observed_at TEXT NOT NULL, marker TEXT, payload TEXT NOT NULL CHECK(json_valid(payload)),
  UNIQUE(snapshot_id,section,game_id)
) STRICT;
CREATE INDEX previous_observations ON observations(section,game_id,snapshot_id DESC);
CREATE TABLE parts (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, section TEXT NOT NULL, game_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('fresh','cached','unavailable')), reason TEXT,
  observation_id INTEGER REFERENCES observations, PRIMARY KEY(snapshot_id,section,game_id)
) STRICT;
-- Each distinct award (or a game's one-time baseline) requests a leaderboard check.
-- A successful, possibly empty result consumes all pending events for that game in one commit.
CREATE TABLE leaderboard_events (
  account TEXT NOT NULL, game_id INTEGER NOT NULL, kind TEXT NOT NULL, earned_at TEXT NOT NULL,
  first_snapshot INTEGER NOT NULL REFERENCES snapshots, checked_observation INTEGER REFERENCES observations,
  PRIMARY KEY(account,game_id,kind,earned_at)
) STRICT;
CREATE INDEX due_events ON leaderboard_events(account,game_id) WHERE checked_observation IS NULL;
CREATE TABLE request_state (id INTEGER PRIMARY KEY CHECK(id=1), next_at TEXT, retry_at TEXT) STRICT;
INSERT INTO request_state(id) VALUES (1);
PRAGMA application_id=1380012098;
PRAGMA user_version=1;
