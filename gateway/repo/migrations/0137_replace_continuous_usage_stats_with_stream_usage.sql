-- Replace the boolean `openaiChatCompletionsContinuousUsageStats` option with
-- the 3-state enum `openaiChatCompletionsStreamUsage` (`include-usage` |
-- `continuous` | `omit`) across every persisted location; the bumped
-- `MODEL_CATALOG_REVISION` refreshes cached catalogs afterwards.
--
-- Mapping per legacy boolean value:
--   - true  -> 'continuous'
--   - false -> 'include-usage'

-- Pass 1: upstream-level option_overrides.
UPDATE upstreams
SET option_overrides = CASE json_type(option_overrides, '$.openaiChatCompletionsContinuousUsageStats')
  WHEN 'true' THEN json_remove(
    json_set(option_overrides, '$.openaiChatCompletionsStreamUsage', 'continuous'),
    '$.openaiChatCompletionsContinuousUsageStats'
  )
  WHEN 'false' THEN json_remove(
    json_set(option_overrides, '$.openaiChatCompletionsStreamUsage', 'include-usage'),
    '$.openaiChatCompletionsContinuousUsageStats'
  )
  ELSE json_remove(option_overrides, '$.openaiChatCompletionsContinuousUsageStats')
END
WHERE json_valid(option_overrides)
  AND json_type(option_overrides, '$.openaiChatCompletionsContinuousUsageStats') IS NOT NULL;

-- Pass 2: manual model overrides (upstream_manual_models.config_json.optionOverrides).
UPDATE upstream_manual_models
SET config_json = CASE json_type(config_json, '$.optionOverrides.openaiChatCompletionsContinuousUsageStats')
  WHEN 'true' THEN json_remove(
    json_set(config_json, '$.optionOverrides.openaiChatCompletionsStreamUsage', 'continuous'),
    '$.optionOverrides.openaiChatCompletionsContinuousUsageStats'
  )
  WHEN 'false' THEN json_remove(
    json_set(config_json, '$.optionOverrides.openaiChatCompletionsStreamUsage', 'include-usage'),
    '$.optionOverrides.openaiChatCompletionsContinuousUsageStats'
  )
  ELSE CASE
    WHEN json_extract(json_remove(config_json, '$.optionOverrides.openaiChatCompletionsContinuousUsageStats'), '$.optionOverrides') = '{}'
      THEN json_remove(config_json, '$.optionOverrides')
    ELSE json_remove(config_json, '$.optionOverrides.openaiChatCompletionsContinuousUsageStats')
  END
END
WHERE json_valid(config_json)
  AND json_type(config_json, '$.optionOverrides.openaiChatCompletionsContinuousUsageStats') IS NOT NULL;

-- Pass 3a: cached model resolved options (upstream_models.model_json.options).
UPDATE upstream_models
SET model_json = json_remove(
  json_set(
    model_json,
    '$.options.openaiChatCompletionsStreamUsage',
    CASE json_type(model_json, '$.options.openaiChatCompletionsContinuousUsageStats')
      WHEN 'true' THEN 'continuous'
      ELSE 'include-usage'
    END
  ),
  '$.options.openaiChatCompletionsContinuousUsageStats'
)
WHERE json_valid(model_json)
  AND json_type(model_json, '$.options') = 'object';

-- Pass 3b: cached model per-model optionOverrides (upstream_models.model_json.optionOverrides).
UPDATE upstream_models
SET model_json = CASE json_type(model_json, '$.optionOverrides.openaiChatCompletionsContinuousUsageStats')
  WHEN 'true' THEN json_remove(
    json_set(model_json, '$.optionOverrides.openaiChatCompletionsStreamUsage', 'continuous'),
    '$.optionOverrides.openaiChatCompletionsContinuousUsageStats'
  )
  WHEN 'false' THEN json_remove(
    json_set(model_json, '$.optionOverrides.openaiChatCompletionsStreamUsage', 'include-usage'),
    '$.optionOverrides.openaiChatCompletionsContinuousUsageStats'
  )
  ELSE CASE
    WHEN json_extract(json_remove(model_json, '$.optionOverrides.openaiChatCompletionsContinuousUsageStats'), '$.optionOverrides') = '{}'
      THEN json_remove(model_json, '$.optionOverrides')
    ELSE json_remove(model_json, '$.optionOverrides.openaiChatCompletionsContinuousUsageStats')
  END
END
WHERE json_valid(model_json)
  AND json_type(model_json, '$.optionOverrides.openaiChatCompletionsContinuousUsageStats') IS NOT NULL;
