-- Move `streamItemSerialization` out of upstream/model options into client
-- settings (`client_settings`). Drop persisted `streamItemSerialization` keys
-- from upstreams, manual models, and cached upstream models; the bumped
-- `MODEL_CATALOG_REVISION` refreshes all cached catalogs afterwards.
--
-- Three passes cover every persisted location that carried upstream options:
--   1. upstreams.option_overrides
--   2. upstream_manual_models.config_json.optionOverrides
--   3. upstream_models.model_json.{options, optionOverrides}

-- Pass 1: upstream-level option_overrides.
UPDATE upstreams
SET option_overrides = json_remove(option_overrides, '$.streamItemSerialization')
WHERE json_valid(option_overrides)
  AND json_type(option_overrides, '$.streamItemSerialization') IS NOT NULL;

-- Pass 2: manual model overrides (upstream_manual_models.config_json.optionOverrides).
UPDATE upstream_manual_models
SET config_json = CASE
  WHEN json_extract(json_remove(config_json, '$.optionOverrides.streamItemSerialization'), '$.optionOverrides') = '{}'
    THEN json_remove(config_json, '$.optionOverrides')
  ELSE json_remove(config_json, '$.optionOverrides.streamItemSerialization')
END
WHERE json_valid(config_json)
  AND json_type(config_json, '$.optionOverrides.streamItemSerialization') IS NOT NULL;

-- Pass 3a: cached model resolved options (upstream_models.model_json.options).
UPDATE upstream_models
SET model_json = json_remove(model_json, '$.options.streamItemSerialization')
WHERE json_valid(model_json)
  AND json_type(model_json, '$.options.streamItemSerialization') IS NOT NULL;

-- Pass 3b: cached model per-model optionOverrides (upstream_models.model_json.optionOverrides).
UPDATE upstream_models
SET model_json = CASE
  WHEN json_extract(json_remove(model_json, '$.optionOverrides.streamItemSerialization'), '$.optionOverrides') = '{}'
    THEN json_remove(model_json, '$.optionOverrides')
  ELSE json_remove(model_json, '$.optionOverrides.streamItemSerialization')
END
WHERE json_valid(model_json)
  AND json_type(model_json, '$.optionOverrides.streamItemSerialization') IS NOT NULL;
