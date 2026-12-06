-- Steam profile history v5. Dates ending in _at are ISO 8601 UTC, day_jst is a local calendar date.
-- Disjoint file from the earlier single-table playtime database.
CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY, steamid TEXT NOT NULL, day_jst TEXT NOT NULL, started_at TEXT NOT NULL,
  finished_at TEXT, status TEXT NOT NULL CHECK(status IN ('running','complete','partial','failed','interrupted'))
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_profile_per_day ON snapshots(steamid,day_jst)
  WHERE status IN ('running','complete','partial');
CREATE INDEX IF NOT EXISTS account_history ON snapshots(steamid,day_jst DESC,id DESC);

CREATE TABLE IF NOT EXISTS capture_sections (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, section TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ok','partial','unavailable')),
  reason TEXT, expected INTEGER, received INTEGER, observed_at TEXT NOT NULL,
  PRIMARY KEY(snapshot_id,section)
) STRICT;
CREATE TABLE IF NOT EXISTS levels (
  snapshot_id INTEGER PRIMARY KEY REFERENCES snapshots, level INTEGER NOT NULL, xp INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS games (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, appid INTEGER NOT NULL, name TEXT NOT NULL,
  minutes INTEGER NOT NULL, last_played_at TEXT, community_stats INTEGER NOT NULL,
  windows_minutes INTEGER, mac_minutes INTEGER, linux_minutes INTEGER, deck_minutes INTEGER,
  playtime_2weeks_minutes INTEGER CHECK(playtime_2weeks_minutes>=0),
  PRIMARY KEY(snapshot_id,appid)
) STRICT;
CREATE TABLE IF NOT EXISTS wishlist (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, appid INTEGER NOT NULL, priority INTEGER, added_at TEXT,
  PRIMARY KEY(snapshot_id,appid)
) STRICT;
CREATE TABLE IF NOT EXISTS badges (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, badge_key TEXT NOT NULL, badge_id INTEGER NOT NULL,
  appid INTEGER, border INTEGER NOT NULL, level INTEGER NOT NULL, xp INTEGER, completed_at TEXT,
  PRIMARY KEY(snapshot_id,badge_key)
) STRICT;
CREATE TABLE IF NOT EXISTS cards (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, card_key TEXT NOT NULL, appid INTEGER,
  name TEXT NOT NULL, foil INTEGER NOT NULL CHECK(foil IN (0,1)), quantity INTEGER NOT NULL CHECK(quantity>0),
  PRIMARY KEY(snapshot_id,card_key)
) STRICT;
-- Store titles, franchises and tags can arrive independently of the complete library/wishlist.
CREATE TABLE IF NOT EXISTS catalog (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, appid INTEGER NOT NULL, name TEXT NOT NULL,
  franchises TEXT NOT NULL CHECK(json_valid(franchises)), tags TEXT NOT NULL CHECK(json_valid(tags)), checked_at TEXT NOT NULL,
  artwork_checked INTEGER NOT NULL DEFAULT 0 CHECK(artwork_checked IN (0,1)), logo_checked_at TEXT,
  PRIMARY KEY(snapshot_id,appid)
) STRICT;
CREATE INDEX IF NOT EXISTS catalog_by_app ON catalog(appid,checked_at DESC,snapshot_id DESC);

CREATE TABLE IF NOT EXISTS artwork_urls (
  id INTEGER PRIMARY KEY, url TEXT NOT NULL UNIQUE
) STRICT;
CREATE TABLE IF NOT EXISTS catalog_artwork (
  snapshot_id INTEGER NOT NULL, appid INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('cover','wide_cover','logo','background')),
  artwork_id INTEGER NOT NULL REFERENCES artwork_urls,
  PRIMARY KEY(snapshot_id,appid,kind),
  FOREIGN KEY(snapshot_id,appid) REFERENCES catalog(snapshot_id,appid) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS catalog_artwork_by_url ON catalog_artwork(artwork_id);
CREATE VIEW IF NOT EXISTS catalog_details AS
  SELECT c.snapshot_id,c.appid,c.name,c.franchises,c.tags,c.checked_at,c.artwork_checked,c.logo_checked_at,
         cover.url AS cover_art_url, wide.url AS wide_cover_art_url, logo.url AS logo_url, bg.url AS background_url
  FROM catalog c
  LEFT JOIN catalog_artwork ca ON ca.snapshot_id=c.snapshot_id AND ca.appid=c.appid AND ca.kind='cover'
  LEFT JOIN artwork_urls cover ON cover.id=ca.artwork_id
  LEFT JOIN catalog_artwork wa ON wa.snapshot_id=c.snapshot_id AND wa.appid=c.appid AND wa.kind='wide_cover'
  LEFT JOIN artwork_urls wide ON wide.id=wa.artwork_id
  LEFT JOIN catalog_artwork la ON la.snapshot_id=c.snapshot_id AND la.appid=c.appid AND la.kind='logo'
  LEFT JOIN artwork_urls logo ON logo.id=la.artwork_id
  LEFT JOIN catalog_artwork ba ON ba.snapshot_id=c.snapshot_id AND ba.appid=c.appid AND ba.kind='background'
  LEFT JOIN artwork_urls bg ON bg.id=ba.artwork_id;

-- Keep the Japanese definition actually used for each app. The user's sparse progress references internal keys.
CREATE TABLE IF NOT EXISTS achievement_definitions (
  id INTEGER PRIMARY KEY, appid INTEGER NOT NULL, schema_hash TEXT NOT NULL,
  achievements TEXT NOT NULL CHECK(json_valid(achievements)), groups_json TEXT NOT NULL CHECK(json_valid(groups_json)),
  UNIQUE(appid,schema_hash)
) STRICT;
CREATE TABLE IF NOT EXISTS achievement_games (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, appid INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ok','no_schema','unavailable')), reason TEXT,
  definition_id INTEGER REFERENCES achievement_definitions, user_achievements TEXT CHECK(json_valid(user_achievements)),
  user_groups TEXT CHECK(json_valid(user_groups)), observed_at TEXT NOT NULL,
  PRIMARY KEY(snapshot_id,appid),
  CHECK(status!='ok' OR (definition_id IS NOT NULL AND user_achievements IS NOT NULL AND user_groups IS NOT NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS last_achievement_game ON achievement_games(appid,snapshot_id DESC);
CREATE TABLE IF NOT EXISTS achievement_icons (
  definition_id INTEGER PRIMARY KEY REFERENCES achievement_definitions,
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, icons TEXT NOT NULL CHECK(json_valid(icons))
) STRICT;
CREATE TABLE IF NOT EXISTS achievement_global_rates (
  snapshot_id INTEGER NOT NULL REFERENCES snapshots, appid INTEGER NOT NULL, observed_at TEXT NOT NULL,
  percentages TEXT CHECK(json_valid(percentages)), reason TEXT,
  source TEXT NOT NULL CHECK(source IN ('definitions','global_api')),
  PRIMARY KEY(snapshot_id,appid),
  CHECK((percentages IS NULL) != (reason IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS global_rates_by_app ON achievement_global_rates(appid,snapshot_id DESC);
CREATE TABLE IF NOT EXISTS first_completions (
  steamid TEXT NOT NULL, appid INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('game','set')),
  group_id INTEGER NOT NULL, observed_at TEXT NOT NULL,
  PRIMARY KEY(steamid,appid,kind,group_id)
) STRICT;

-- Local collector persists host backoff across restarts, even when an observation fails.
CREATE TABLE IF NOT EXISTS host_backoff (host TEXT PRIMARY KEY, resume_at TEXT NOT NULL) STRICT;
PRAGMA user_version=5;
