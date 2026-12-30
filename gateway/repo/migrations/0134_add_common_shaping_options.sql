-- Populate common usage accounting and message shaping defaults on cached
-- `upstream_models` rows so `model_json.options` remains a complete
-- `UpstreamOptionValues` map before background catalog refresh runs
-- (`MODEL_CATALOG_REVISION`).
UPDATE upstream_models
SET model_json = json_insert(
  model_json,
  '$.options.usageReasoningTokensAccounting', 'auto',
  '$.options.forceBreakPrefixCache', json('false'),
  '$.options.mergeConsecutiveSameRole', json('false'),
  '$.options.minMaxTokens', 0,
  '$.options.budgetToEffortThresholds', json('{"lowMax":2048,"mediumMax":8192,"highMax":32768}')
)
WHERE json_valid(model_json)
  AND json_type(model_json, '$.options') = 'object';
