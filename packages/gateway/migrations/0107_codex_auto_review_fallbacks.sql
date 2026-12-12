ALTER TABLE site_settings ADD COLUMN codex_auto_review_fallbacks TEXT NOT NULL DEFAULT '["codex-auto-review"]'
  CHECK (json_valid(codex_auto_review_fallbacks) AND json_type(codex_auto_review_fallbacks) = 'array');
