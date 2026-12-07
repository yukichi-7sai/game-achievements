-- Steam profile history v6. Observation membership is distinct from immutable values.
-- All stored facts have typed columns. Store catalog rows deliberately have no snapshot ID.
CREATE TABLE snapshots (
  id INTEGER PRIMARY KEY, steamid TEXT NOT NULL, day_jst TEXT NOT NULL, started_at TEXT NOT NULL,
  finished_at TEXT, status TEXT NOT NULL CHECK(status IN ('running','complete','partial','failed','interrupted'))
) STRICT;
CREATE UNIQUE INDEX one_profile_per_day ON snapshots(steamid,day_jst) WHERE status IN ('running','complete','partial');
CREATE INDEX account_history ON snapshots(steamid,day_jst DESC,id DESC);
CREATE INDEX published_by_finish ON snapshots(steamid,finished_at DESC,id DESC) WHERE status IN ('complete','partial');
CREATE TABLE capture_sections (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, section TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ok','partial','unavailable')),
  reason TEXT, expected INTEGER, received INTEGER, observed_at TEXT NOT NULL, PRIMARY KEY(snapshot_id,section)
) STRICT, WITHOUT ROWID;
CREATE TABLE level_states (
  id INTEGER PRIMARY KEY, level INTEGER NOT NULL, xp INTEGER NOT NULL, UNIQUE(level,xp)
) STRICT;
CREATE TABLE snapshot_levels (
  snapshot_id INTEGER PRIMARY KEY REFERENCES snapshots, state_id INTEGER NOT NULL REFERENCES level_states
) STRICT;
CREATE VIEW levels AS SELECT s.snapshot_id,v.level,v.xp FROM snapshot_levels s JOIN level_states v ON v.id=s.state_id;
CREATE TABLE game_states (
  appid INTEGER NOT NULL, revision INTEGER NOT NULL, name TEXT NOT NULL,
  minutes INTEGER NOT NULL, last_played_at TEXT, community_stats INTEGER NOT NULL CHECK(community_stats IN (0,1)),
  windows_minutes INTEGER, mac_minutes INTEGER, linux_minutes INTEGER, deck_minutes INTEGER,
  playtime_2weeks_minutes INTEGER CHECK(playtime_2weeks_minutes>=0), PRIMARY KEY(appid,revision)
) STRICT, WITHOUT ROWID;
CREATE INDEX game_states_by_minutes ON game_states(appid,minutes);
CREATE TABLE snapshot_games (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, appid INTEGER NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY(snapshot_id,appid), FOREIGN KEY(appid,revision) REFERENCES game_states
) STRICT, WITHOUT ROWID;
CREATE VIEW games AS SELECT s.snapshot_id,s.appid,v.name,v.minutes,v.last_played_at,v.community_stats,
    v.windows_minutes,v.mac_minutes,v.linux_minutes,v.deck_minutes,v.playtime_2weeks_minutes
  FROM snapshot_games s JOIN game_states v USING(appid,revision);
CREATE TABLE wishlist_states (
  appid INTEGER NOT NULL, revision INTEGER NOT NULL, priority INTEGER, added_at TEXT, PRIMARY KEY(appid,revision)
) STRICT, WITHOUT ROWID;
CREATE TABLE snapshot_wishlist (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, appid INTEGER NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY(snapshot_id,appid), FOREIGN KEY(appid,revision) REFERENCES wishlist_states
) STRICT, WITHOUT ROWID;
CREATE VIEW wishlist AS SELECT s.snapshot_id,s.appid,v.priority,v.added_at
  FROM snapshot_wishlist s JOIN wishlist_states v USING(appid,revision);
CREATE TABLE badge_states (
  badge_key TEXT NOT NULL, revision INTEGER NOT NULL, badge_id INTEGER NOT NULL, appid INTEGER,
  border INTEGER NOT NULL, level INTEGER NOT NULL, xp INTEGER, completed_at TEXT, PRIMARY KEY(badge_key,revision)
) STRICT, WITHOUT ROWID;
CREATE TABLE snapshot_badges (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, badge_key TEXT NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY(snapshot_id,badge_key), FOREIGN KEY(badge_key,revision) REFERENCES badge_states
) STRICT, WITHOUT ROWID;
CREATE VIEW badges AS SELECT s.snapshot_id,s.badge_key,v.badge_id,v.appid,v.border,v.level,v.xp,v.completed_at
  FROM snapshot_badges s JOIN badge_states v USING(badge_key,revision);
CREATE TABLE card_states (
  card_key TEXT NOT NULL, revision INTEGER NOT NULL, appid INTEGER, name TEXT NOT NULL,
  foil INTEGER NOT NULL CHECK(foil IN (0,1)), quantity INTEGER NOT NULL CHECK(quantity>0), PRIMARY KEY(card_key,revision)
) STRICT, WITHOUT ROWID;
CREATE TABLE snapshot_cards (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, card_key TEXT NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY(snapshot_id,card_key), FOREIGN KEY(card_key,revision) REFERENCES card_states
) STRICT, WITHOUT ROWID;
CREATE VIEW cards AS SELECT s.snapshot_id,s.card_key,v.appid,v.name,v.foil,v.quantity
  FROM snapshot_cards s JOIN card_states v USING(card_key,revision);

CREATE TABLE catalog (
  appid INTEGER PRIMARY KEY, name TEXT NOT NULL, checked_at TEXT NOT NULL,
  artwork_checked INTEGER NOT NULL CHECK(artwork_checked IN (0,1)), logo_checked_at TEXT
) STRICT;
CREATE TABLE catalog_artwork (
  appid INTEGER NOT NULL REFERENCES catalog ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('cover','wide_cover','logo','background')), url TEXT NOT NULL,
  PRIMARY KEY(appid,kind)
) STRICT, WITHOUT ROWID;
CREATE TABLE franchises (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE) STRICT;
CREATE TABLE catalog_franchises (
  appid INTEGER NOT NULL REFERENCES catalog ON DELETE CASCADE, position INTEGER NOT NULL,
  franchise_id INTEGER NOT NULL REFERENCES franchises, PRIMARY KEY(appid,position)
) STRICT, WITHOUT ROWID;
CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT) STRICT;
CREATE TABLE catalog_tags (
  appid INTEGER NOT NULL REFERENCES catalog ON DELETE CASCADE, position INTEGER NOT NULL, tag_id INTEGER NOT NULL REFERENCES tags,
  name_observed INTEGER NOT NULL CHECK(name_observed IN (0,1)), PRIMARY KEY(appid,position)
) STRICT, WITHOUT ROWID;

-- Schema versions stay addressable. Some APIs supply achievements without a group definition.
CREATE TABLE achievement_definitions (
  id INTEGER PRIMARY KEY, appid INTEGER NOT NULL, schema_hash TEXT NOT NULL, UNIQUE(appid,schema_hash), UNIQUE(id,appid)
) STRICT;
CREATE TABLE defined_achievements (
  definition_id INTEGER NOT NULL REFERENCES achievement_definitions, internal_key INTEGER NOT NULL, internal_name TEXT NOT NULL,
  localized_name TEXT, localized_desc TEXT, groupid INTEGER NOT NULL, archived INTEGER NOT NULL CHECK(archived IN (0,1)),
  hidden INTEGER CHECK(hidden IN (0,1)), PRIMARY KEY(definition_id,internal_key), UNIQUE(definition_id,internal_name)
) STRICT, WITHOUT ROWID;
CREATE TABLE defined_groups (
  definition_id INTEGER NOT NULL REFERENCES achievement_definitions, groupid INTEGER NOT NULL, localized_name TEXT,
  dlcappid INTEGER, archived INTEGER CHECK(archived IN (0,1)), developeronly INTEGER CHECK(developeronly IN (0,1)),
  ispublic INTEGER CHECK(ispublic IN (0,1)), total_achievements INTEGER, completion_achievements INTEGER,
  PRIMARY KEY(definition_id,groupid)
) STRICT, WITHOUT ROWID;
CREATE TABLE player_states (
  definition_id INTEGER NOT NULL REFERENCES achievement_definitions, revision INTEGER NOT NULL, fingerprint BLOB NOT NULL,
  PRIMARY KEY(definition_id,revision), UNIQUE(definition_id,fingerprint)
) STRICT, WITHOUT ROWID;
-- Only changed per-key values consume a new row, including explicit false / zero / unknown.
CREATE TABLE player_achievement_values (
  definition_id INTEGER NOT NULL, internal_key INTEGER NOT NULL, revision INTEGER NOT NULL,
  unlocked INTEGER NOT NULL CHECK(unlocked IN (0,1)), unlock_time INTEGER, progress_int INTEGER, progress_float REAL,
  PRIMARY KEY(definition_id,internal_key,revision), FOREIGN KEY(definition_id,internal_key) REFERENCES defined_achievements
) STRICT, WITHOUT ROWID;
CREATE TABLE player_group_values (
  definition_id INTEGER NOT NULL, groupid INTEGER NOT NULL, revision INTEGER NOT NULL,
  is_achievable INTEGER NOT NULL CHECK(is_achievable IN (0,1)), is_completed INTEGER NOT NULL CHECK(is_completed IN (0,1)),
  completed_achievements INTEGER NOT NULL, time_completed INTEGER, PRIMARY KEY(definition_id,groupid,revision),
  FOREIGN KEY(definition_id,groupid) REFERENCES defined_groups
) STRICT, WITHOUT ROWID;
CREATE TABLE player_achievements (
  definition_id INTEGER NOT NULL, revision INTEGER NOT NULL, internal_key INTEGER NOT NULL, value_revision INTEGER NOT NULL,
  PRIMARY KEY(definition_id,revision,internal_key), FOREIGN KEY(definition_id,revision) REFERENCES player_states,
  FOREIGN KEY(definition_id,internal_key,value_revision) REFERENCES player_achievement_values
) STRICT, WITHOUT ROWID;
CREATE TABLE player_groups (
  definition_id INTEGER NOT NULL, revision INTEGER NOT NULL, groupid INTEGER NOT NULL, value_revision INTEGER NOT NULL,
  PRIMARY KEY(definition_id,revision,groupid), FOREIGN KEY(definition_id,revision) REFERENCES player_states,
  FOREIGN KEY(definition_id,groupid,value_revision) REFERENCES player_group_values
) STRICT, WITHOUT ROWID;
CREATE TABLE achievement_games (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, appid INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ok','no_schema','unavailable')), reason TEXT, definition_id INTEGER, revision INTEGER,
  observed_at TEXT NOT NULL, PRIMARY KEY(snapshot_id,appid),
  FOREIGN KEY(definition_id,appid) REFERENCES achievement_definitions(id,appid),
  FOREIGN KEY(definition_id,revision) REFERENCES player_states,
  CHECK((status='ok' AND definition_id IS NOT NULL AND revision IS NOT NULL) OR
        (status!='ok' AND definition_id IS NULL AND revision IS NULL))
) STRICT, WITHOUT ROWID;
CREATE TABLE achievement_icon_checks (
  definition_id INTEGER PRIMARY KEY REFERENCES achievement_definitions, snapshot_id INTEGER NOT NULL REFERENCES snapshots
) STRICT;
CREATE TABLE icon_roots (id INTEGER PRIMARY KEY, prefix TEXT NOT NULL UNIQUE) STRICT;
CREATE TABLE icon_files (
  id INTEGER PRIMARY KEY, root_id INTEGER NOT NULL REFERENCES icon_roots, filename TEXT NOT NULL, UNIQUE(root_id,filename)
) STRICT;
CREATE TABLE achievement_icons (
  definition_id INTEGER NOT NULL REFERENCES achievement_icon_checks, internal_key INTEGER NOT NULL,
  icon_id INTEGER REFERENCES icon_files, gray_id INTEGER REFERENCES icon_files, PRIMARY KEY(definition_id,internal_key),
  FOREIGN KEY(definition_id,internal_key) REFERENCES defined_achievements, CHECK(icon_id IS NOT NULL OR gray_id IS NOT NULL)
) STRICT, WITHOUT ROWID;
CREATE TABLE global_rate_sets (
  appid INTEGER NOT NULL, revision INTEGER NOT NULL, fingerprint BLOB NOT NULL,
  PRIMARY KEY(appid,revision), UNIQUE(appid,fingerprint)
) STRICT, WITHOUT ROWID;
CREATE TABLE global_rate_values (
  appid INTEGER NOT NULL, revision INTEGER NOT NULL, api_name TEXT NOT NULL, percent REAL NOT NULL CHECK(percent BETWEEN 0 AND 100),
  PRIMARY KEY(appid,revision,api_name), FOREIGN KEY(appid,revision) REFERENCES global_rate_sets
) STRICT, WITHOUT ROWID;
CREATE TABLE achievement_global_rates (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, appid INTEGER NOT NULL, observed_at TEXT NOT NULL, revision INTEGER, reason TEXT,
  source TEXT NOT NULL CHECK(source IN ('definitions','global_api')), PRIMARY KEY(snapshot_id,appid),
  FOREIGN KEY(appid,revision) REFERENCES global_rate_sets, CHECK((revision IS NULL) != (reason IS NULL))
) STRICT, WITHOUT ROWID;
CREATE INDEX global_rates_by_app ON achievement_global_rates(appid,snapshot_id DESC);
CREATE TABLE first_completions (
  steamid TEXT NOT NULL, appid INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('game','set')), group_id INTEGER NOT NULL,
  observed_at TEXT NOT NULL, PRIMARY KEY(steamid,appid,kind,group_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE host_backoff (host TEXT PRIMARY KEY, resume_at TEXT NOT NULL) STRICT, WITHOUT ROWID;
PRAGMA user_version=6;
