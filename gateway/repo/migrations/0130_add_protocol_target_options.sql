-- Add per-protocol target routing options (`*TargetProtocol`) to every cached
-- `upstream_models.model_json.options` object so cached reads succeed before
-- background catalog refresh completes under the bumped `MODEL_CATALOG_REVISION`.
UPDATE upstream_models
SET model_json = json_set(
  model_json,
  '$.options.openaiChatCompletionsTargetProtocol', 'auto',
  '$.options.openaiResponsesTargetProtocol', 'auto',
  '$.options.anthropicMessagesTargetProtocol', 'auto',
  '$.options.geminiGenerateContentTargetProtocol', 'auto'
)
WHERE json_valid(model_json)
  AND json_type(model_json, '$.options') = 'object';
