CREATE TABLE plugins (
  id TEXT PRIMARY KEY CHECK (length(id) > 0),
  name TEXT NOT NULL CHECK (length(name) > 0),
  version TEXT NOT NULL CHECK (length(version) > 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) > 0),
  archive_key TEXT NOT NULL CHECK (length(archive_key) > 0),
  manifest_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  server_status TEXT CHECK (server_status IS NULL OR server_status IN ('active', 'incompatible', 'failed', 'not-provided')),
  server_diagnostics_json TEXT,
  server_compat_fingerprint TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
