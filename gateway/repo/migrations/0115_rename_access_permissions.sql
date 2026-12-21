-- Rename read-only `.Audit` access permissions to explicit read verbs:
-- `Upstream.Audit` -> `Upstream.View`
-- `User.Audit` -> `User.ViewStats`
-- `Permission.Audit` -> `Permission.View`

UPDATE access_records
SET values_json = json_set(
  json_remove(values_json, '$."Upstream.Audit"'),
  '$."Upstream.View"',
  json(CASE WHEN json_extract(values_json, '$."Upstream.Audit"') = 1 THEN 'true' ELSE 'false' END)
)
WHERE json_type(values_json, '$."Upstream.Audit"') IS NOT NULL;

UPDATE access_records
SET values_json = json_set(
  json_remove(values_json, '$."User.Audit"'),
  '$."User.ViewStats"',
  json(CASE WHEN json_extract(values_json, '$."User.Audit"') = 1 THEN 'true' ELSE 'false' END)
)
WHERE json_type(values_json, '$."User.Audit"') IS NOT NULL;

UPDATE access_records
SET values_json = json_set(
  json_remove(values_json, '$."Permission.Audit"'),
  '$."Permission.View"',
  json(CASE WHEN json_extract(values_json, '$."Permission.Audit"') = 1 THEN 'true' ELSE 'false' END)
)
WHERE json_type(values_json, '$."Permission.Audit"') IS NOT NULL;
