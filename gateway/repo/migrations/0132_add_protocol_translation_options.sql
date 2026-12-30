-- Add protocol-specific target and translation options to every cached
-- `upstream_models.model_json.options` object so cached reads succeed before
-- background catalog refresh completes under the bumped `MODEL_CATALOG_REVISION`.
UPDATE upstream_models
SET model_json = json_set(
  model_json,
  '$.options.openaiChatCompletionsToolResultMedia', 'hoist-to-user',
  '$.options.anthropicMessagesTopLevelUnionToolSchema', 'envelope',
  '$.options.anthropicMessagesFallbackMaxTokens', json('{"preset":"auto"}'),
  '$.options.anthropicMessagesThinkingModeTranslation', 'auto',
  '$.options.geminiGenerateContentThinkingControlStyle', 'auto',
  '$.options.geminiGenerateContentMissingThoughtSignature', 'skip-sentinel'
)
WHERE json_valid(model_json)
  AND json_type(model_json, '$.options') = 'object';
