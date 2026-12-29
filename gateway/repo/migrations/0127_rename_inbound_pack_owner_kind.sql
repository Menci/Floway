UPDATE spilled_files
SET owner_kind = 'inbound-pack'
WHERE owner_kind = 'inbound-json-pack';
