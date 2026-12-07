-- Observations record WHEN a successful response was measured. A part can point at
-- an older observation without changing its age or turning a failed request into zero.
CREATE TABLE accounts (alias TEXT PRIMARY KEY COLLATE NOCASE, ulid TEXT NOT NULL) STRICT;
CREATE TABLE snapshots (
  id INTEGER PRIMARY KEY, account TEXT NOT NULL, day_jst TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('baseline','daily')),
  started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL CHECK(status IN ('running','complete','partial','failed','interrupted'))
) STRICT;
CREATE UNIQUE INDEX daily_runs ON snapshots(account,day_jst,kind) WHERE status IN ('running','complete','partial');
CREATE INDEX by_account_time ON snapshots(account,id DESC);
CREATE TABLE observations (
  id INTEGER PRIMARY KEY, snapshot_id INTEGER NOT NULL REFERENCES snapshots,
  section TEXT NOT NULL CHECK(section IN ('profile','site_rank','games','recent','awards','want_to_play','game_detail','leaderboards')),
  game_id INTEGER NOT NULL, observed_at TEXT NOT NULL,
  CHECK((game_id > 0 AND section IN ('game_detail','leaderboards')) OR (game_id=0 AND section NOT IN ('game_detail','leaderboards'))),
  UNIQUE(snapshot_id,section,game_id)
) STRICT;
CREATE INDEX previous_observations ON observations(section,game_id,snapshot_id DESC);
CREATE TABLE parts (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, section TEXT NOT NULL, game_id INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('fresh','cached','unavailable')), reason TEXT,
  observation_id INTEGER REFERENCES observations, PRIMARY KEY(snapshot_id,section,game_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE leaderboard_events (
  id INTEGER PRIMARY KEY, account TEXT NOT NULL, game_id INTEGER NOT NULL, kind TEXT NOT NULL, earned_at TEXT NOT NULL,
  first_snapshot INTEGER NOT NULL REFERENCES snapshots, checked_observation INTEGER REFERENCES observations,
  UNIQUE(account,game_id,kind,earned_at)
) STRICT;
CREATE INDEX due_events ON leaderboard_events(account,game_id,earned_at,kind)
  WHERE checked_observation IS NULL AND kind<>'baseline';
CREATE INDEX checked_events ON leaderboard_events(checked_observation) WHERE checked_observation IS NOT NULL;
CREATE TABLE request_state (id INTEGER PRIMARY KEY CHECK(id=1), next_at TEXT, retry_at TEXT) STRICT;
INSERT INTO request_state(id) VALUES (1);

-- An immutable version records the labels observed at the time. Corrected names
-- and descriptions must never rewrite older reports. Game lists share this catalog.
CREATE TABLE console_versions (
  id INTEGER PRIMARY KEY, console_id INTEGER NOT NULL, name TEXT NOT NULL, UNIQUE(console_id,name)
) STRICT;
CREATE TABLE game_versions (
  id INTEGER PRIMARY KEY, game_id INTEGER NOT NULL, title TEXT NOT NULL, console_version INTEGER NOT NULL REFERENCES console_versions,
  UNIQUE(game_id,title,console_version)
) STRICT;
CREATE TABLE progress_states (
  id INTEGER PRIMARY KEY, game_version INTEGER NOT NULL REFERENCES game_versions,
  total INTEGER NOT NULL CHECK(total>=0), unlocked INTEGER NOT NULL CHECK(unlocked>=0), hardcore INTEGER NOT NULL CHECK(hardcore>=0),
  last_unlock_at TEXT CHECK(last_unlock_at<>''), highest_award TEXT, award_at TEXT CHECK(award_at<>'')
) STRICT;
CREATE UNIQUE INDEX distinct_progress_states ON progress_states(game_version,total,unlocked,hardcore,
  coalesce(last_unlock_at,''),highest_award IS NULL,coalesce(highest_award,''),coalesce(award_at,''));
CREATE TABLE recent_states (
  id INTEGER PRIMARY KEY, game_version INTEGER NOT NULL REFERENCES game_versions, last_played_at TEXT NOT NULL,
  UNIQUE(game_version,last_played_at)
) STRICT;
CREATE TABLE award_states (
  id INTEGER PRIMARY KEY, type TEXT NOT NULL, data INTEGER NOT NULL, extra INTEGER CHECK(extra>=0),
  title TEXT NOT NULL, console TEXT, earned_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX distinct_award_states ON award_states(type,data,earned_at,coalesce(extra,-1),title,console IS NULL,coalesce(console,''));

CREATE TABLE achievement_definitions (
  id INTEGER PRIMARY KEY, achievement_id INTEGER NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
  points INTEGER NOT NULL CHECK(points>=0), type TEXT
) STRICT;
-- Look up variants by the external ID rather than indexing every full description.
CREATE INDEX by_achievement ON achievement_definitions(achievement_id);
CREATE TABLE achievement_states (
  id INTEGER PRIMARY KEY, definition_id INTEGER NOT NULL REFERENCES achievement_definitions,
  unlocked_at TEXT CHECK(unlocked_at<>''), hardcore_at TEXT CHECK(hardcore_at<>'')
) STRICT;
CREATE UNIQUE INDEX distinct_achievement_states ON achievement_states(definition_id,coalesce(unlocked_at,''),coalesce(hardcore_at,''));
CREATE TABLE board_definitions (
  id INTEGER PRIMARY KEY, board_id INTEGER NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL,
  format TEXT NOT NULL, lower_is_better INTEGER NOT NULL CHECK(lower_is_better IN (0,1))
) STRICT;
CREATE INDEX by_board ON board_definitions(board_id);
CREATE TABLE board_entries (
  id INTEGER PRIMARY KEY, definition_id INTEGER NOT NULL REFERENCES board_definitions, rank INTEGER NOT NULL CHECK(rank>0),
  score INTEGER NOT NULL, formatted_score TEXT NOT NULL, entry_updated_at TEXT NOT NULL,
  UNIQUE(definition_id,rank,score,formatted_score,entry_updated_at)
) STRICT;

-- Each typed list owns one ordered vector of references, shared by every
-- observation with identical membership/order. Digests index the vector only;
-- all individual values live in normal columns and can be queried without decoding.
CREATE TABLE progress_lists (
  id INTEGER PRIMARY KEY, fingerprint BLOB NOT NULL UNIQUE CHECK(length(fingerprint)=32)
) STRICT;
CREATE TABLE progress_members (
  list_id INTEGER NOT NULL REFERENCES progress_lists ON DELETE CASCADE, position INTEGER NOT NULL CHECK(position>=0),
  item_id INTEGER NOT NULL REFERENCES progress_states, PRIMARY KEY(list_id,position)
) STRICT, WITHOUT ROWID;
CREATE TABLE recent_lists (
  id INTEGER PRIMARY KEY, fingerprint BLOB NOT NULL UNIQUE CHECK(length(fingerprint)=32)
) STRICT;
CREATE TABLE recent_members (
  list_id INTEGER NOT NULL REFERENCES recent_lists ON DELETE CASCADE, position INTEGER NOT NULL CHECK(position>=0),
  item_id INTEGER NOT NULL REFERENCES recent_states, PRIMARY KEY(list_id,position)
) STRICT, WITHOUT ROWID;
CREATE TABLE wish_lists (
  id INTEGER PRIMARY KEY, fingerprint BLOB NOT NULL UNIQUE CHECK(length(fingerprint)=32)
) STRICT;
CREATE TABLE wish_members (
  list_id INTEGER NOT NULL REFERENCES wish_lists ON DELETE CASCADE, position INTEGER NOT NULL CHECK(position>=0),
  item_id INTEGER NOT NULL REFERENCES game_versions, PRIMARY KEY(list_id,position)
) STRICT, WITHOUT ROWID;
CREATE TABLE award_lists (
  id INTEGER PRIMARY KEY, fingerprint BLOB NOT NULL UNIQUE CHECK(length(fingerprint)=32)
) STRICT;
CREATE TABLE award_members (
  list_id INTEGER NOT NULL REFERENCES award_lists ON DELETE CASCADE, position INTEGER NOT NULL CHECK(position>=0),
  item_id INTEGER NOT NULL REFERENCES award_states, PRIMARY KEY(list_id,position)
) STRICT, WITHOUT ROWID;
CREATE TABLE achievement_lists (
  id INTEGER PRIMARY KEY, fingerprint BLOB NOT NULL UNIQUE CHECK(length(fingerprint)=32)
) STRICT;
CREATE TABLE achievement_members (
  list_id INTEGER NOT NULL REFERENCES achievement_lists ON DELETE CASCADE, position INTEGER NOT NULL CHECK(position>=0),
  item_id INTEGER NOT NULL REFERENCES achievement_states, PRIMARY KEY(list_id,position)
) STRICT, WITHOUT ROWID;
CREATE TABLE board_lists (
  id INTEGER PRIMARY KEY, fingerprint BLOB NOT NULL UNIQUE CHECK(length(fingerprint)=32)
) STRICT;
CREATE TABLE board_members (
  list_id INTEGER NOT NULL REFERENCES board_lists ON DELETE CASCADE, position INTEGER NOT NULL CHECK(position>=0),
  item_id INTEGER NOT NULL REFERENCES board_entries, PRIMARY KEY(list_id,position)
) STRICT, WITHOUT ROWID;

CREATE TABLE profile_observations (
  observation_id INTEGER PRIMARY KEY REFERENCES observations ON DELETE CASCADE, username TEXT NOT NULL, ulid TEXT NOT NULL,
  hardcore_points INTEGER NOT NULL CHECK(hardcore_points>=0), casual_points INTEGER NOT NULL CHECK(casual_points>=0),
  retro_points INTEGER NOT NULL CHECK(retro_points>=0)
) STRICT;
CREATE TABLE rank_observations (
  observation_id INTEGER PRIMARY KEY REFERENCES observations ON DELETE CASCADE,
  site_rank INTEGER CHECK(site_rank>0), total_ranked INTEGER NOT NULL CHECK(total_ranked>=0),
  CHECK(site_rank<=total_ranked)
) STRICT;
CREATE TABLE progress_observations (
  observation_id INTEGER PRIMARY KEY REFERENCES observations ON DELETE CASCADE, list_id INTEGER NOT NULL REFERENCES progress_lists
) STRICT;
CREATE TABLE recent_observations (
  observation_id INTEGER PRIMARY KEY REFERENCES observations ON DELETE CASCADE, list_id INTEGER NOT NULL REFERENCES recent_lists
) STRICT;
CREATE TABLE wish_observations (
  observation_id INTEGER PRIMARY KEY REFERENCES observations ON DELETE CASCADE, list_id INTEGER NOT NULL REFERENCES wish_lists
) STRICT;
CREATE TABLE award_observations (
  observation_id INTEGER PRIMARY KEY REFERENCES observations ON DELETE CASCADE, list_id INTEGER NOT NULL REFERENCES award_lists,
  total INTEGER NOT NULL CHECK(total>=0), hidden INTEGER NOT NULL CHECK(hidden>=0), mastered INTEGER NOT NULL CHECK(mastered>=0),
  completed INTEGER NOT NULL CHECK(completed>=0), beaten_hardcore INTEGER NOT NULL CHECK(beaten_hardcore>=0),
  beaten_casual INTEGER NOT NULL CHECK(beaten_casual>=0), event INTEGER NOT NULL CHECK(event>=0), site INTEGER NOT NULL CHECK(site>=0)
) STRICT;
CREATE TABLE detail_observations (
  observation_id INTEGER PRIMARY KEY REFERENCES observations ON DELETE CASCADE, list_id INTEGER NOT NULL REFERENCES achievement_lists,
  title TEXT NOT NULL, parent_game_id INTEGER, play_seconds INTEGER CHECK(play_seconds>=0)
) STRICT;
CREATE TABLE detail_activity (
  observation_id INTEGER PRIMARY KEY REFERENCES detail_observations ON DELETE CASCADE,
  total INTEGER, unlocked INTEGER, hardcore INTEGER, last_unlock_at TEXT, last_played_at TEXT, highest_award TEXT, award_at TEXT
) STRICT;
CREATE TABLE board_observations (
  observation_id INTEGER PRIMARY KEY REFERENCES observations ON DELETE CASCADE, list_id INTEGER NOT NULL REFERENCES board_lists,
  -- NULL means that the upstream evidence did not establish whether boards exist.
  leaderboards_available INTEGER CHECK(leaderboards_available IN (0,1)),
  legacy_array INTEGER NOT NULL CHECK(legacy_array IN (0,1)), triggers_known INTEGER NOT NULL CHECK(triggers_known IN (0,1))
) STRICT;
CREATE TABLE board_triggers (
  observation_id INTEGER NOT NULL REFERENCES board_observations ON DELETE CASCADE,
  position INTEGER NOT NULL CHECK(position>=0), event_id INTEGER NOT NULL REFERENCES leaderboard_events,
  PRIMARY KEY(observation_id,position)
) STRICT, WITHOUT ROWID;

PRAGMA application_id=1380012098;
PRAGMA user_version=2;
