-- Binds one account at an OpenID provider to one Floway user. (issuer, subject)
-- is the only identity a sign-in is matched on; provider_username is a display
-- snapshot and never takes part in matching.
--
-- user_id carries no REFERENCES clause, matching group_members: a migration
-- that rebuilds the users table drops it with foreign keys enforced, which a
-- reference would turn into a failure or a cascade over every binding.
CREATE TABLE external_identities (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id INTEGER NOT NULL UNIQUE,
  provider_username TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (issuer, subject)
);

-- NULL never ends. A session opened through a provider ends at a fixed time,
-- since the provider is only consulted at sign-in.
ALTER TABLE sessions ADD COLUMN expires_at TEXT;
CREATE INDEX idx_sessions_expires ON sessions(expires_at) WHERE expires_at IS NOT NULL;
