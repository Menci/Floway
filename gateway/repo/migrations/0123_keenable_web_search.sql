-- Add Keenable as an opt-in web search backend.
ALTER TABLE search_config ADD COLUMN keenable_api_key TEXT NOT NULL DEFAULT '';

CREATE TABLE search_usage_new (
  backend TEXT NOT NULL CHECK (backend IN ('tavily', 'microsoft-web-iq', 'jina', 'keenable')),
  key_id TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'search' CHECK (action IN ('search', 'fetch_page')),
  hour TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (backend, key_id, action, hour)
);

INSERT INTO search_usage_new (backend, key_id, action, hour, requests)
SELECT backend, key_id, action, hour, requests
FROM search_usage;

DROP INDEX IF EXISTS idx_search_usage_hour;
DROP TABLE search_usage;
ALTER TABLE search_usage_new RENAME TO search_usage;
CREATE INDEX idx_search_usage_hour ON search_usage (hour);
