-- Rename `openai-responses-custom-tool-shim` to `custom-tool-shim`, unifying
-- custom-tool lowering across both OpenAI Responses and OpenAI Chat Completions
-- targets, and backfill cached `upstream_models` rows whose default changed to
-- enabled (`custom`, `ollama`, `vertex`, and Chat-only `copilot` models).
--
-- Three passes cover every persisted location that carries a flag id:
--   1. upstreams.flag_overrides
--   2. upstream_manual_models.config_json.flagOverrides
--   3. upstream_models.model_json.{enabledFlags, flagOverrides}

-- Pass 1: upstream-level flag_overrides.
UPDATE upstreams
SET flag_overrides = CASE
  WHEN json_type(flag_overrides, '$."custom-tool-shim"') IS NULL
  THEN json_set(
    json_remove(flag_overrides, '$."openai-responses-custom-tool-shim"'),
    '$."custom-tool-shim"',
    json(CASE WHEN json_extract(flag_overrides, '$."openai-responses-custom-tool-shim"') = 1 THEN 'true' ELSE 'false' END)
  )
  ELSE json_remove(flag_overrides, '$."openai-responses-custom-tool-shim"')
END
WHERE json_valid(flag_overrides)
  AND json_type(flag_overrides, '$."openai-responses-custom-tool-shim"') IS NOT NULL;

-- Pass 2: manual model overrides (upstream_manual_models.config_json.flagOverrides).
UPDATE upstream_manual_models
SET config_json = CASE
  WHEN json_type(config_json, '$.flagOverrides."custom-tool-shim"') IS NULL
  THEN json_set(
    json_remove(config_json, '$.flagOverrides."openai-responses-custom-tool-shim"'),
    '$.flagOverrides."custom-tool-shim"',
    json(CASE WHEN json_extract(config_json, '$.flagOverrides."openai-responses-custom-tool-shim"') = 1 THEN 'true' ELSE 'false' END)
  )
  ELSE json_remove(config_json, '$.flagOverrides."openai-responses-custom-tool-shim"')
END
WHERE json_valid(config_json)
  AND json_type(config_json, '$.flagOverrides."openai-responses-custom-tool-shim"') IS NOT NULL;

-- Pass 3a: cached model effective flags (upstream_models.model_json.enabledFlags).
UPDATE upstream_models
SET model_json = json_set(
  model_json,
  '$.enabledFlags',
  json(
    COALESCE(
      (
        SELECT json_group_array(
          CASE
            WHEN flag.value = 'openai-responses-custom-tool-shim' THEN 'custom-tool-shim'
            ELSE flag.value
          END
        )
        FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) AS flag
        WHERE NOT (
          flag.value = 'openai-responses-custom-tool-shim'
          AND EXISTS (
            SELECT 1
            FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) AS existing
            WHERE existing.value = 'custom-tool-shim'
          )
        )
      ),
      '[]'
    )
  )
)
WHERE json_valid(model_json)
  AND json_type(model_json, '$.enabledFlags') = 'array'
  AND EXISTS (
    SELECT 1
    FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) AS flag
    WHERE flag.value = 'openai-responses-custom-tool-shim'
  );

-- Pass 3b: cached model per-model flagOverrides (upstream_models.model_json.flagOverrides).
UPDATE upstream_models
SET model_json = CASE
  WHEN json_type(model_json, '$.flagOverrides."custom-tool-shim"') IS NULL
  THEN json_set(
    json_remove(model_json, '$.flagOverrides."openai-responses-custom-tool-shim"'),
    '$.flagOverrides."custom-tool-shim"',
    json(CASE WHEN json_extract(model_json, '$.flagOverrides."openai-responses-custom-tool-shim"') = 1 THEN 'true' ELSE 'false' END)
  )
  ELSE json_remove(model_json, '$.flagOverrides."openai-responses-custom-tool-shim"')
END
WHERE json_valid(model_json)
  AND json_type(model_json, '$.flagOverrides."openai-responses-custom-tool-shim"') IS NOT NULL;

-- Pass 3c: backfill warm `upstream_models` rows whose default changed from off
-- to on for `custom`, `ollama`, and `vertex` upstreams unless an upstream or
-- model override explicitly disables `custom-tool-shim`.
UPDATE upstream_models
SET model_json = json_insert(model_json, '$.enabledFlags[#]', 'custom-tool-shim')
WHERE json_valid(model_json)
  AND json_type(model_json, '$.enabledFlags') = 'array'
  AND NOT EXISTS (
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
        CASE
          WHEN upstream_models.source = 'manual' THEN (
            SELECT json_extract(umm.config_json, '$.flagOverrides."custom-tool-shim"')
            FROM upstream_manual_models AS umm
            WHERE umm.upstream_id = upstream_models.upstream_id
              AND umm.public_model_id = upstream_models.model_id
              AND umm.kind = upstream_models.kind
              AND json_valid(umm.config_json)
            LIMIT 1
          )
          ELSE json_extract(upstream_models.model_json, '$.flagOverrides."custom-tool-shim"')
        END,
        CASE
          WHEN json_valid(u.flag_overrides)
          THEN json_extract(u.flag_overrides, '$."custom-tool-shim"')
          ELSE NULL
        END,
        1
      ) = 1
  );

-- Pass 3d: backfill warm Chat-only Copilot auto models with the provider
-- per-model `custom-tool-shim: true` overlay and effective flag.
UPDATE upstream_models
SET model_json = CASE
  WHEN json_type(model_json, '$.flagOverrides') = 'object'
  THEN json_set(model_json, '$.flagOverrides."custom-tool-shim"', json('true'))
  ELSE json_set(model_json, '$.flagOverrides', json('{"custom-tool-shim":true}'))
END
WHERE source = 'auto'
  AND json_valid(model_json)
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
  AND json_valid(model_json)
  AND json_type(model_json, '$.enabledFlags') = 'array'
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
