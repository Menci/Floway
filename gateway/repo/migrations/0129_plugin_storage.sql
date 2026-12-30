-- Scoped key-value and file storage isolated per plugin_id with optional
-- Unix-millisecond TTL expiration. No FOREIGN KEY onto plugins so future
-- migrations that rebuild plugins cannot cascade unexpectedly; uninstall
-- cleans both tables explicitly.
CREATE TABLE plugin_kv (
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) > 0),
  key TEXT NOT NULL CHECK (length(key) > 0),
  value_json TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, key)
);

CREATE INDEX idx_plugin_kv_expires_at
  ON plugin_kv (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE TABLE plugin_files (
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) > 0),
  key TEXT NOT NULL CHECK (length(key) > 0),
  storage_key TEXT NOT NULL CHECK (length(storage_key) > 0),
  content_type TEXT NOT NULL CHECK (length(content_type) > 0),
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, key)
);

CREATE INDEX idx_plugin_files_expires_at
  ON plugin_files (expires_at)
  WHERE expires_at IS NOT NULL;
