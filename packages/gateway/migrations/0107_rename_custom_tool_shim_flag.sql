-- Rename `openai-responses-custom-tool-shim` to `custom-tool-shim`, unifying
-- custom-tool lowering across both OpenAI Responses and OpenAI Chat Completions
-- targets, and backfill cached `upstream_models` rows whose default changed to
-- enabled (`custom`, `ollama`, `vertex`, and Chat-only `copilot` models).

UPDATE upstreams
SET flag_overrides = json_set(
  json_remove(flag_overrides, '$."openai-responses-custom-tool-shim"'),
  '$."custom-tool-shim"',
  json(CASE WHEN json_extract(flag_overrides, '$."openai-responses-custom-tool-shim"') = 1 THEN 'true' ELSE 'false' END)
)
WHERE json_type(flag_overrides, '$."openai-responses-custom-tool-shim"') IS NOT NULL;

UPDATE upstream_manual_models
SET config_json = json_set(
  json_remove(config_json, '$.flagOverrides."openai-responses-custom-tool-shim"'),
  '$.flagOverrides."custom-tool-shim"',
  json(CASE WHEN json_extract(config_json, '$.flagOverrides."openai-responses-custom-tool-shim"') = 1 THEN 'true' ELSE 'false' END)
)
WHERE json_type(config_json, '$.flagOverrides."openai-responses-custom-tool-shim"') IS NOT NULL;

UPDATE upstream_models
SET model_json = json_set(
  model_json,
  '$.enabledFlags',
  json((
    SELECT json_group_array(
      CASE
        WHEN flag.value = 'openai-responses-custom-tool-shim' THEN 'custom-tool-shim'
        ELSE flag.value
      END
    )
    FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) AS flag
  ))
)
WHERE EXISTS (
  SELECT 1
  FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) AS flag
  WHERE flag.value = 'openai-responses-custom-tool-shim'
);

UPDATE upstream_models
SET model_json = json_set(
  json_remove(model_json, '$.flagOverrides."openai-responses-custom-tool-shim"'),
  '$.flagOverrides."custom-tool-shim"',
  json(CASE WHEN json_extract(model_json, '$.flagOverrides."openai-responses-custom-tool-shim"') = 1 THEN 'true' ELSE 'false' END)
)
WHERE json_type(model_json, '$.flagOverrides."openai-responses-custom-tool-shim"') IS NOT NULL;

UPDATE upstream_models
SET model_json = json_insert(model_json, '$.enabledFlags[#]', 'custom-tool-shim')
WHERE NOT EXISTS (
  SELECT 1
  FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) AS flag
  WHERE flag.value = 'custom-tool-shim'
)
  AND EXISTS (
    SELECT 1
    FROM upstreams AS u
    WHERE u.id = upstream_models.upstream_id
      AND u.kind IN ('custom', 'ollama', 'vertex')
      AND COALESCE(
        IIF(
          upstream_models.source = 'manual',
          (
            SELECT json_extract(umm.config_json, '$.flagOverrides."custom-tool-shim"')
            FROM upstream_manual_models AS umm
            WHERE umm.upstream_id = upstream_models.upstream_id
              AND umm.public_model_id = upstream_models.model_id
              AND umm.kind = upstream_models.kind
            LIMIT 1
          ),
          NULL
        ),
        json_extract(u.flag_overrides, '$."custom-tool-shim"'),
        1
      ) = 1
  );

UPDATE upstream_models
SET model_json = json_set(model_json, '$.flagOverrides."custom-tool-shim"', json('true'))
WHERE source = 'auto'
  AND json_type(model_json, '$.endpoints.openaiChatCompletions') IS NOT NULL
  AND json_type(model_json, '$.endpoints.openaiResponses') IS NULL
  AND EXISTS (
    SELECT 1
    FROM upstreams AS u
    WHERE u.id = upstream_models.upstream_id
      AND u.kind = 'copilot'
  );

UPDATE upstream_models
SET model_json = json_insert(model_json, '$.enabledFlags[#]', 'custom-tool-shim')
WHERE source = 'auto'
  AND json_type(model_json, '$.endpoints.openaiChatCompletions') IS NOT NULL
  AND json_type(model_json, '$.endpoints.openaiResponses') IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) AS flag
    WHERE flag.value = 'custom-tool-shim'
  )
  AND EXISTS (
    SELECT 1
    FROM upstreams AS u
    WHERE u.id = upstream_models.upstream_id
      AND u.kind = 'copilot'
  );
