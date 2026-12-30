-- `expires_at` and `updated_at` are Unix milliseconds (`expires_at` NULL
-- never expires). `plugin_id` carries no FOREIGN KEY onto `plugins` so
-- table-rebuild migrations cannot fail or cascade; uninstall cleans both
-- tables explicitly.
CREATE TABLE plugin_kv (
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) > 0),
  key TEXT NOT NULL CHECK (length(key) > 0),
  value_json TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, key)
);

-- Covering partial index for batched expiration sweeps (`ORDER BY expires_at,
-- plugin_id, key LIMIT ?`).
CREATE INDEX idx_plugin_kv_expires_at
  ON plugin_kv (expires_at, plugin_id, key)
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
  ON plugin_files (expires_at, plugin_id, key)
  WHERE expires_at IS NOT NULL;

-- Retire replaced and deleted file blobs into `spilled_files` atomically with
-- metadata changes so overwritten blobs are collected asynchronously and
-- interrupted or failed eager `deleteKeys` calls never leak orphaned blobs.
CREATE TRIGGER plugin_files_retire_replaced
AFTER UPDATE OF storage_key ON plugin_files
WHEN OLD.storage_key != NEW.storage_key
BEGIN
  INSERT INTO spilled_files (file_key, owner_kind, owner_key, state, collect_after)
  VALUES (OLD.storage_key, 'plugin-file', json_array(OLD.plugin_id, OLD.key), 'retired', 0)
  ON CONFLICT (file_key) DO UPDATE SET
    state = 'retired',
    collect_after = 0;
END;

CREATE TRIGGER plugin_files_retire_deleted
AFTER DELETE ON plugin_files
BEGIN
  INSERT INTO spilled_files (file_key, owner_kind, owner_key, state, collect_after)
  VALUES (OLD.storage_key, 'plugin-file', json_array(OLD.plugin_id, OLD.key), 'retired', 0)
  ON CONFLICT (file_key) DO UPDATE SET
    state = 'retired',
    collect_after = 0;
END;
