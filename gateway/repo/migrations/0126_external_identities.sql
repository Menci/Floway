-- Binds one account at an OpenID provider to one Floway user. (issuer, subject)
-- is the only identity a sign-in is matched on; provider_username is a display
-- snapshot and id_token_claims_json keeps the last verified ID token payload so
-- future migrations can project additional fields with SQLite JSON functions.
--
-- user_id carries no REFERENCES clause, matching group_members: a migration
-- that rebuilds the users table drops it with foreign keys enforced, which a
-- reference would turn into a failure or a cascade over every binding.
CREATE TABLE external_identities (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id INTEGER NOT NULL UNIQUE,
  provider_username TEXT NOT NULL,
  id_token_claims_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (issuer, subject)
);

-- NULL never ends. A session opened through a provider ends at a fixed time,
-- since the provider is only consulted at sign-in.
ALTER TABLE sessions ADD COLUMN expires_at TEXT;
CREATE INDEX idx_sessions_expires ON sessions(expires_at) WHERE expires_at IS NOT NULL;

-- Kept apart from site_settings because this table stores the OIDC client secret;
-- public /api/bootstrap projects only the sign-in button offer while full config
-- stays behind admin-only /api/single-sign-on.
--
-- default_group_ids_json holds a JSON array of positive integer group IDs.
-- Referential integrity is enforced by the gateway while enabled = 1: enabling
-- sign-in requires every referenced group to be active, and deleting a
-- referenced group is refused while sign-in is enabled.
CREATE TABLE single_sign_on_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  provider_name TEXT NOT NULL,
  issuer TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_secret TEXT NOT NULL,
  public_origin TEXT NOT NULL,
  scopes TEXT NOT NULL,
  default_group_ids_json TEXT NOT NULL,
  session_ttl_hours INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO single_sign_on_settings (id, enabled, provider_name, issuer, client_id, client_secret, public_origin, scopes, default_group_ids_json, session_ttl_hours, updated_at)
VALUES (1, 0, 'SSO', '', '', '', '', 'openid profile email', '[]', 168, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
