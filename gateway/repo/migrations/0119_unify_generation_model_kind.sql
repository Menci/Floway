-- Unify `chat` and `image` model kinds into `generation`, and rename the
-- generation-model metadata sub-object from `chat` to `generation` across
-- manual models, cached upstream models, and model aliases.
--
-- Previously `image` models carried no `chat` metadata block because `chat` was
-- restricted to `kind = 'chat'`. Populate explicit image-only modalities on
-- migrated `image` rows so downstream callers observe their exact input/output
-- contract immediately without waiting for a catalog refresh.

UPDATE upstream_manual_models
SET config_json = json_set(
  config_json,
  '$.generation',
  json('{"modalities":{"input":["text","image"],"output":["image"]}}')
)
WHERE kind = 'image'
  AND json_valid(config_json)
  AND json_type(config_json, '$.chat') IS NULL
  AND json_type(config_json, '$.generation') IS NULL;

UPDATE upstream_manual_models
SET config_json = json_set(
  json_remove(config_json, '$.chat'),
  '$.generation',
  json(json_extract(config_json, '$.chat'))
)
WHERE json_valid(config_json)
  AND json_type(config_json, '$.chat') = 'object';

UPDATE upstream_manual_models
SET kind = 'generation',
    config_json = CASE
      WHEN json_valid(config_json) AND json_extract(config_json, '$.kind') IN ('chat', 'image')
        THEN json_set(config_json, '$.kind', 'generation')
      ELSE config_json
    END
WHERE kind IN ('chat', 'image')
   OR (json_valid(config_json) AND json_extract(config_json, '$.kind') IN ('chat', 'image'));

-- `upstream_models` is keyed by `(upstream_id, model_id, kind)`. Drop any
-- `image` duplicate that would collide with a `chat` row on the same upstream
-- before collapsing both kinds into `generation`; the bumped
-- `MODEL_CATALOG_REVISION` refreshes all cached catalogs afterwards.
DELETE FROM upstream_models
WHERE kind = 'image'
  AND EXISTS (
    SELECT 1
    FROM upstream_models AS existing
    WHERE existing.upstream_id = upstream_models.upstream_id
      AND existing.model_id = upstream_models.model_id
      AND existing.kind = 'chat'
  );

UPDATE upstream_models
SET model_json = json_set(
  model_json,
  '$.generation',
  json('{"modalities":{"input":["text","image"],"output":["image"]}}')
)
WHERE kind = 'image'
  AND json_valid(model_json)
  AND json_type(model_json, '$.chat') IS NULL
  AND json_type(model_json, '$.generation') IS NULL;

UPDATE upstream_models
SET model_json = json_set(
  json_remove(model_json, '$.chat'),
  '$.generation',
  json(json_extract(model_json, '$.chat'))
)
WHERE json_valid(model_json)
  AND json_type(model_json, '$.chat') = 'object';

UPDATE upstream_models
SET kind = 'generation',
    model_json = CASE
      WHEN json_valid(model_json)
        THEN json_set(model_json, '$.kind', 'generation')
      ELSE model_json
    END
WHERE kind IN ('chat', 'image');

UPDATE model_aliases
SET announced_metadata_json = json_set(
  json_remove(announced_metadata_json, '$.chat'),
  '$.generation',
  json(json_extract(announced_metadata_json, '$.chat'))
)
WHERE announced_metadata_json IS NOT NULL
  AND json_valid(announced_metadata_json)
  AND json_type(announced_metadata_json, '$.chat') = 'object';

UPDATE model_aliases
SET kind = 'generation'
WHERE kind IN ('chat', 'image');
