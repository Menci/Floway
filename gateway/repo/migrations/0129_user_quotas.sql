CREATE TABLE IF NOT EXISTS user_quotas (
  id TEXT PRIMARY KEY NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  upstream_id TEXT CHECK (upstream_id <> ''),
  limit_usd TEXT NOT NULL,
  enforce INTEGER NOT NULL CHECK (enforce IN (0, 1)),
  reset_json TEXT NOT NULL CHECK (json_valid(reset_json)),
  starts_at INTEGER NOT NULL CHECK (starts_at >= 0),
  spent_usd TEXT NOT NULL,
  unpriced INTEGER NOT NULL CHECK (unpriced IN (0, 1)),
  revision TEXT NOT NULL,
  observed_cycle_start INTEGER CHECK (observed_cycle_start >= 0),
  hard_limit_usd TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS user_quotas_scope ON user_quotas (user_id, COALESCE(upstream_id, ''));

CREATE TABLE IF NOT EXISTS usage_settlements (
  id TEXT PRIMARY KEY NOT NULL,
  key_id TEXT NOT NULL,
  upstream TEXT,
  timestamp INTEGER NOT NULL CHECK (timestamp >= 0),
  spent_usd TEXT NOT NULL,
  unpriced INTEGER NOT NULL CHECK (unpriced IN (0, 1))
);

CREATE INDEX IF NOT EXISTS usage_settlements_key_time ON usage_settlements (key_id, timestamp);
