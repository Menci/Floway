-- Promote public_origin from single_sign_on_settings to site_settings so OIDC
-- and WebAuthn passkeys share one authoritative deployment origin.
ALTER TABLE site_settings
  ADD COLUMN public_origin TEXT
  CHECK (public_origin IS NULL OR length(public_origin) >= 1);

UPDATE site_settings
SET public_origin = (
  SELECT NULLIF(public_origin, '')
  FROM single_sign_on_settings
  WHERE id = 1
)
WHERE id = 1;

-- Rebuilt rather than ALTER TABLE ... DROP COLUMN because D1 rejects
-- DROP COLUMN on older-format tables.
CREATE TABLE single_sign_on_settings_next (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  provider_name TEXT NOT NULL,
  issuer TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_secret TEXT NOT NULL,
  scopes TEXT NOT NULL,
  default_group_ids_json TEXT NOT NULL,
  session_ttl_hours INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO single_sign_on_settings_next (
  id, enabled, provider_name, issuer, client_id, client_secret,
  scopes, default_group_ids_json, session_ttl_hours, updated_at
)
SELECT
  id, enabled, provider_name, issuer, client_id, client_secret,
  scopes, default_group_ids_json, session_ttl_hours, updated_at
FROM single_sign_on_settings;

DROP TABLE single_sign_on_settings;
ALTER TABLE single_sign_on_settings_next RENAME TO single_sign_on_settings;

-- WebAuthn passkey credentials bound to local accounts.
-- user_id carries no REFERENCES clause, matching external_identities and
-- group_members, so a migration that rebuilds users cannot cascade or fail.
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL CHECK (counter >= 0),
  device_type TEXT NOT NULL CHECK (device_type IN ('singleDevice', 'multiDevice')),
  backed_up INTEGER NOT NULL CHECK (backed_up IN (0, 1)),
  transports_json TEXT NOT NULL,
  aaguid TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE INDEX idx_passkeys_user_id ON passkeys(user_id);

-- Short-lived WebAuthn ceremony challenges consumed atomically on completion
-- so synced passkeys (whose signCount stays 0) cannot be replayed within TTL.
CREATE TABLE passkey_challenges (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('registration', 'authentication')),
  user_id INTEGER,
  challenge TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_passkey_challenges_expires ON passkey_challenges(expires_at);
