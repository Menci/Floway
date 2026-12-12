-- Multi-level overridable client settings across global, user, and API key
-- scopes. Only non-empty overrides have a row; resetting a scope to inherit
-- everything deletes its row so absent storage always means inheritance.
CREATE TABLE client_settings (
  scope TEXT NOT NULL CHECK (scope IN ('global', 'user', 'key')),
  scope_id TEXT NOT NULL CHECK (
    (scope = 'global' AND scope_id = 'global')
    OR (scope IN ('user', 'key') AND length(scope_id) > 0)
  ),
  settings_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, scope_id)
);

-- Migrate existing per-key randomize_upstreams and responses_retention_seconds
-- overrides into key-scoped client_settings rows. Default values (0 / off) stay
-- absent so keys continue inheriting parent defaults.
INSERT INTO client_settings (scope, scope_id, settings_json, updated_at)
SELECT
  'key',
  id,
  iif(
    randomize_upstreams = 1 AND deleted_at IS NULL AND responses_retention_seconds > 0,
    json_object('randomizeUpstreams', json('true'), 'openaiResponsesRetentionSeconds', responses_retention_seconds),
    iif(
      randomize_upstreams = 1,
      json_object('randomizeUpstreams', json('true')),
      json_object('openaiResponsesRetentionSeconds', responses_retention_seconds)
    )
  ),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM api_keys
WHERE randomize_upstreams = 1
   OR (deleted_at IS NULL AND responses_retention_seconds > 0);

DROP TRIGGER responses_items_schedule_expiration_insert;
DROP TRIGGER responses_items_schedule_expiration_update;
DROP TRIGGER responses_snapshots_schedule_expiration_insert;
DROP TRIGGER responses_snapshots_schedule_expiration_update;
DROP TRIGGER dump_records_schedule_expiration;

CREATE TABLE api_keys_new (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  key TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  upstream_ids TEXT,
  deleted_at TEXT,
  dump_retention_seconds INTEGER,
  server_secret TEXT NOT NULL
    CHECK (length(server_secret) = 64 AND server_secret NOT GLOB '*[^0-9a-f]*')
);

INSERT INTO api_keys_new (
  id,
  user_id,
  name,
  key,
  enabled,
  created_at,
  last_used_at,
  upstream_ids,
  deleted_at,
  dump_retention_seconds,
  server_secret
)
SELECT
  id,
  user_id,
  name,
  key,
  enabled,
  created_at,
  last_used_at,
  upstream_ids,
  deleted_at,
  dump_retention_seconds,
  server_secret
FROM api_keys;

DROP TABLE api_keys;
ALTER TABLE api_keys_new RENAME TO api_keys;

CREATE INDEX idx_api_keys_user ON api_keys(user_id) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX idx_api_keys_server_secret ON api_keys(server_secret);
CREATE INDEX idx_api_keys_user_all ON api_keys (user_id, id);

CREATE TRIGGER dump_records_schedule_expiration
AFTER INSERT ON dump_records
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  VALUES (
    'dumps',
    NEW.key_id,
    COALESCE((
      SELECT iif(
        deleted_at IS NULL AND dump_retention_seconds IS NOT NULL,
        NEW.created_at + dump_retention_seconds * 1000 + 1,
        0
      )
      FROM api_keys WHERE id = NEW.key_id
    ), 0)
  )
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = MIN(expiration_sweeps.due_at, excluded.due_at),
    revision = expiration_sweeps.revision + 1
  WHERE expiration_sweeps.claim_token IS NOT NULL
    OR excluded.due_at < expiration_sweeps.due_at;
END;

-- Recreate expiration sweep triggers resolving effective OpenAI Responses
-- retention across key -> user -> global -> default (0).
CREATE TRIGGER responses_items_schedule_expiration_insert
AFTER INSERT ON responses_items
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  VALUES (
    'responses',
    NEW.api_key_id,
    COALESCE((
      SELECT iif(
        api_keys.deleted_at IS NULL AND COALESCE(
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'key' AND scope_id = api_keys.id
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'user' AND scope_id = CAST(api_keys.user_id AS TEXT)
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'global' AND scope_id = 'global'
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          0
        ) > 0,
        NEW.refreshed_at + COALESCE(
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'key' AND scope_id = api_keys.id
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'user' AND scope_id = CAST(api_keys.user_id AS TEXT)
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'global' AND scope_id = 'global'
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          0
        ) * 1000 + 86400000 + 1,
        0
      )
      FROM api_keys WHERE id = NEW.api_key_id
    ), 0)
  )
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = MIN(expiration_sweeps.due_at, excluded.due_at),
    revision = expiration_sweeps.revision + 1
  WHERE expiration_sweeps.claim_token IS NOT NULL
    OR excluded.due_at < expiration_sweeps.due_at;
END;

CREATE TRIGGER responses_items_schedule_expiration_update
AFTER UPDATE OF refreshed_at ON responses_items
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  VALUES (
    'responses',
    NEW.api_key_id,
    COALESCE((
      SELECT iif(
        api_keys.deleted_at IS NULL AND COALESCE(
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'key' AND scope_id = api_keys.id
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'user' AND scope_id = CAST(api_keys.user_id AS TEXT)
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'global' AND scope_id = 'global'
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          0
        ) > 0,
        NEW.refreshed_at + COALESCE(
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'key' AND scope_id = api_keys.id
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'user' AND scope_id = CAST(api_keys.user_id AS TEXT)
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'global' AND scope_id = 'global'
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          0
        ) * 1000 + 86400000 + 1,
        0
      )
      FROM api_keys WHERE id = NEW.api_key_id
    ), 0)
  )
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = MIN(expiration_sweeps.due_at, excluded.due_at),
    revision = expiration_sweeps.revision + 1
  WHERE expiration_sweeps.claim_token IS NOT NULL
    OR excluded.due_at < expiration_sweeps.due_at;
END;

CREATE TRIGGER responses_snapshots_schedule_expiration_insert
AFTER INSERT ON responses_snapshots
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  VALUES (
    'responses',
    NEW.api_key_id,
    COALESCE((
      SELECT iif(
        api_keys.deleted_at IS NULL AND COALESCE(
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'key' AND scope_id = api_keys.id
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'user' AND scope_id = CAST(api_keys.user_id AS TEXT)
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'global' AND scope_id = 'global'
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          0
        ) > 0,
        NEW.refreshed_at + COALESCE(
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'key' AND scope_id = api_keys.id
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'user' AND scope_id = CAST(api_keys.user_id AS TEXT)
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'global' AND scope_id = 'global'
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          0
        ) * 1000 + 86400000 + 1,
        0
      )
      FROM api_keys WHERE id = NEW.api_key_id
    ), 0)
  )
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = MIN(expiration_sweeps.due_at, excluded.due_at),
    revision = expiration_sweeps.revision + 1
  WHERE expiration_sweeps.claim_token IS NOT NULL
    OR excluded.due_at < expiration_sweeps.due_at;
END;

CREATE TRIGGER responses_snapshots_schedule_expiration_update
AFTER UPDATE OF refreshed_at ON responses_snapshots
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  VALUES (
    'responses',
    NEW.api_key_id,
    COALESCE((
      SELECT iif(
        api_keys.deleted_at IS NULL AND COALESCE(
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'key' AND scope_id = api_keys.id
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'user' AND scope_id = CAST(api_keys.user_id AS TEXT)
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'global' AND scope_id = 'global'
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          0
        ) > 0,
        NEW.refreshed_at + COALESCE(
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'key' AND scope_id = api_keys.id
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'user' AND scope_id = CAST(api_keys.user_id AS TEXT)
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
           FROM client_settings WHERE scope = 'global' AND scope_id = 'global'
             AND json_extract(settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL),
          0
        ) * 1000 + 86400000 + 1,
        0
      )
      FROM api_keys WHERE id = NEW.api_key_id
    ), 0)
  )
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = MIN(expiration_sweeps.due_at, excluded.due_at),
    revision = expiration_sweeps.revision + 1
  WHERE expiration_sweeps.claim_token IS NOT NULL
    OR excluded.due_at < expiration_sweeps.due_at;
END;

CREATE TRIGGER api_keys_schedule_responses_expiration_update
AFTER UPDATE OF deleted_at ON api_keys
WHEN OLD.deleted_at IS NOT NEW.deleted_at
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  SELECT 'responses', NEW.id, 0
  WHERE EXISTS (SELECT 1 FROM responses_items WHERE api_key_id = NEW.id)
     OR EXISTS (SELECT 1 FROM responses_snapshots WHERE api_key_id = NEW.id)
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = 0,
    revision = expiration_sweeps.revision + 1;
END;

CREATE TRIGGER api_keys_schedule_responses_expiration_delete
AFTER DELETE ON api_keys
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  SELECT 'responses', OLD.id, 0
  WHERE EXISTS (SELECT 1 FROM responses_items WHERE api_key_id = OLD.id)
     OR EXISTS (SELECT 1 FROM responses_snapshots WHERE api_key_id = OLD.id)
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = 0,
    revision = expiration_sweeps.revision + 1;
END;

CREATE TRIGGER api_keys_schedule_dumps_expiration_update
AFTER UPDATE OF dump_retention_seconds, deleted_at ON api_keys
WHEN OLD.dump_retention_seconds IS NOT NEW.dump_retention_seconds
  OR OLD.deleted_at IS NOT NEW.deleted_at
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  SELECT 'dumps', NEW.id, 0
  WHERE EXISTS (SELECT 1 FROM dump_records WHERE key_id = NEW.id)
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = 0,
    revision = expiration_sweeps.revision + 1;
END;

CREATE TRIGGER api_keys_schedule_dumps_expiration_delete
AFTER DELETE ON api_keys
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  SELECT 'dumps', OLD.id, 0
  WHERE EXISTS (SELECT 1 FROM dump_records WHERE key_id = OLD.id)
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = 0,
    revision = expiration_sweeps.revision + 1;
END;

CREATE TRIGGER client_settings_schedule_responses_expiration_insert
AFTER INSERT ON client_settings
WHEN json_extract(NEW.settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  SELECT 'responses', candidate.key_id, 0
  FROM (
    SELECT api_key_id AS key_id FROM responses_items
    UNION
    SELECT api_key_id AS key_id FROM responses_snapshots
  ) AS candidate
  LEFT JOIN api_keys ON api_keys.id = candidate.key_id
  WHERE NEW.scope = 'global'
     OR (NEW.scope = 'key' AND candidate.key_id = NEW.scope_id)
     OR (NEW.scope = 'user' AND CAST(api_keys.user_id AS TEXT) = NEW.scope_id)
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = 0,
    revision = expiration_sweeps.revision + 1;
END;

CREATE TRIGGER client_settings_schedule_responses_expiration_update
AFTER UPDATE OF settings_json ON client_settings
WHEN json_extract(OLD.settings_json, '$.openaiResponsesRetentionSeconds')
  IS NOT json_extract(NEW.settings_json, '$.openaiResponsesRetentionSeconds')
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  SELECT 'responses', candidate.key_id, 0
  FROM (
    SELECT api_key_id AS key_id FROM responses_items
    UNION
    SELECT api_key_id AS key_id FROM responses_snapshots
  ) AS candidate
  LEFT JOIN api_keys ON api_keys.id = candidate.key_id
  WHERE NEW.scope = 'global'
     OR (NEW.scope = 'key' AND candidate.key_id = NEW.scope_id)
     OR (NEW.scope = 'user' AND CAST(api_keys.user_id AS TEXT) = NEW.scope_id)
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = 0,
    revision = expiration_sweeps.revision + 1;
END;

CREATE TRIGGER client_settings_schedule_responses_expiration_delete
AFTER DELETE ON client_settings
WHEN json_extract(OLD.settings_json, '$.openaiResponsesRetentionSeconds') IS NOT NULL
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  SELECT 'responses', candidate.key_id, 0
  FROM (
    SELECT api_key_id AS key_id FROM responses_items
    UNION
    SELECT api_key_id AS key_id FROM responses_snapshots
  ) AS candidate
  LEFT JOIN api_keys ON api_keys.id = candidate.key_id
  WHERE OLD.scope = 'global'
     OR (OLD.scope = 'key' AND candidate.key_id = OLD.scope_id)
     OR (OLD.scope = 'user' AND CAST(api_keys.user_id AS TEXT) = OLD.scope_id)
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = 0,
    revision = expiration_sweeps.revision + 1;
END;
