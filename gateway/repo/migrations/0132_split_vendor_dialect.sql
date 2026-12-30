-- Split the bundled `vendorDialect` upstream option into orthogonal protocol
-- options across every persisted location that holds upstream options; the
-- bumped `MODEL_CATALOG_REVISION` refreshes cached catalogs afterwards.
--
-- Mapping per legacy `vendorDialect` value:
--   - deepseek -> openaiChatCompletionsMaxTokensParam = 'max_tokens',
--                 openaiChatCompletionsDisableThinkingStyle = 'deepseek-thinking-disabled',
--                 openaiChatCompletionsJsonSchemaFallback = 'downgrade-json-object'
--   - qwen     -> openaiChatCompletionsMaxTokensParam = 'max_tokens',
--                 openaiChatCompletionsDisableThinkingStyle = 'qwen-enable-thinking-false',
--                 openaiResponsesDisableThinkingStyle = 'enable-thinking-false'
--   - mistral  -> openaiChatCompletionsMaxTokensParam = 'max_tokens',
--                 openaiChatCompletionsStrictFieldWhitelist = 'mistral'
--   - standard -> explicit standard values for the 5 dialect-governed keys so
--                 a model-level `standard` override continues to override a
--                 non-standard upstream-level override.
--
-- Three passes cover every persisted location:
--   1. upstreams.option_overrides
--   2. upstream_manual_models.config_json.optionOverrides
--   3. upstream_models.model_json.{options, optionOverrides}

-- Pass 1: upstream-level option_overrides.
UPDATE upstreams
SET option_overrides = CASE json_extract(option_overrides, '$.vendorDialect')
  WHEN 'deepseek' THEN json_remove(
    json_set(
      option_overrides,
      '$.openaiChatCompletionsMaxTokensParam', 'max_tokens',
      '$.openaiChatCompletionsDisableThinkingStyle', 'deepseek-thinking-disabled',
      '$.openaiChatCompletionsJsonSchemaFallback', 'downgrade-json-object'
    ),
    '$.vendorDialect'
  )
  WHEN 'qwen' THEN json_remove(
    json_set(
      option_overrides,
      '$.openaiChatCompletionsMaxTokensParam', 'max_tokens',
      '$.openaiChatCompletionsDisableThinkingStyle', 'qwen-enable-thinking-false',
      '$.openaiResponsesDisableThinkingStyle', 'enable-thinking-false'
    ),
    '$.vendorDialect'
  )
  WHEN 'mistral' THEN json_remove(
    json_set(
      option_overrides,
      '$.openaiChatCompletionsMaxTokensParam', 'max_tokens',
      '$.openaiChatCompletionsStrictFieldWhitelist', 'mistral'
    ),
    '$.vendorDialect'
  )
  WHEN 'standard' THEN json_remove(
    json_set(
      option_overrides,
      '$.openaiChatCompletionsMaxTokensParam', 'max_completion_tokens',
      '$.openaiChatCompletionsDisableThinkingStyle', 'effort-none',
      '$.openaiChatCompletionsJsonSchemaFallback', 'native',
      '$.openaiChatCompletionsStrictFieldWhitelist', 'none',
      '$.openaiResponsesDisableThinkingStyle', 'effort-none'
    ),
    '$.vendorDialect'
  )
  ELSE json_remove(option_overrides, '$.vendorDialect')
END
WHERE json_valid(option_overrides)
  AND json_type(option_overrides, '$.vendorDialect') IS NOT NULL;

-- Pass 2: manual model overrides (upstream_manual_models.config_json.optionOverrides).
UPDATE upstream_manual_models
SET config_json = CASE json_extract(config_json, '$.optionOverrides.vendorDialect')
  WHEN 'deepseek' THEN json_remove(
    json_set(
      config_json,
      '$.optionOverrides.openaiChatCompletionsMaxTokensParam', 'max_tokens',
      '$.optionOverrides.openaiChatCompletionsDisableThinkingStyle', 'deepseek-thinking-disabled',
      '$.optionOverrides.openaiChatCompletionsJsonSchemaFallback', 'downgrade-json-object'
    ),
    '$.optionOverrides.vendorDialect'
  )
  WHEN 'qwen' THEN json_remove(
    json_set(
      config_json,
      '$.optionOverrides.openaiChatCompletionsMaxTokensParam', 'max_tokens',
      '$.optionOverrides.openaiChatCompletionsDisableThinkingStyle', 'qwen-enable-thinking-false',
      '$.optionOverrides.openaiResponsesDisableThinkingStyle', 'enable-thinking-false'
    ),
    '$.optionOverrides.vendorDialect'
  )
  WHEN 'mistral' THEN json_remove(
    json_set(
      config_json,
      '$.optionOverrides.openaiChatCompletionsMaxTokensParam', 'max_tokens',
      '$.optionOverrides.openaiChatCompletionsStrictFieldWhitelist', 'mistral'
    ),
    '$.optionOverrides.vendorDialect'
  )
  WHEN 'standard' THEN json_remove(
    json_set(
      config_json,
      '$.optionOverrides.openaiChatCompletionsMaxTokensParam', 'max_completion_tokens',
      '$.optionOverrides.openaiChatCompletionsDisableThinkingStyle', 'effort-none',
      '$.optionOverrides.openaiChatCompletionsJsonSchemaFallback', 'native',
      '$.optionOverrides.openaiChatCompletionsStrictFieldWhitelist', 'none',
      '$.optionOverrides.openaiResponsesDisableThinkingStyle', 'effort-none'
    ),
    '$.optionOverrides.vendorDialect'
  )
  ELSE CASE
    WHEN json_extract(json_remove(config_json, '$.optionOverrides.vendorDialect'), '$.optionOverrides') = '{}'
      THEN json_remove(config_json, '$.optionOverrides')
    ELSE json_remove(config_json, '$.optionOverrides.vendorDialect')
  END
END
WHERE json_valid(config_json)
  AND json_type(config_json, '$.optionOverrides.vendorDialect') IS NOT NULL;

-- Pass 3a: cached model resolved options (upstream_models.model_json.options).
-- Populate all 6 new option keys (the 5 dialect-governed keys plus
-- openaiChatCompletionsContinuousUsageStats = false) on every cached model so
-- runtime consumers observe a complete UpstreamOptionValues map before
-- background catalog refresh runs.
UPDATE upstream_models
SET model_json = json_remove(
  json_set(
    model_json,
    '$.options.openaiChatCompletionsMaxTokensParam',
    CASE json_extract(model_json, '$.options.vendorDialect')
      WHEN 'deepseek' THEN 'max_tokens'
      WHEN 'qwen' THEN 'max_tokens'
      WHEN 'mistral' THEN 'max_tokens'
      ELSE 'max_completion_tokens'
    END,
    '$.options.openaiChatCompletionsDisableThinkingStyle',
    CASE json_extract(model_json, '$.options.vendorDialect')
      WHEN 'deepseek' THEN 'deepseek-thinking-disabled'
      WHEN 'qwen' THEN 'qwen-enable-thinking-false'
      ELSE 'effort-none'
    END,
    '$.options.openaiChatCompletionsContinuousUsageStats',
    json('false'),
    '$.options.openaiChatCompletionsJsonSchemaFallback',
    CASE json_extract(model_json, '$.options.vendorDialect')
      WHEN 'deepseek' THEN 'downgrade-json-object'
      ELSE 'native'
    END,
    '$.options.openaiChatCompletionsStrictFieldWhitelist',
    CASE json_extract(model_json, '$.options.vendorDialect')
      WHEN 'mistral' THEN 'mistral'
      ELSE 'none'
    END,
    '$.options.openaiResponsesDisableThinkingStyle',
    CASE json_extract(model_json, '$.options.vendorDialect')
      WHEN 'qwen' THEN 'enable-thinking-false'
      ELSE 'effort-none'
    END
  ),
  '$.options.vendorDialect'
)
WHERE json_valid(model_json)
  AND json_type(model_json, '$.options') = 'object';

-- Pass 3b: cached model per-model optionOverrides (upstream_models.model_json.optionOverrides).
UPDATE upstream_models
SET model_json = CASE json_extract(model_json, '$.optionOverrides.vendorDialect')
  WHEN 'deepseek' THEN json_remove(
    json_set(
      model_json,
      '$.optionOverrides.openaiChatCompletionsMaxTokensParam', 'max_tokens',
      '$.optionOverrides.openaiChatCompletionsDisableThinkingStyle', 'deepseek-thinking-disabled',
      '$.optionOverrides.openaiChatCompletionsJsonSchemaFallback', 'downgrade-json-object'
    ),
    '$.optionOverrides.vendorDialect'
  )
  WHEN 'qwen' THEN json_remove(
    json_set(
      model_json,
      '$.optionOverrides.openaiChatCompletionsMaxTokensParam', 'max_tokens',
      '$.optionOverrides.openaiChatCompletionsDisableThinkingStyle', 'qwen-enable-thinking-false',
      '$.optionOverrides.openaiResponsesDisableThinkingStyle', 'enable-thinking-false'
    ),
    '$.optionOverrides.vendorDialect'
  )
  WHEN 'mistral' THEN json_remove(
    json_set(
      model_json,
      '$.optionOverrides.openaiChatCompletionsMaxTokensParam', 'max_tokens',
      '$.optionOverrides.openaiChatCompletionsStrictFieldWhitelist', 'mistral'
    ),
    '$.optionOverrides.vendorDialect'
  )
  WHEN 'standard' THEN json_remove(
    json_set(
      model_json,
      '$.optionOverrides.openaiChatCompletionsMaxTokensParam', 'max_completion_tokens',
      '$.optionOverrides.openaiChatCompletionsDisableThinkingStyle', 'effort-none',
      '$.optionOverrides.openaiChatCompletionsJsonSchemaFallback', 'native',
      '$.optionOverrides.openaiChatCompletionsStrictFieldWhitelist', 'none',
      '$.optionOverrides.openaiResponsesDisableThinkingStyle', 'effort-none'
    ),
    '$.optionOverrides.vendorDialect'
  )
  ELSE CASE
    WHEN json_extract(json_remove(model_json, '$.optionOverrides.vendorDialect'), '$.optionOverrides') = '{}'
      THEN json_remove(model_json, '$.optionOverrides')
    ELSE json_remove(model_json, '$.optionOverrides.vendorDialect')
  END
END
WHERE json_valid(model_json)
  AND json_type(model_json, '$.optionOverrides.vendorDialect') IS NOT NULL;
