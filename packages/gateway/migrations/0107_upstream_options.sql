-- Migrate legacy boolean feature flags to strongly typed upstream options
-- (packages/upstream/src/options.ts).
--
-- Three passes cover every persisted location that carried flag data:
--   1. upstream_manual_models.config_json.flagOverrides -> $.optionOverrides
--   2. upstream_models.model_json.{enabledFlags, flagOverrides} -> $.options / $.optionOverrides
--   3. upstreams.flag_overrides -> upstreams.option_overrides (renamed column)
--
-- Child tables run before Pass 3 so they can join against the original
-- `upstreams.flag_overrides` when resolving cross-layer multi-flag groups
-- (vendorDialect, instructionRole, inlineSystem, openaiResponsesCompaction).

-- Pass 1: manual model overrides (upstream_manual_models.config_json).
UPDATE upstream_manual_models
SET config_json = CASE
  WHEN (
    SELECT COUNT(*)
    FROM (
      WITH
        m AS (SELECT json_extract(upstream_manual_models.config_json, '$.flagOverrides') AS f),
        u AS (SELECT kind, flag_overrides AS uf FROM upstreams WHERE id = upstream_manual_models.upstream_id)
      SELECT k, v FROM (
        SELECT 'vendorDialect' AS k,
          CASE
            WHEN json_type(m.f, '$."vendor-deepseek"') IS NULL
             AND json_type(m.f, '$."vendor-qwen"') IS NULL
             AND json_type(m.f, '$."vendor-mistral"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."vendor-deepseek"'), json_extract(u.uf, '$."vendor-deepseek"'), 0) = 1 THEN '"deepseek"'
            WHEN COALESCE(json_extract(m.f, '$."vendor-qwen"'), json_extract(u.uf, '$."vendor-qwen"'), 0) = 1 THEN '"qwen"'
            WHEN COALESCE(json_extract(m.f, '$."vendor-mistral"'), json_extract(u.uf, '$."vendor-mistral"'), 0) = 1 THEN '"mistral"'
            ELSE '"standard"'
          END AS v
        FROM m, u
        UNION ALL
        SELECT 'streamItemSerialization',
          CASE json_extract(m.f, '$."serialize-stream-items"') WHEN 1 THEN '"always"' WHEN 0 THEN '"auto"' END
        FROM m
        UNION ALL
        SELECT 'usageCachedTokensAccounting',
          CASE json_extract(m.f, '$."usage-exclusive-cached-tokens"') WHEN 1 THEN '"exclusive"' WHEN 0 THEN '"auto"' END
        FROM m
        UNION ALL
        SELECT 'stripPromptCacheKey',
          CASE json_extract(m.f, '$."strip-prompt-cache-key"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'instructionRole',
          CASE
            WHEN json_type(m.f, '$."rewrite-developer-to-system"') IS NULL
             AND json_type(m.f, '$."rewrite-system-to-developer"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."rewrite-developer-to-system"'), json_extract(u.uf, '$."rewrite-developer-to-system"'), 0) = 1 THEN '"system"'
            WHEN COALESCE(json_extract(m.f, '$."rewrite-system-to-developer"'), json_extract(u.uf, '$."rewrite-system-to-developer"'), CASE WHEN u.kind = 'chatgpt' THEN 1 ELSE 0 END) = 1 THEN '"developer"'
            ELSE '"preserve"'
          END
        FROM m, u
        UNION ALL
        SELECT 'inlineSystem',
          CASE
            WHEN json_type(m.f, '$."rewrite-mid-conv-system-to-user"') IS NULL
             AND json_type(m.f, '$."rewrite-disallowed-mid-conv-system-to-user"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."rewrite-mid-conv-system-to-user"'), json_extract(u.uf, '$."rewrite-mid-conv-system-to-user"'), 0) = 1 THEN '"rewrite-all"'
            WHEN COALESCE(json_extract(m.f, '$."rewrite-disallowed-mid-conv-system-to-user"'), json_extract(u.uf, '$."rewrite-disallowed-mid-conv-system-to-user"'), CASE WHEN u.kind = 'claude-code' THEN 1 ELSE 0 END) = 1 THEN '"rewrite-disallowed"'
            ELSE '"keep"'
          END
        FROM m, u
        UNION ALL
        SELECT 'disableReasoningOnForcedToolChoice',
          CASE json_extract(m.f, '$."disable-reasoning-on-forced-tool-choice"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'emptyToolsToolChoiceNone',
          CASE json_extract(m.f, '$."empty-tools-tool-choice-none"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesCompaction',
          CASE
            WHEN json_type(m.f, '$."openai-responses-compact-shim"') IS NULL
             AND json_type(m.f, '$."openai-responses-compact-decrypt"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."openai-responses-compact-shim"'), json_extract(u.uf, '$."openai-responses-compact-shim"'), 1) = 1 THEN '"shim"'
            WHEN COALESCE(json_extract(m.f, '$."openai-responses-compact-decrypt"'), json_extract(u.uf, '$."openai-responses-compact-decrypt"'), 0) = 1 THEN '"native-decrypt"'
            ELSE '"native"'
          END
        FROM m, u
        UNION ALL
        SELECT 'openaiResponsesWebSearch',
          CASE json_extract(m.f, '$."openai-responses-web-search-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesImageGeneration',
          CASE json_extract(m.f, '$."openai-responses-image-generation-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesCollaboration',
          CASE json_extract(m.f, '$."openai-responses-collaboration-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesCustomTools',
          CASE json_extract(m.f, '$."openai-responses-custom-tool-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesAgentMessages',
          CASE json_extract(m.f, '$."openai-responses-agent-message-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesStandaloneToolOutput',
          CASE json_extract(m.f, '$."openai-responses-standalone-tool-output-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesNullUnresolvedFunctionCallNamespace',
          CASE json_extract(m.f, '$."openai-responses-null-unresolved-function-call-namespace"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesStore',
          CASE json_extract(m.f, '$."openai-responses-store-false"') WHEN 1 THEN '"force-false"' WHEN 0 THEN '"preserve"' END
        FROM m
        UNION ALL
        SELECT 'anthropicMessagesWebSearch',
          CASE json_extract(m.f, '$."anthropic-messages-web-search-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'anthropicMessagesStripBillingAttribution',
          CASE json_extract(m.f, '$."strip-billing-attribution"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
      )
      WHERE v IS NOT NULL
    )
  ) = 0 THEN json_remove(config_json, '$.flagOverrides')
  ELSE json_set(
    json_remove(config_json, '$.flagOverrides'),
    '$.optionOverrides',
    json((
      WITH
        m AS (SELECT json_extract(upstream_manual_models.config_json, '$.flagOverrides') AS f),
        u AS (SELECT kind, flag_overrides AS uf FROM upstreams WHERE id = upstream_manual_models.upstream_id)
      SELECT json_group_object(k, json(v))
      FROM (
        SELECT 'vendorDialect' AS k,
          CASE
            WHEN json_type(m.f, '$."vendor-deepseek"') IS NULL
             AND json_type(m.f, '$."vendor-qwen"') IS NULL
             AND json_type(m.f, '$."vendor-mistral"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."vendor-deepseek"'), json_extract(u.uf, '$."vendor-deepseek"'), 0) = 1 THEN '"deepseek"'
            WHEN COALESCE(json_extract(m.f, '$."vendor-qwen"'), json_extract(u.uf, '$."vendor-qwen"'), 0) = 1 THEN '"qwen"'
            WHEN COALESCE(json_extract(m.f, '$."vendor-mistral"'), json_extract(u.uf, '$."vendor-mistral"'), 0) = 1 THEN '"mistral"'
            ELSE '"standard"'
          END AS v
        FROM m, u
        UNION ALL
        SELECT 'streamItemSerialization',
          CASE json_extract(m.f, '$."serialize-stream-items"') WHEN 1 THEN '"always"' WHEN 0 THEN '"auto"' END
        FROM m
        UNION ALL
        SELECT 'usageCachedTokensAccounting',
          CASE json_extract(m.f, '$."usage-exclusive-cached-tokens"') WHEN 1 THEN '"exclusive"' WHEN 0 THEN '"auto"' END
        FROM m
        UNION ALL
        SELECT 'stripPromptCacheKey',
          CASE json_extract(m.f, '$."strip-prompt-cache-key"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'instructionRole',
          CASE
            WHEN json_type(m.f, '$."rewrite-developer-to-system"') IS NULL
             AND json_type(m.f, '$."rewrite-system-to-developer"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."rewrite-developer-to-system"'), json_extract(u.uf, '$."rewrite-developer-to-system"'), 0) = 1 THEN '"system"'
            WHEN COALESCE(json_extract(m.f, '$."rewrite-system-to-developer"'), json_extract(u.uf, '$."rewrite-system-to-developer"'), CASE WHEN u.kind = 'chatgpt' THEN 1 ELSE 0 END) = 1 THEN '"developer"'
            ELSE '"preserve"'
          END
        FROM m, u
        UNION ALL
        SELECT 'inlineSystem',
          CASE
            WHEN json_type(m.f, '$."rewrite-mid-conv-system-to-user"') IS NULL
             AND json_type(m.f, '$."rewrite-disallowed-mid-conv-system-to-user"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."rewrite-mid-conv-system-to-user"'), json_extract(u.uf, '$."rewrite-mid-conv-system-to-user"'), 0) = 1 THEN '"rewrite-all"'
            WHEN COALESCE(json_extract(m.f, '$."rewrite-disallowed-mid-conv-system-to-user"'), json_extract(u.uf, '$."rewrite-disallowed-mid-conv-system-to-user"'), CASE WHEN u.kind = 'claude-code' THEN 1 ELSE 0 END) = 1 THEN '"rewrite-disallowed"'
            ELSE '"keep"'
          END
        FROM m, u
        UNION ALL
        SELECT 'disableReasoningOnForcedToolChoice',
          CASE json_extract(m.f, '$."disable-reasoning-on-forced-tool-choice"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'emptyToolsToolChoiceNone',
          CASE json_extract(m.f, '$."empty-tools-tool-choice-none"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesCompaction',
          CASE
            WHEN json_type(m.f, '$."openai-responses-compact-shim"') IS NULL
             AND json_type(m.f, '$."openai-responses-compact-decrypt"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."openai-responses-compact-shim"'), json_extract(u.uf, '$."openai-responses-compact-shim"'), 1) = 1 THEN '"shim"'
            WHEN COALESCE(json_extract(m.f, '$."openai-responses-compact-decrypt"'), json_extract(u.uf, '$."openai-responses-compact-decrypt"'), 0) = 1 THEN '"native-decrypt"'
            ELSE '"native"'
          END
        FROM m, u
        UNION ALL
        SELECT 'openaiResponsesWebSearch',
          CASE json_extract(m.f, '$."openai-responses-web-search-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesImageGeneration',
          CASE json_extract(m.f, '$."openai-responses-image-generation-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesCollaboration',
          CASE json_extract(m.f, '$."openai-responses-collaboration-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesCustomTools',
          CASE json_extract(m.f, '$."openai-responses-custom-tool-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesAgentMessages',
          CASE json_extract(m.f, '$."openai-responses-agent-message-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesStandaloneToolOutput',
          CASE json_extract(m.f, '$."openai-responses-standalone-tool-output-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesNullUnresolvedFunctionCallNamespace',
          CASE json_extract(m.f, '$."openai-responses-null-unresolved-function-call-namespace"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesStore',
          CASE json_extract(m.f, '$."openai-responses-store-false"') WHEN 1 THEN '"force-false"' WHEN 0 THEN '"preserve"' END
        FROM m
        UNION ALL
        SELECT 'anthropicMessagesWebSearch',
          CASE json_extract(m.f, '$."anthropic-messages-web-search-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'anthropicMessagesStripBillingAttribution',
          CASE json_extract(m.f, '$."strip-billing-attribution"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
      )
      WHERE v IS NOT NULL
    ))
  )
END
WHERE json_valid(config_json)
  AND json_type(config_json, '$.flagOverrides') = 'object';

-- Pass 2a: cached model resolved flags (upstream_models.model_json.enabledFlags -> $.options).
UPDATE upstream_models
SET model_json = json_set(
  json_remove(model_json, '$.enabledFlags'),
  '$.options',
  json_object(
    'anthropicMessagesStripBillingAttribution',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'strip-billing-attribution') THEN json('true') ELSE json('false') END,
    'anthropicMessagesWebSearch',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'anthropic-messages-web-search-shim') THEN 'shim' ELSE 'native' END,
    'disableReasoningOnForcedToolChoice',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'disable-reasoning-on-forced-tool-choice') THEN json('true') ELSE json('false') END,
    'emptyToolsToolChoiceNone',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'empty-tools-tool-choice-none') THEN json('true') ELSE json('false') END,
    'inlineSystem',
    CASE
      WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'rewrite-mid-conv-system-to-user') THEN 'rewrite-all'
      WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'rewrite-disallowed-mid-conv-system-to-user') THEN 'rewrite-disallowed'
      ELSE 'keep'
    END,
    'instructionRole',
    CASE
      WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'rewrite-developer-to-system') THEN 'system'
      WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'rewrite-system-to-developer') THEN 'developer'
      ELSE 'preserve'
    END,
    'openaiResponsesAgentMessages',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'openai-responses-agent-message-shim') THEN 'shim' ELSE 'native' END,
    'openaiResponsesCollaboration',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'openai-responses-collaboration-shim') THEN 'shim' ELSE 'native' END,
    'openaiResponsesCompaction',
    CASE
      WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'openai-responses-compact-shim') THEN 'shim'
      WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'openai-responses-compact-decrypt') THEN 'native-decrypt'
      ELSE 'native'
    END,
    'openaiResponsesCustomTools',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'openai-responses-custom-tool-shim') THEN 'shim' ELSE 'native' END,
    'openaiResponsesImageGeneration',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'openai-responses-image-generation-shim') THEN 'shim' ELSE 'native' END,
    'openaiResponsesNullUnresolvedFunctionCallNamespace',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'openai-responses-null-unresolved-function-call-namespace') THEN json('true') ELSE json('false') END,
    'openaiResponsesStandaloneToolOutput',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'openai-responses-standalone-tool-output-shim') THEN 'shim' ELSE 'native' END,
    'openaiResponsesStore',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'openai-responses-store-false') THEN 'force-false' ELSE 'preserve' END,
    'openaiResponsesWebSearch',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'openai-responses-web-search-shim') THEN 'shim' ELSE 'native' END,
    'streamItemSerialization',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'serialize-stream-items') THEN 'always' ELSE 'auto' END,
    'stripPromptCacheKey',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'strip-prompt-cache-key') THEN json('true') ELSE json('false') END,
    'usageCachedTokensAccounting',
    CASE WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'usage-exclusive-cached-tokens') THEN 'exclusive' ELSE 'auto' END,
    'vendorDialect',
    CASE
      WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'vendor-deepseek') THEN 'deepseek'
      WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'vendor-qwen') THEN 'qwen'
      WHEN EXISTS (SELECT 1 FROM json_each(json_extract(upstream_models.model_json, '$.enabledFlags')) WHERE value = 'vendor-mistral') THEN 'mistral'
      ELSE 'standard'
    END
  )
)
WHERE json_valid(model_json)
  AND json_type(model_json, '$.enabledFlags') = 'array';

-- Pass 2b: cached model per-model flagOverrides (upstream_models.model_json.flagOverrides -> $.optionOverrides).
UPDATE upstream_models
SET model_json = CASE
  WHEN (
    SELECT COUNT(*)
    FROM (
      WITH
        m AS (SELECT json_extract(upstream_models.model_json, '$.flagOverrides') AS f),
        u AS (SELECT kind, flag_overrides AS uf FROM upstreams WHERE id = upstream_models.upstream_id)
      SELECT k, v FROM (
        SELECT 'vendorDialect' AS k,
          CASE
            WHEN json_type(m.f, '$."vendor-deepseek"') IS NULL
             AND json_type(m.f, '$."vendor-qwen"') IS NULL
             AND json_type(m.f, '$."vendor-mistral"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."vendor-deepseek"'), json_extract(u.uf, '$."vendor-deepseek"'), 0) = 1 THEN '"deepseek"'
            WHEN COALESCE(json_extract(m.f, '$."vendor-qwen"'), json_extract(u.uf, '$."vendor-qwen"'), 0) = 1 THEN '"qwen"'
            WHEN COALESCE(json_extract(m.f, '$."vendor-mistral"'), json_extract(u.uf, '$."vendor-mistral"'), 0) = 1 THEN '"mistral"'
            ELSE '"standard"'
          END AS v
        FROM m, u
        UNION ALL
        SELECT 'streamItemSerialization',
          CASE json_extract(m.f, '$."serialize-stream-items"') WHEN 1 THEN '"always"' WHEN 0 THEN '"auto"' END
        FROM m
        UNION ALL
        SELECT 'usageCachedTokensAccounting',
          CASE json_extract(m.f, '$."usage-exclusive-cached-tokens"') WHEN 1 THEN '"exclusive"' WHEN 0 THEN '"auto"' END
        FROM m
        UNION ALL
        SELECT 'stripPromptCacheKey',
          CASE json_extract(m.f, '$."strip-prompt-cache-key"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'instructionRole',
          CASE
            WHEN json_type(m.f, '$."rewrite-developer-to-system"') IS NULL
             AND json_type(m.f, '$."rewrite-system-to-developer"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."rewrite-developer-to-system"'), json_extract(u.uf, '$."rewrite-developer-to-system"'), 0) = 1 THEN '"system"'
            WHEN COALESCE(json_extract(m.f, '$."rewrite-system-to-developer"'), json_extract(u.uf, '$."rewrite-system-to-developer"'), CASE WHEN u.kind = 'chatgpt' THEN 1 ELSE 0 END) = 1 THEN '"developer"'
            ELSE '"preserve"'
          END
        FROM m, u
        UNION ALL
        SELECT 'inlineSystem',
          CASE
            WHEN json_type(m.f, '$."rewrite-mid-conv-system-to-user"') IS NULL
             AND json_type(m.f, '$."rewrite-disallowed-mid-conv-system-to-user"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."rewrite-mid-conv-system-to-user"'), json_extract(u.uf, '$."rewrite-mid-conv-system-to-user"'), 0) = 1 THEN '"rewrite-all"'
            WHEN COALESCE(json_extract(m.f, '$."rewrite-disallowed-mid-conv-system-to-user"'), json_extract(u.uf, '$."rewrite-disallowed-mid-conv-system-to-user"'), CASE WHEN u.kind = 'claude-code' THEN 1 ELSE 0 END) = 1 THEN '"rewrite-disallowed"'
            ELSE '"keep"'
          END
        FROM m, u
        UNION ALL
        SELECT 'disableReasoningOnForcedToolChoice',
          CASE json_extract(m.f, '$."disable-reasoning-on-forced-tool-choice"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'emptyToolsToolChoiceNone',
          CASE json_extract(m.f, '$."empty-tools-tool-choice-none"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesCompaction',
          CASE
            WHEN json_type(m.f, '$."openai-responses-compact-shim"') IS NULL
             AND json_type(m.f, '$."openai-responses-compact-decrypt"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."openai-responses-compact-shim"'), json_extract(u.uf, '$."openai-responses-compact-shim"'), 1) = 1 THEN '"shim"'
            WHEN COALESCE(json_extract(m.f, '$."openai-responses-compact-decrypt"'), json_extract(u.uf, '$."openai-responses-compact-decrypt"'), 0) = 1 THEN '"native-decrypt"'
            ELSE '"native"'
          END
        FROM m, u
        UNION ALL
        SELECT 'openaiResponsesWebSearch',
          CASE json_extract(m.f, '$."openai-responses-web-search-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesImageGeneration',
          CASE json_extract(m.f, '$."openai-responses-image-generation-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesCollaboration',
          CASE json_extract(m.f, '$."openai-responses-collaboration-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesCustomTools',
          CASE json_extract(m.f, '$."openai-responses-custom-tool-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesAgentMessages',
          CASE json_extract(m.f, '$."openai-responses-agent-message-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesStandaloneToolOutput',
          CASE json_extract(m.f, '$."openai-responses-standalone-tool-output-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesNullUnresolvedFunctionCallNamespace',
          CASE json_extract(m.f, '$."openai-responses-null-unresolved-function-call-namespace"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesStore',
          CASE json_extract(m.f, '$."openai-responses-store-false"') WHEN 1 THEN '"force-false"' WHEN 0 THEN '"preserve"' END
        FROM m
        UNION ALL
        SELECT 'anthropicMessagesWebSearch',
          CASE json_extract(m.f, '$."anthropic-messages-web-search-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'anthropicMessagesStripBillingAttribution',
          CASE json_extract(m.f, '$."strip-billing-attribution"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
      )
      WHERE v IS NOT NULL
    )
  ) = 0 THEN json_remove(model_json, '$.flagOverrides')
  ELSE json_set(
    json_remove(model_json, '$.flagOverrides'),
    '$.optionOverrides',
    json((
      WITH
        m AS (SELECT json_extract(upstream_models.model_json, '$.flagOverrides') AS f),
        u AS (SELECT kind, flag_overrides AS uf FROM upstreams WHERE id = upstream_models.upstream_id)
      SELECT json_group_object(k, json(v))
      FROM (
        SELECT 'vendorDialect' AS k,
          CASE
            WHEN json_type(m.f, '$."vendor-deepseek"') IS NULL
             AND json_type(m.f, '$."vendor-qwen"') IS NULL
             AND json_type(m.f, '$."vendor-mistral"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."vendor-deepseek"'), json_extract(u.uf, '$."vendor-deepseek"'), 0) = 1 THEN '"deepseek"'
            WHEN COALESCE(json_extract(m.f, '$."vendor-qwen"'), json_extract(u.uf, '$."vendor-qwen"'), 0) = 1 THEN '"qwen"'
            WHEN COALESCE(json_extract(m.f, '$."vendor-mistral"'), json_extract(u.uf, '$."vendor-mistral"'), 0) = 1 THEN '"mistral"'
            ELSE '"standard"'
          END AS v
        FROM m, u
        UNION ALL
        SELECT 'streamItemSerialization',
          CASE json_extract(m.f, '$."serialize-stream-items"') WHEN 1 THEN '"always"' WHEN 0 THEN '"auto"' END
        FROM m
        UNION ALL
        SELECT 'usageCachedTokensAccounting',
          CASE json_extract(m.f, '$."usage-exclusive-cached-tokens"') WHEN 1 THEN '"exclusive"' WHEN 0 THEN '"auto"' END
        FROM m
        UNION ALL
        SELECT 'stripPromptCacheKey',
          CASE json_extract(m.f, '$."strip-prompt-cache-key"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'instructionRole',
          CASE
            WHEN json_type(m.f, '$."rewrite-developer-to-system"') IS NULL
             AND json_type(m.f, '$."rewrite-system-to-developer"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."rewrite-developer-to-system"'), json_extract(u.uf, '$."rewrite-developer-to-system"'), 0) = 1 THEN '"system"'
            WHEN COALESCE(json_extract(m.f, '$."rewrite-system-to-developer"'), json_extract(u.uf, '$."rewrite-system-to-developer"'), CASE WHEN u.kind = 'chatgpt' THEN 1 ELSE 0 END) = 1 THEN '"developer"'
            ELSE '"preserve"'
          END
        FROM m, u
        UNION ALL
        SELECT 'inlineSystem',
          CASE
            WHEN json_type(m.f, '$."rewrite-mid-conv-system-to-user"') IS NULL
             AND json_type(m.f, '$."rewrite-disallowed-mid-conv-system-to-user"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."rewrite-mid-conv-system-to-user"'), json_extract(u.uf, '$."rewrite-mid-conv-system-to-user"'), 0) = 1 THEN '"rewrite-all"'
            WHEN COALESCE(json_extract(m.f, '$."rewrite-disallowed-mid-conv-system-to-user"'), json_extract(u.uf, '$."rewrite-disallowed-mid-conv-system-to-user"'), CASE WHEN u.kind = 'claude-code' THEN 1 ELSE 0 END) = 1 THEN '"rewrite-disallowed"'
            ELSE '"keep"'
          END
        FROM m, u
        UNION ALL
        SELECT 'disableReasoningOnForcedToolChoice',
          CASE json_extract(m.f, '$."disable-reasoning-on-forced-tool-choice"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'emptyToolsToolChoiceNone',
          CASE json_extract(m.f, '$."empty-tools-tool-choice-none"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesCompaction',
          CASE
            WHEN json_type(m.f, '$."openai-responses-compact-shim"') IS NULL
             AND json_type(m.f, '$."openai-responses-compact-decrypt"') IS NULL THEN NULL
            WHEN COALESCE(json_extract(m.f, '$."openai-responses-compact-shim"'), json_extract(u.uf, '$."openai-responses-compact-shim"'), 1) = 1 THEN '"shim"'
            WHEN COALESCE(json_extract(m.f, '$."openai-responses-compact-decrypt"'), json_extract(u.uf, '$."openai-responses-compact-decrypt"'), 0) = 1 THEN '"native-decrypt"'
            ELSE '"native"'
          END
        FROM m, u
        UNION ALL
        SELECT 'openaiResponsesWebSearch',
          CASE json_extract(m.f, '$."openai-responses-web-search-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesImageGeneration',
          CASE json_extract(m.f, '$."openai-responses-image-generation-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesCollaboration',
          CASE json_extract(m.f, '$."openai-responses-collaboration-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesCustomTools',
          CASE json_extract(m.f, '$."openai-responses-custom-tool-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesAgentMessages',
          CASE json_extract(m.f, '$."openai-responses-agent-message-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesStandaloneToolOutput',
          CASE json_extract(m.f, '$."openai-responses-standalone-tool-output-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesNullUnresolvedFunctionCallNamespace',
          CASE json_extract(m.f, '$."openai-responses-null-unresolved-function-call-namespace"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
        UNION ALL
        SELECT 'openaiResponsesStore',
          CASE json_extract(m.f, '$."openai-responses-store-false"') WHEN 1 THEN '"force-false"' WHEN 0 THEN '"preserve"' END
        FROM m
        UNION ALL
        SELECT 'anthropicMessagesWebSearch',
          CASE json_extract(m.f, '$."anthropic-messages-web-search-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
        FROM m
        UNION ALL
        SELECT 'anthropicMessagesStripBillingAttribution',
          CASE json_extract(m.f, '$."strip-billing-attribution"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
        FROM m
      )
      WHERE v IS NOT NULL
    ))
  )
END
WHERE json_valid(model_json)
  AND json_type(model_json, '$.flagOverrides') = 'object';

-- Pass 3: upstream-level flag_overrides -> option_overrides.
UPDATE upstreams
SET flag_overrides = COALESCE(
  (
    WITH u AS (SELECT upstreams.kind AS kind, upstreams.flag_overrides AS f)
    SELECT json_group_object(k, json(v))
    FROM (
      SELECT 'vendorDialect' AS k,
        CASE
          WHEN json_type(u.f, '$."vendor-deepseek"') IS NULL
           AND json_type(u.f, '$."vendor-qwen"') IS NULL
           AND json_type(u.f, '$."vendor-mistral"') IS NULL THEN NULL
          WHEN COALESCE(json_extract(u.f, '$."vendor-deepseek"'), 0) = 1 THEN '"deepseek"'
          WHEN COALESCE(json_extract(u.f, '$."vendor-qwen"'), 0) = 1 THEN '"qwen"'
          WHEN COALESCE(json_extract(u.f, '$."vendor-mistral"'), 0) = 1 THEN '"mistral"'
          ELSE '"standard"'
        END AS v
      FROM u
      UNION ALL
      SELECT 'streamItemSerialization',
        CASE json_extract(u.f, '$."serialize-stream-items"') WHEN 1 THEN '"always"' WHEN 0 THEN '"auto"' END
      FROM u
      UNION ALL
      SELECT 'usageCachedTokensAccounting',
        CASE json_extract(u.f, '$."usage-exclusive-cached-tokens"') WHEN 1 THEN '"exclusive"' WHEN 0 THEN '"auto"' END
      FROM u
      UNION ALL
      SELECT 'stripPromptCacheKey',
        CASE json_extract(u.f, '$."strip-prompt-cache-key"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
      FROM u
      UNION ALL
      SELECT 'instructionRole',
        CASE
          WHEN json_type(u.f, '$."rewrite-developer-to-system"') IS NULL
           AND json_type(u.f, '$."rewrite-system-to-developer"') IS NULL THEN NULL
          WHEN COALESCE(json_extract(u.f, '$."rewrite-developer-to-system"'), 0) = 1 THEN '"system"'
          WHEN COALESCE(json_extract(u.f, '$."rewrite-system-to-developer"'), CASE WHEN u.kind = 'chatgpt' THEN 1 ELSE 0 END) = 1 THEN '"developer"'
          ELSE '"preserve"'
        END
      FROM u
      UNION ALL
      SELECT 'inlineSystem',
        CASE
          WHEN json_type(u.f, '$."rewrite-mid-conv-system-to-user"') IS NULL
           AND json_type(u.f, '$."rewrite-disallowed-mid-conv-system-to-user"') IS NULL THEN NULL
          WHEN COALESCE(json_extract(u.f, '$."rewrite-mid-conv-system-to-user"'), 0) = 1 THEN '"rewrite-all"'
          WHEN COALESCE(json_extract(u.f, '$."rewrite-disallowed-mid-conv-system-to-user"'), CASE WHEN u.kind = 'claude-code' THEN 1 ELSE 0 END) = 1 THEN '"rewrite-disallowed"'
          ELSE '"keep"'
        END
      FROM u
      UNION ALL
      SELECT 'disableReasoningOnForcedToolChoice',
        CASE json_extract(u.f, '$."disable-reasoning-on-forced-tool-choice"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
      FROM u
      UNION ALL
      SELECT 'emptyToolsToolChoiceNone',
        CASE json_extract(u.f, '$."empty-tools-tool-choice-none"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
      FROM u
      UNION ALL
      SELECT 'openaiResponsesCompaction',
        CASE
          WHEN json_type(u.f, '$."openai-responses-compact-shim"') IS NULL
           AND json_type(u.f, '$."openai-responses-compact-decrypt"') IS NULL THEN NULL
          WHEN COALESCE(json_extract(u.f, '$."openai-responses-compact-shim"'), 1) = 1 THEN '"shim"'
          WHEN COALESCE(json_extract(u.f, '$."openai-responses-compact-decrypt"'), 0) = 1 THEN '"native-decrypt"'
          ELSE '"native"'
        END
      FROM u
      UNION ALL
      SELECT 'openaiResponsesWebSearch',
        CASE json_extract(u.f, '$."openai-responses-web-search-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
      FROM u
      UNION ALL
      SELECT 'openaiResponsesImageGeneration',
        CASE json_extract(u.f, '$."openai-responses-image-generation-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
      FROM u
      UNION ALL
      SELECT 'openaiResponsesCollaboration',
        CASE json_extract(u.f, '$."openai-responses-collaboration-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
      FROM u
      UNION ALL
      SELECT 'openaiResponsesCustomTools',
        CASE json_extract(u.f, '$."openai-responses-custom-tool-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
      FROM u
      UNION ALL
      SELECT 'openaiResponsesAgentMessages',
        CASE json_extract(u.f, '$."openai-responses-agent-message-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
      FROM u
      UNION ALL
      SELECT 'openaiResponsesStandaloneToolOutput',
        CASE json_extract(u.f, '$."openai-responses-standalone-tool-output-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
      FROM u
      UNION ALL
      SELECT 'openaiResponsesNullUnresolvedFunctionCallNamespace',
        CASE json_extract(u.f, '$."openai-responses-null-unresolved-function-call-namespace"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
      FROM u
      UNION ALL
      SELECT 'openaiResponsesStore',
        CASE json_extract(u.f, '$."openai-responses-store-false"') WHEN 1 THEN '"force-false"' WHEN 0 THEN '"preserve"' END
      FROM u
      UNION ALL
      SELECT 'anthropicMessagesWebSearch',
        CASE json_extract(u.f, '$."anthropic-messages-web-search-shim"') WHEN 1 THEN '"shim"' WHEN 0 THEN '"native"' END
      FROM u
      UNION ALL
      SELECT 'anthropicMessagesStripBillingAttribution',
        CASE json_extract(u.f, '$."strip-billing-attribution"') WHEN 1 THEN 'true' WHEN 0 THEN 'false' END
      FROM u
    )
    WHERE v IS NOT NULL
  ),
  '{}'
)
WHERE json_valid(flag_overrides);

ALTER TABLE upstreams RENAME COLUMN flag_overrides TO option_overrides;
