-- Maintain upstream OpenAI Responses prefix-to-response_id mappings for
-- stateful egress (`previous_response_id` chaining), isolated per
-- `(upstream_id, api_key_id)`. Leading with `upstream_id` lets upstream config
-- updates and deletions purge rows directly via a primary-key prefix scan
-- without an extra secondary index.
CREATE TABLE upstream_responses_state (
  upstream_id        TEXT    NOT NULL,
  api_key_id         TEXT    NOT NULL,
  prefix_hash        TEXT    NOT NULL,
  response_id        TEXT    NOT NULL,
  parent_prefix_hash TEXT,
  expires_at         INTEGER NOT NULL,
  PRIMARY KEY (upstream_id, api_key_id, prefix_hash)
) WITHOUT ROWID;

CREATE INDEX idx_upstream_responses_state_expires
  ON upstream_responses_state (expires_at);

-- Backfill custom upstream configs with an explicit zero retention (disabled)
-- so every stored custom upstream carries the field expected by the parser.
UPDATE upstreams
SET config_json = json_set(config_json, '$.openaiResponsesRetentionSeconds', 0)
WHERE kind = 'custom'
  AND json_type(config_json, '$.openaiResponsesRetentionSeconds') IS NULL;
