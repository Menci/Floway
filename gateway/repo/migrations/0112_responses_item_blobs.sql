CREATE TABLE responses_item_blobs (
  api_key_id TEXT NOT NULL,
  item_id    TEXT NOT NULL,
  blob_index INTEGER NOT NULL,
  file_key   TEXT NOT NULL UNIQUE,
  PRIMARY KEY (api_key_id, item_id, blob_index),
  CHECK (length(api_key_id) > 0),
  CHECK (length(item_id) > 0),
  CHECK (blob_index >= 0),
  CHECK (length(file_key) > 0)
) WITHOUT ROWID;

CREATE TRIGGER responses_item_blobs_validate_insert
BEFORE INSERT ON responses_item_blobs
BEGIN
  SELECT RAISE(ABORT, 'Responses item blob file was not staged for this item')
  WHERE NOT EXISTS (
    SELECT 1 FROM spilled_files
    WHERE file_key = NEW.file_key
      AND owner_kind = 'responses-item-blob'
      AND owner_key = json_array(NEW.api_key_id, NEW.item_id, NEW.blob_index)
      AND state = 'staged'
      AND claim_token IS NULL
  );
END;

CREATE TRIGGER responses_item_blobs_adopt_insert
AFTER INSERT ON responses_item_blobs
BEGIN
  UPDATE spilled_files
  SET state = 'owned', collect_after = NULL
  WHERE file_key = NEW.file_key
    AND owner_kind = 'responses-item-blob'
    AND owner_key = json_array(NEW.api_key_id, NEW.item_id, NEW.blob_index)
    AND state = 'staged'
    AND claim_token IS NULL;
END;

CREATE TRIGGER responses_item_blobs_validate_delete
BEFORE DELETE ON responses_item_blobs
BEGIN
  SELECT RAISE(ABORT, 'Owned Responses item blob file is missing')
  WHERE NOT EXISTS (
    SELECT 1 FROM spilled_files
    WHERE file_key = OLD.file_key
      AND owner_kind = 'responses-item-blob'
      AND owner_key = json_array(OLD.api_key_id, OLD.item_id, OLD.blob_index)
      AND state = 'owned'
  );
END;

CREATE TRIGGER responses_item_blobs_retire_delete
AFTER DELETE ON responses_item_blobs
BEGIN
  UPDATE spilled_files
  SET state = 'retired', collect_after = 0
  WHERE file_key = OLD.file_key AND state = 'owned';
END;

CREATE TRIGGER responses_items_delete_blobs
AFTER DELETE ON responses_items
BEGIN
  DELETE FROM responses_item_blobs
  WHERE api_key_id = OLD.api_key_id AND item_id = OLD.id;
END;

CREATE TRIGGER responses_items_replace_blobs
AFTER UPDATE OF payload_json, payload_hash ON responses_items
WHEN OLD.payload_json IS NOT NEW.payload_json OR OLD.payload_hash IS NOT NEW.payload_hash
BEGIN
  DELETE FROM responses_item_blobs
  WHERE api_key_id = OLD.api_key_id AND item_id = OLD.id;
END;
