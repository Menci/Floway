-- Direct downstream-to-upstream stateful OpenAI Responses links (Mode 1).
-- Keyed by `(api_key_id, downstream_response_id)` so follow-up turns targeting
-- a live linked upstream response skip loading historical `responses_items`
-- and skip Poly130 prefix hashing on the happy path.
CREATE TABLE responses_upstream_links (
  api_key_id                   TEXT    NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  downstream_response_id       TEXT    NOT NULL,
  upstream_id                  TEXT    NOT NULL REFERENCES upstreams(id) ON DELETE CASCADE,
  upstream_session_key         TEXT    NOT NULL,
  upstream_model_id            TEXT    NOT NULL,
  upstream_response_id         TEXT    NOT NULL,
  parent_downstream_response_id TEXT,
  expires_at                   INTEGER NOT NULL,
  created_at                   INTEGER NOT NULL,
  PRIMARY KEY (api_key_id, downstream_response_id),
  CHECK (length(api_key_id) > 0),
  CHECK (length(downstream_response_id) > 0),
  CHECK (length(upstream_id) > 0),
  CHECK (length(upstream_session_key) > 0),
  CHECK (length(upstream_model_id) > 0),
  CHECK (length(upstream_response_id) > 0)
) WITHOUT ROWID;

CREATE INDEX idx_responses_upstream_links_expires
  ON responses_upstream_links (expires_at);

CREATE INDEX idx_responses_upstream_links_key_expires
  ON responses_upstream_links (api_key_id, expires_at);

CREATE INDEX idx_responses_upstream_links_upstream
  ON responses_upstream_links (upstream_id);

CREATE INDEX idx_upstream_responses_state_response
  ON upstream_responses_state (upstream_id, api_key_id, response_id);

CREATE TRIGGER responses_upstream_links_schedule_expiration_insert
AFTER INSERT ON responses_upstream_links
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  VALUES (
    'responses',
    NEW.api_key_id,
    COALESCE((
      SELECT iif(deleted_at IS NULL AND retention > 0, NEW.expires_at + 1, 0)
      FROM (
        SELECT
          api_keys.deleted_at,
          COALESCE(
            (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
             FROM client_settings WHERE scope = 'key' AND scope_id = api_keys.id),
            (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
             FROM client_settings WHERE scope = 'user' AND scope_id = CAST(api_keys.user_id AS TEXT)),
            (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
             FROM client_settings WHERE scope = 'global' AND scope_id = 'global'),
            0
          ) AS retention
        FROM api_keys WHERE id = NEW.api_key_id
      )
    ), 0)
  )
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = MIN(expiration_sweeps.due_at, excluded.due_at),
    revision = expiration_sweeps.revision + 1
  WHERE expiration_sweeps.claim_token IS NOT NULL
    OR excluded.due_at < expiration_sweeps.due_at;
END;

CREATE TRIGGER responses_upstream_links_schedule_expiration_update
AFTER UPDATE OF expires_at ON responses_upstream_links
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  VALUES (
    'responses',
    NEW.api_key_id,
    COALESCE((
      SELECT iif(deleted_at IS NULL AND retention > 0, NEW.expires_at + 1, 0)
      FROM (
        SELECT
          api_keys.deleted_at,
          COALESCE(
            (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
             FROM client_settings WHERE scope = 'key' AND scope_id = api_keys.id),
            (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
             FROM client_settings WHERE scope = 'user' AND scope_id = CAST(api_keys.user_id AS TEXT)),
            (SELECT CAST(json_extract(settings_json, '$.openaiResponsesRetentionSeconds') AS INTEGER)
             FROM client_settings WHERE scope = 'global' AND scope_id = 'global'),
            0
          ) AS retention
        FROM api_keys WHERE id = NEW.api_key_id
      )
    ), 0)
  )
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = MIN(expiration_sweeps.due_at, excluded.due_at),
    revision = expiration_sweeps.revision + 1
  WHERE expiration_sweeps.claim_token IS NOT NULL
    OR excluded.due_at < expiration_sweeps.due_at;
END;

DROP TRIGGER IF EXISTS api_keys_schedule_responses_expiration_update;
CREATE TRIGGER api_keys_schedule_responses_expiration_update
AFTER UPDATE OF deleted_at ON api_keys
WHEN OLD.deleted_at IS NOT NEW.deleted_at
BEGIN
  INSERT INTO expiration_sweeps (domain, key_id, due_at)
  SELECT 'responses', NEW.id, 0
  WHERE EXISTS (SELECT 1 FROM responses_items WHERE api_key_id = NEW.id)
     OR EXISTS (SELECT 1 FROM responses_snapshots WHERE api_key_id = NEW.id)
     OR EXISTS (SELECT 1 FROM responses_upstream_links WHERE api_key_id = NEW.id)
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = 0,
    revision = expiration_sweeps.revision + 1;
END;

DROP TRIGGER IF EXISTS client_settings_schedule_responses_expiration_insert;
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
    UNION
    SELECT api_key_id AS key_id FROM responses_upstream_links
  ) AS candidate
  LEFT JOIN api_keys ON api_keys.id = candidate.key_id
  WHERE NEW.scope = 'global'
     OR (NEW.scope = 'key' AND candidate.key_id = NEW.scope_id)
     OR (NEW.scope = 'user' AND CAST(api_keys.user_id AS TEXT) = NEW.scope_id)
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = 0,
    revision = expiration_sweeps.revision + 1;
END;

DROP TRIGGER IF EXISTS client_settings_schedule_responses_expiration_update;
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
    UNION
    SELECT api_key_id AS key_id FROM responses_upstream_links
  ) AS candidate
  LEFT JOIN api_keys ON api_keys.id = candidate.key_id
  WHERE NEW.scope = 'global'
     OR (NEW.scope = 'key' AND candidate.key_id = NEW.scope_id)
     OR (NEW.scope = 'user' AND CAST(api_keys.user_id AS TEXT) = NEW.scope_id)
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = 0,
    revision = expiration_sweeps.revision + 1;
END;

DROP TRIGGER IF EXISTS client_settings_schedule_responses_expiration_delete;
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
    UNION
    SELECT api_key_id AS key_id FROM responses_upstream_links
  ) AS candidate
  LEFT JOIN api_keys ON api_keys.id = candidate.key_id
  WHERE OLD.scope = 'global'
     OR (OLD.scope = 'key' AND candidate.key_id = OLD.scope_id)
     OR (OLD.scope = 'user' AND CAST(api_keys.user_id AS TEXT) = OLD.scope_id)
  ON CONFLICT (domain, key_id) DO UPDATE SET
    due_at = 0,
    revision = expiration_sweeps.revision + 1;
END;
