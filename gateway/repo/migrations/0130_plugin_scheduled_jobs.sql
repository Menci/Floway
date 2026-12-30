-- `last_run_at` and `locked_until` are Unix milliseconds. `plugin_id` carries
-- no FOREIGN KEY onto `plugins` so table-rebuild migrations cannot fail or
-- cascade; uninstall and plugin updates prune rows explicitly.
CREATE TABLE plugin_scheduled_jobs (
  plugin_id TEXT NOT NULL CHECK (length(plugin_id) > 0),
  job_id TEXT NOT NULL CHECK (length(job_id) > 0),
  last_run_at INTEGER CHECK (last_run_at IS NULL OR last_run_at >= 0),
  locked_until INTEGER CHECK (locked_until IS NULL OR locked_until >= 0),
  lock_token TEXT CHECK (lock_token IS NULL OR length(lock_token) > 0),
  last_error TEXT,
  CHECK ((locked_until IS NULL) = (lock_token IS NULL)),
  PRIMARY KEY (plugin_id, job_id)
);
