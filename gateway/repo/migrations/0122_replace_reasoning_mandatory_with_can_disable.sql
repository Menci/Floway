-- Replace the retired `generation.reasoning.mandatory` flag with
-- `generation.reasoning.can_disable`, and migrate `"none"` out of
-- `generation.reasoning.effort.supported` onto `can_disable: true`.
--
-- Three passes cover every persisted location that carried `generation.reasoning`:
--   1. upstream_manual_models.config_json
--   2. upstream_models.model_json
--   3. model_aliases.announced_metadata_json
--
-- Legacy `mandatory` values are discarded. Any `"none"` effort entry sets
-- `can_disable: true` and is removed from `effort.supported` (repairing
-- `effort.default` to the first remaining level, or dropping `effort` when
-- `"none"` was the sole entry). Any `reasoning` block left without `effort`,
-- `budget_tokens`, or `adaptive` is pruned along with an emptied `generation`
-- object; the bumped `MODEL_CATALOG_REVISION` refreshes managed catalogs.

-- Pass 1: manual model definitions (upstream_manual_models.config_json).
UPDATE upstream_manual_models
SET config_json = json_remove(config_json, '$.generation.reasoning.mandatory')
WHERE json_valid(config_json)
  AND json_type(config_json, '$.generation.reasoning.mandatory') IS NOT NULL;

UPDATE upstream_manual_models
SET config_json = json_set(
  config_json,
  '$.generation.reasoning.can_disable', json('true'),
  '$.generation.reasoning.effort.supported',
  json(
    COALESCE(
      (
        SELECT json_group_array(eff.value)
        FROM json_each(json_extract(upstream_manual_models.config_json, '$.generation.reasoning.effort.supported')) AS eff
        WHERE lower(eff.value) != 'none'
      ),
      '[]'
    )
  )
)
WHERE json_valid(config_json)
  AND json_type(config_json, '$.generation.reasoning.effort.supported') = 'array'
  AND EXISTS (
    SELECT 1
    FROM json_each(json_extract(config_json, '$.generation.reasoning.effort.supported')) AS eff
    WHERE lower(eff.value) = 'none'
  );

UPDATE upstream_manual_models
SET config_json = CASE
  WHEN json_array_length(config_json, '$.generation.reasoning.effort.supported') = 0
    THEN json_remove(config_json, '$.generation.reasoning.effort')
  ELSE json_set(
    config_json,
    '$.generation.reasoning.effort.default',
    json_extract(config_json, '$.generation.reasoning.effort.supported[0]')
  )
END
WHERE json_valid(config_json)
  AND json_type(config_json, '$.generation.reasoning.effort.supported') = 'array'
  AND (
    json_array_length(config_json, '$.generation.reasoning.effort.supported') = 0
    OR lower(COALESCE(json_extract(config_json, '$.generation.reasoning.effort.default'), '')) = 'none'
  );

UPDATE upstream_manual_models
SET config_json = json_remove(config_json, '$.generation.reasoning')
WHERE json_valid(config_json)
  AND json_type(config_json, '$.generation.reasoning') = 'object'
  AND json_type(config_json, '$.generation.reasoning.effort') IS NULL
  AND json_type(config_json, '$.generation.reasoning.budget_tokens') IS NULL
  AND json_type(config_json, '$.generation.reasoning.adaptive') IS NULL;

UPDATE upstream_manual_models
SET config_json = json_remove(config_json, '$.generation')
WHERE json_valid(config_json)
  AND json_extract(config_json, '$.generation') = '{}';

-- Pass 2: cached upstream models (upstream_models.model_json).
UPDATE upstream_models
SET model_json = json_remove(model_json, '$.generation.reasoning.mandatory')
WHERE json_valid(model_json)
  AND json_type(model_json, '$.generation.reasoning.mandatory') IS NOT NULL;

UPDATE upstream_models
SET model_json = json_set(
  model_json,
  '$.generation.reasoning.can_disable', json('true'),
  '$.generation.reasoning.effort.supported',
  json(
    COALESCE(
      (
        SELECT json_group_array(eff.value)
        FROM json_each(json_extract(upstream_models.model_json, '$.generation.reasoning.effort.supported')) AS eff
        WHERE lower(eff.value) != 'none'
      ),
      '[]'
    )
  )
)
WHERE json_valid(model_json)
  AND json_type(model_json, '$.generation.reasoning.effort.supported') = 'array'
  AND EXISTS (
    SELECT 1
    FROM json_each(json_extract(model_json, '$.generation.reasoning.effort.supported')) AS eff
    WHERE lower(eff.value) = 'none'
  );

UPDATE upstream_models
SET model_json = CASE
  WHEN json_array_length(model_json, '$.generation.reasoning.effort.supported') = 0
    THEN json_remove(model_json, '$.generation.reasoning.effort')
  ELSE json_set(
    model_json,
    '$.generation.reasoning.effort.default',
    json_extract(model_json, '$.generation.reasoning.effort.supported[0]')
  )
END
WHERE json_valid(model_json)
  AND json_type(model_json, '$.generation.reasoning.effort.supported') = 'array'
  AND (
    json_array_length(model_json, '$.generation.reasoning.effort.supported') = 0
    OR lower(COALESCE(json_extract(model_json, '$.generation.reasoning.effort.default'), '')) = 'none'
  );

UPDATE upstream_models
SET model_json = json_remove(model_json, '$.generation.reasoning')
WHERE json_valid(model_json)
  AND json_type(model_json, '$.generation.reasoning') = 'object'
  AND json_type(model_json, '$.generation.reasoning.effort') IS NULL
  AND json_type(model_json, '$.generation.reasoning.budget_tokens') IS NULL
  AND json_type(model_json, '$.generation.reasoning.adaptive') IS NULL;

UPDATE upstream_models
SET model_json = json_remove(model_json, '$.generation')
WHERE json_valid(model_json)
  AND json_extract(model_json, '$.generation') = '{}';

-- Pass 3: model aliases (model_aliases.announced_metadata_json).
UPDATE model_aliases
SET announced_metadata_json = json_remove(announced_metadata_json, '$.generation.reasoning.mandatory')
WHERE announced_metadata_json IS NOT NULL
  AND json_valid(announced_metadata_json)
  AND json_type(announced_metadata_json, '$.generation.reasoning.mandatory') IS NOT NULL;

UPDATE model_aliases
SET announced_metadata_json = json_set(
  announced_metadata_json,
  '$.generation.reasoning.can_disable', json('true'),
  '$.generation.reasoning.effort.supported',
  json(
    COALESCE(
      (
        SELECT json_group_array(eff.value)
        FROM json_each(json_extract(model_aliases.announced_metadata_json, '$.generation.reasoning.effort.supported')) AS eff
        WHERE lower(eff.value) != 'none'
      ),
      '[]'
    )
  )
)
WHERE announced_metadata_json IS NOT NULL
  AND json_valid(announced_metadata_json)
  AND json_type(announced_metadata_json, '$.generation.reasoning.effort.supported') = 'array'
  AND EXISTS (
    SELECT 1
    FROM json_each(json_extract(announced_metadata_json, '$.generation.reasoning.effort.supported')) AS eff
    WHERE lower(eff.value) = 'none'
  );

UPDATE model_aliases
SET announced_metadata_json = CASE
  WHEN json_array_length(announced_metadata_json, '$.generation.reasoning.effort.supported') = 0
    THEN json_remove(announced_metadata_json, '$.generation.reasoning.effort')
  ELSE json_set(
    announced_metadata_json,
    '$.generation.reasoning.effort.default',
    json_extract(announced_metadata_json, '$.generation.reasoning.effort.supported[0]')
  )
END
WHERE announced_metadata_json IS NOT NULL
  AND json_valid(announced_metadata_json)
  AND json_type(announced_metadata_json, '$.generation.reasoning.effort.supported') = 'array'
  AND (
    json_array_length(announced_metadata_json, '$.generation.reasoning.effort.supported') = 0
    OR lower(COALESCE(json_extract(announced_metadata_json, '$.generation.reasoning.effort.default'), '')) = 'none'
  );

UPDATE model_aliases
SET announced_metadata_json = json_remove(announced_metadata_json, '$.generation.reasoning')
WHERE announced_metadata_json IS NOT NULL
  AND json_valid(announced_metadata_json)
  AND json_type(announced_metadata_json, '$.generation.reasoning') = 'object'
  AND json_type(announced_metadata_json, '$.generation.reasoning.effort') IS NULL
  AND json_type(announced_metadata_json, '$.generation.reasoning.budget_tokens') IS NULL
  AND json_type(announced_metadata_json, '$.generation.reasoning.adaptive') IS NULL;

UPDATE model_aliases
SET announced_metadata_json = json_remove(announced_metadata_json, '$.generation')
WHERE announced_metadata_json IS NOT NULL
  AND json_valid(announced_metadata_json)
  AND json_extract(announced_metadata_json, '$.generation') = '{}';
