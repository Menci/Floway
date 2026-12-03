-- Drop the `vendor-kimi` flag. Flat `cached_tokens` normalization now runs
-- unconditionally inside the OpenAI Chat Completions usage normalizer, so
-- `vendor-kimi` is removed from the flag catalog (packages/upstream/src/flags.ts).
--
-- Three passes cover every persisted location that can carry a flag id:
--   1. upstreams.flag_overrides
--   2. upstream_manual_models.config_json.flagOverrides
--   3. upstream_models.model_json.{enabledFlags, flagOverrides}

-- Pass 1: upstream-level flag_overrides.
UPDATE upstreams
SET flag_overrides = json_remove(flag_overrides, '$."vendor-kimi"')
WHERE json_valid(flag_overrides)
  AND json_type(flag_overrides, '$."vendor-kimi"') IS NOT NULL;

-- Pass 2: manual model overrides (upstream_manual_models.config_json.flagOverrides).
UPDATE upstream_manual_models
SET config_json = json_remove(config_json, '$.flagOverrides."vendor-kimi"')
WHERE json_valid(config_json)
  AND json_type(config_json, '$.flagOverrides."vendor-kimi"') IS NOT NULL;

-- Pass 3a: cached model effective flags (upstream_models.model_json.enabledFlags).
UPDATE upstream_models
SET model_json = json_set(
  model_json,
  '$.enabledFlags',
  json(
    COALESCE(
      (
        SELECT json_group_array(flag.value)
        FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) AS flag
        WHERE flag.value != 'vendor-kimi'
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
    WHERE flag.value = 'vendor-kimi'
  );

-- Pass 3b: cached model per-model flagOverrides (upstream_models.model_json.flagOverrides).
UPDATE upstream_models
SET model_json = json_remove(model_json, '$.flagOverrides."vendor-kimi"')
WHERE json_valid(model_json)
  AND json_type(model_json, '$.flagOverrides."vendor-kimi"') IS NOT NULL;
