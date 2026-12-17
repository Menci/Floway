-- Captured upstream exchanges used to be one JSON document holding every body
-- as a string. They are now a header line followed by the raw bodies. The two
-- layouts cannot be told apart by a reader, and the old files cannot be
-- rewritten in SQL, so retained capture records are retired together with
-- their files by the existing retire trigger.
DELETE FROM dump_records
WHERE json_extract(response_upstream_body_descriptor, '$.type') = 'capture';
