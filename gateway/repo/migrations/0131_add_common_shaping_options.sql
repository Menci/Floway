-- Add common usage accounting and message shaping options to every cached
-- `upstream_models.model_json.options` object so cached reads succeed before
-- background catalog refresh completes under the bumped `MODEL_CATALOG_REVISION`.
UPDATE upstream_models
SET model_json = json_set(
  model_json,
  '$.options.usageReasoningTokensAccounting', 'auto',
  '$.options.forceBreakPrefixCache', json('false'),
  '$.options.mergeConsecutiveSameRole', json('false'),
  '$.options.minMaxTokens', 0,
  '$.options.assistantPrefill', 'allow',
  '$.options.budgetToEffortThresholds', json('{"lowMax":2048,"mediumMax":8192,"highMax":32768}')
)
WHERE json_valid(model_json)
  AND json_type(model_json, '$.options') = 'object';
