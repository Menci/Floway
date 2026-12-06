-- Replace the enumerated `upstreams.kind` CHECK constraint with a non-empty
-- check so adding a new upstream kind no longer forces rebuilding `upstreams`
-- and its referencing tables; valid kinds are enforced in application code.
--
-- SQLite cannot alter a CHECK constraint in place, so `upstreams` is rebuilt
-- one last time. Under `PRAGMA foreign_keys = ON` dropping it runs an implicit
-- DELETE that cascades into every table referencing `upstreams(id)`, so those
-- children are snapshotted first and restored, indexes included, after the
-- rebuild.

CREATE TABLE _migration_0105_proxy_upstream_backoffs AS
SELECT proxy_id, upstream_id, fail_count, expires_at, last_error, last_error_at
FROM proxy_upstream_backoffs;

CREATE TABLE _migration_0105_upstream_models AS
SELECT upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json
FROM upstream_models;

CREATE TABLE _migration_0105_upstream_manual_models AS
SELECT upstream_id, position, upstream_model_id, public_model_id, kind, config_json
FROM upstream_manual_models;

DROP TABLE proxy_upstream_backoffs;
DROP TABLE upstream_models;
DROP TABLE upstream_manual_models;

CREATE TABLE upstreams_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (length(kind) > 0),
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  config_json TEXT NOT NULL,
  state_json TEXT NULL,
  flag_overrides TEXT NOT NULL DEFAULT '{}',
  disabled_public_model_ids TEXT NOT NULL DEFAULT '[]',
  proxy_fallback_list_json TEXT NOT NULL DEFAULT '[]',
  model_prefix TEXT NULL,
  model_prefix_addressable TEXT NULL CHECK (model_prefix_addressable IN ('unprefixed', 'prefixed', 'both')),
  model_prefix_listed TEXT NULL CHECK (model_prefix_listed IN ('none', 'unprefixed', 'prefixed', 'both')),
  models_cache_revision INTEGER NULL,
  models_cache_fetched_at INTEGER NULL CHECK (models_cache_fetched_at IS NULL OR models_cache_fetched_at > 0),
  models_cache_error_message TEXT NULL,
  models_cache_error_at INTEGER NULL,
  models_cache_failure_count INTEGER NOT NULL DEFAULT 0 CHECK (typeof(models_cache_failure_count) = 'integer' AND models_cache_failure_count >= 0),
  hue INTEGER NOT NULL CHECK (hue >= 0 AND hue < 360),
  version INTEGER NOT NULL DEFAULT 1 CHECK (typeof(version) = 'integer' AND version >= 1),
  usage_refresh_interval_minutes INTEGER NOT NULL DEFAULT 0 CHECK (usage_refresh_interval_minutes >= 0),
  CHECK (
    (model_prefix IS NULL AND model_prefix_addressable IS NULL AND model_prefix_listed IS NULL)
    OR (
      model_prefix IS NOT NULL
      AND model_prefix_addressable IS NOT NULL
      AND model_prefix_listed IS NOT NULL
      AND (
        model_prefix_listed = 'none'
        OR model_prefix_addressable = 'both'
        OR model_prefix_listed = model_prefix_addressable
      )
    )
  ),
  CHECK (
    (models_cache_error_message IS NULL AND models_cache_error_at IS NULL AND models_cache_failure_count = 0)
    OR (models_cache_error_message IS NOT NULL AND models_cache_error_at IS NOT NULL AND models_cache_failure_count > 0)
  )
);

INSERT INTO upstreams_new (
  id, kind, name, enabled, sort_order, created_at, updated_at, config_json, state_json,
  flag_overrides, disabled_public_model_ids, proxy_fallback_list_json,
  model_prefix, model_prefix_addressable, model_prefix_listed,
  models_cache_revision, models_cache_fetched_at, models_cache_error_message, models_cache_error_at, models_cache_failure_count,
  hue, version, usage_refresh_interval_minutes
)
SELECT
  id, kind, name, enabled, sort_order, created_at, updated_at, config_json, state_json,
  flag_overrides, disabled_public_model_ids, proxy_fallback_list_json,
  model_prefix, model_prefix_addressable, model_prefix_listed,
  models_cache_revision, models_cache_fetched_at, models_cache_error_message, models_cache_error_at, models_cache_failure_count,
  hue, version, usage_refresh_interval_minutes
FROM upstreams;

DROP TABLE upstreams;
ALTER TABLE upstreams_new RENAME TO upstreams;

CREATE INDEX idx_upstreams_sort ON upstreams (sort_order, created_at);
CREATE INDEX idx_upstreams_kind_enabled_sort ON upstreams (kind, enabled, sort_order, created_at);
CREATE INDEX idx_upstreams_model_prefix ON upstreams (model_prefix) WHERE model_prefix IS NOT NULL;

CREATE TABLE proxy_upstream_backoffs (
  proxy_id      TEXT NOT NULL REFERENCES proxies(id) ON DELETE CASCADE,
  upstream_id   TEXT NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
  fail_count    INTEGER NOT NULL DEFAULT 0,
  expires_at    INTEGER NOT NULL,
  last_error    TEXT,
  last_error_at INTEGER,
  PRIMARY KEY (proxy_id, upstream_id)
);

INSERT INTO proxy_upstream_backoffs (proxy_id, upstream_id, fail_count, expires_at, last_error, last_error_at)
SELECT proxy_id, upstream_id, fail_count, expires_at, last_error, last_error_at
FROM _migration_0105_proxy_upstream_backoffs;

CREATE INDEX idx_proxy_upstream_backoffs_upstream ON proxy_upstream_backoffs (upstream_id);

CREATE TABLE upstream_models (
  upstream_id       TEXT NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
  model_id          TEXT NOT NULL,
  upstream_model_id TEXT NOT NULL,
  kind              TEXT NOT NULL,
  source            TEXT NOT NULL CHECK (source IN ('manual', 'auto')),
  disabled          INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1)),
  model_json        TEXT NOT NULL,
  PRIMARY KEY (upstream_id, model_id, kind)
);

INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
SELECT upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json
FROM _migration_0105_upstream_models;

CREATE INDEX idx_upstream_models_model_id ON upstream_models (model_id, disabled, kind);
CREATE INDEX idx_upstream_models_upstream_active ON upstream_models (upstream_id, disabled, model_id);

CREATE TABLE upstream_manual_models (
  upstream_id       TEXT NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
  position          INTEGER NOT NULL CHECK (typeof(position) = 'integer' AND position >= 0),
  upstream_model_id TEXT NOT NULL,
  public_model_id   TEXT NOT NULL,
  kind              TEXT NOT NULL,
  config_json       TEXT NOT NULL,
  PRIMARY KEY (upstream_id, position)
);

INSERT INTO upstream_manual_models (upstream_id, position, upstream_model_id, public_model_id, kind, config_json)
SELECT upstream_id, position, upstream_model_id, public_model_id, kind, config_json
FROM _migration_0105_upstream_manual_models;

DROP TABLE _migration_0105_proxy_upstream_backoffs;
DROP TABLE _migration_0105_upstream_models;
DROP TABLE _migration_0105_upstream_manual_models;
