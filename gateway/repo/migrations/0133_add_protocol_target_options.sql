-- Populate the `*TargetProtocol` defaults on cached `upstream_models` rows so
-- `model_json.options` remains a complete `UpstreamOptionValues` map before
-- background catalog refresh runs (`MODEL_CATALOG_REVISION`).
UPDATE upstream_models
SET model_json = json_insert(
  model_json,
  '$.options.openaiChatCompletionsTargetProtocol', 'auto',
  '$.options.openaiResponsesTargetProtocol', 'auto',
  '$.options.anthropicMessagesTargetProtocol', 'auto',
  '$.options.geminiGenerateContentTargetProtocol', 'auto'
)
WHERE json_valid(model_json)
  AND json_type(model_json, '$.options') = 'object';
