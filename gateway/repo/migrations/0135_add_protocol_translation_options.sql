-- Populate protocol-specific target and translation option defaults on cached
-- `upstream_models` rows so `model_json.options` remains a complete
-- `UpstreamOptionValues` map before background catalog refresh runs
-- (`MODEL_CATALOG_REVISION`).
UPDATE upstream_models
SET model_json = json_insert(
  model_json,
  '$.options.openaiChatCompletionsToolResultMedia', 'hoist-to-user',
  '$.options.anthropicMessagesFallbackMaxTokens', json('{"preset":"auto"}'),
  '$.options.geminiGenerateContentMissingThoughtSignature', 'skip-sentinel'
)
WHERE json_valid(model_json)
  AND json_type(model_json, '$.options') = 'object';
