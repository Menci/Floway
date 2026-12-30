ALTER TABLE site_settings
  ADD COLUMN offload_large_request_fields INTEGER
  CHECK (offload_large_request_fields IS NULL OR offload_large_request_fields IN (0, 1));
