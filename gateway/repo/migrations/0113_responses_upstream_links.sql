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
