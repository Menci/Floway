import { DatabaseSync } from 'node:sqlite';

import { expect, test } from 'vitest';

import { decodeUpstreamOptionOverrides } from '../../src/upstreams/codecs.ts';
import { migrationSqlByFilename } from '../test-sqlite.ts';
import { parseOptionOverridesWire } from '@floway-dev/upstream-shared';

const MIGRATION = '0109_upstream_options.sql';

test('migration 0109 converts upstreams, manual models, and cached upstream_models from flags to typed options', () => {
  const db = new DatabaseSync(':memory:');
  for (const [filename, sql] of migrationSqlByFilename) {
    if (filename === MIGRATION) {
      // Custom upstream with vendor-deepseek, compact-shim off, role/tool/sanitization overrides.
      db.prepare(`
        INSERT INTO upstreams (id, kind, name, created_at, updated_at, config_json, flag_overrides, hue)
        VALUES ('up_custom', 'custom', 'Custom', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}', ?, 210)
      `).run(JSON.stringify({
        'vendor-deepseek': true,
        'openai-responses-compact-shim': false,
        'serialize-stream-items': true,
        'usage-exclusive-cached-tokens': true,
        'strip-prompt-cache-key': true,
        'disable-reasoning-on-forced-tool-choice': true,
        'empty-tools-tool-choice-none': true,
        'openai-responses-store-false': true,
        'openai-responses-web-search-shim': false,
        'custom-tool-shim': false,
        'anthropic-messages-web-search-shim': false,
        'strip-billing-attribution': false,
      }));

      // ChatGPT upstream opting out of its kind default rewrite-system-to-developer.
      db.prepare(`
        INSERT INTO upstreams (id, kind, name, created_at, updated_at, config_json, flag_overrides, hue)
        VALUES ('up_chatgpt', 'chatgpt', 'ChatGPT', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}', ?, 220)
      `).run(JSON.stringify({
        'rewrite-system-to-developer': false,
        'openai-responses-store-false': false,
      }));

      // Claude Code upstream opting out of rewrite-disallowed while leaving rewrite-mid-conv absent,
      // and a second row overriding only rewrite-mid-conv to false (preserving kind default rewrite-disallowed).
      db.prepare(`
        INSERT INTO upstreams (id, kind, name, created_at, updated_at, config_json, flag_overrides, hue)
        VALUES ('up_cc_keep', 'claude-code', 'CC Keep', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}', ?, 230)
      `).run(JSON.stringify({
        'rewrite-disallowed-mid-conv-system-to-user': false,
      }));

      db.prepare(`
        INSERT INTO upstreams (id, kind, name, created_at, updated_at, config_json, flag_overrides, hue)
        VALUES ('up_cc_disallowed', 'claude-code', 'CC Disallowed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}', ?, 240)
      `).run(JSON.stringify({
        'rewrite-mid-conv-system-to-user': false,
      }));

      // Upstream with empty overrides stays {}.
      db.prepare(`
        INSERT INTO upstreams (id, kind, name, created_at, updated_at, config_json, flag_overrides, hue)
        VALUES ('up_empty', 'copilot', 'Copilot', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}', '{}', 250)
      `).run();

      // Manual model on up_custom (where upstream already set compact-shim=false):
      // setting compact-decrypt=true resolves across layers to 'native-decrypt'.
      db.prepare(`
        INSERT INTO upstream_manual_models (upstream_id, position, upstream_model_id, public_model_id, kind, config_json)
        VALUES ('up_custom', 0, 'm-decrypt', 'm-decrypt', 'chat', ?)
      `).run(JSON.stringify({
        upstreamModelId: 'm-decrypt',
        kind: 'chat',
        endpoints: { openaiResponses: {} },
        flagOverrides: {
          'openai-responses-compact-decrypt': true,
          'vendor-qwen': true,
          'vendor-deepseek': false,
          'rewrite-developer-to-system': true,
          'rewrite-system-to-developer': true,
          'custom-tool-shim': true,
        },
      }));

      // Manual model with empty flagOverrides drops the key cleanly.
      db.prepare(`
        INSERT INTO upstream_manual_models (upstream_id, position, upstream_model_id, public_model_id, kind, config_json)
        VALUES ('up_custom', 1, 'm-empty', 'm-empty', 'chat', ?)
      `).run(JSON.stringify({
        upstreamModelId: 'm-empty',
        kind: 'chat',
        endpoints: { openaiChatCompletions: {} },
        flagOverrides: {},
      }));

      // Cached Copilot auto model with per-model flagOverrides and enabledFlags.
      db.prepare(`
        INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
        VALUES ('up_empty', 'claude-opus-4-6', 'claude-opus-4.6', 'chat', 'auto', 0, ?)
      `).run(JSON.stringify({
        id: 'claude-opus-4-6',
        upstreamModelId: 'claude-opus-4.6',
        kind: 'chat',
        limits: {},
        endpoints: { anthropicMessages: {} },
        opaqueBlobCompatibilityScope: { bindToUpstream: true },
        enabledFlags: [
          'anthropic-messages-web-search-shim',
          'openai-responses-collaboration-shim',
          'openai-responses-compact-shim',
          'openai-responses-image-generation-shim',
          'openai-responses-null-unresolved-function-call-namespace',
          'openai-responses-store-false',
          'openai-responses-web-search-shim',
          'rewrite-disallowed-mid-conv-system-to-user',
          'rewrite-mid-conv-system-to-user',
          'strip-billing-attribution',
        ],
        flagOverrides: {
          'rewrite-disallowed-mid-conv-system-to-user': true,
          'rewrite-mid-conv-system-to-user': true,
        },
      }));

      // Cached model with native-decrypt compaction and mistral dialect.
      db.prepare(`
        INSERT INTO upstream_models (upstream_id, model_id, upstream_model_id, kind, source, disabled, model_json)
        VALUES ('up_custom', 'mistral-large', 'mistral-large', 'chat', 'manual', 0, ?)
      `).run(JSON.stringify({
        id: 'mistral-large',
        upstreamModelId: 'mistral-large',
        kind: 'chat',
        limits: {},
        endpoints: { openaiChatCompletions: {} },
        opaqueBlobCompatibilityScope: { bindToUpstream: true },
        enabledFlags: [
          'vendor-mistral',
          'openai-responses-compact-decrypt',
          'custom-tool-shim',
          'openai-responses-agent-message-shim',
          'openai-responses-standalone-tool-output-shim',
          'rewrite-system-to-developer',
        ],
      }));
    }
    db.exec(sql);
    if (filename === MIGRATION) break;
  }

  // Upstreams pass (assert raw 0109 JSON since later migrations retire options from the current catalog)
  const customRow = db.prepare("SELECT option_overrides FROM upstreams WHERE id = 'up_custom'").get() as { option_overrides: string };
  expect(JSON.parse(customRow.option_overrides)).toEqual({
    anthropicMessagesStripBillingAttribution: false,
    anthropicMessagesWebSearch: 'native',
    disableReasoningOnForcedToolChoice: true,
    emptyToolsToolChoiceNone: true,
    openaiChatCompletionsCustomTools: 'native',
    openaiResponsesCompaction: 'native',
    openaiResponsesCustomTools: 'native',
    openaiResponsesStore: 'force-false',
    openaiResponsesWebSearch: 'native',
    streamItemSerialization: 'always',
    stripPromptCacheKey: true,
    usageCachedTokensAccounting: 'exclusive',
    vendorDialect: 'deepseek',
  });

  const chatgptRow = db.prepare("SELECT option_overrides FROM upstreams WHERE id = 'up_chatgpt'").get() as { option_overrides: string };
  expect(parseOptionOverridesWire(decodeUpstreamOptionOverrides(chatgptRow.option_overrides, 'up_chatgpt'))).toEqual({
    instructionRole: 'preserve',
    openaiResponsesStore: 'preserve',
  });

  const ccKeepRow = db.prepare("SELECT option_overrides FROM upstreams WHERE id = 'up_cc_keep'").get() as { option_overrides: string };
  expect(parseOptionOverridesWire(decodeUpstreamOptionOverrides(ccKeepRow.option_overrides, 'up_cc_keep'))).toEqual({
    inlineSystem: 'keep',
  });

  const ccDisallowedRow = db.prepare("SELECT option_overrides FROM upstreams WHERE id = 'up_cc_disallowed'").get() as { option_overrides: string };
  expect(parseOptionOverridesWire(decodeUpstreamOptionOverrides(ccDisallowedRow.option_overrides, 'up_cc_disallowed'))).toEqual({
    inlineSystem: 'rewrite-disallowed',
  });

  const emptyRow = db.prepare("SELECT option_overrides FROM upstreams WHERE id = 'up_empty'").get() as { option_overrides: string };
  expect(parseOptionOverridesWire(decodeUpstreamOptionOverrides(emptyRow.option_overrides, 'up_empty'))).toEqual({});

  // Manual models pass (assert raw 0109 JSON since later migrations retire options from the current catalog)
  const manualDecrypt = db.prepare("SELECT config_json FROM upstream_manual_models WHERE upstream_id = 'up_custom' AND upstream_model_id = 'm-decrypt'").get() as { config_json: string };
  const parsedManualDecrypt = JSON.parse(manualDecrypt.config_json) as Record<string, unknown>;
  expect(parsedManualDecrypt.optionOverrides).toEqual({
    instructionRole: 'system',
    openaiChatCompletionsCustomTools: 'shim',
    openaiResponsesCompaction: 'native-decrypt',
    openaiResponsesCustomTools: 'shim',
    vendorDialect: 'qwen',
  });
  expect(parsedManualDecrypt).not.toHaveProperty('flagOverrides');

  const manualEmpty = db.prepare("SELECT config_json FROM upstream_manual_models WHERE upstream_id = 'up_custom' AND upstream_model_id = 'm-empty'").get() as { config_json: string };
  const parsedEmptyManual = JSON.parse(manualEmpty.config_json) as Record<string, unknown>;
  expect(parsedEmptyManual).not.toHaveProperty('flagOverrides');
  expect(parsedEmptyManual).not.toHaveProperty('optionOverrides');

  // Cached upstream_models pass (assert raw 0109 JSON since later migrations retire options from the current catalog)
  const cachedClaude = db.prepare("SELECT model_json FROM upstream_models WHERE upstream_id = 'up_empty' AND model_id = 'claude-opus-4-6'").get() as { model_json: string };
  const parsedClaude = JSON.parse(cachedClaude.model_json) as Record<string, unknown>;
  expect(parsedClaude).not.toHaveProperty('enabledFlags');
  expect(parsedClaude).not.toHaveProperty('flagOverrides');
  expect(parsedClaude.options).toEqual({
    anthropicMessagesStripBillingAttribution: true,
    anthropicMessagesWebSearch: 'shim',
    disableReasoningOnForcedToolChoice: false,
    emptyToolsToolChoiceNone: false,
    inlineSystem: 'rewrite-all',
    instructionRole: 'preserve',
    openaiChatCompletionsCustomTools: 'native',
    openaiResponsesAgentMessages: 'native',
    openaiResponsesCollaboration: 'shim',
    openaiResponsesCompaction: 'shim',
    openaiResponsesCustomTools: 'native',
    openaiResponsesImageGeneration: 'shim',
    openaiResponsesNullUnresolvedFunctionCallNamespace: true,
    openaiResponsesStandaloneToolOutput: 'native',
    openaiResponsesStore: 'force-false',
    openaiResponsesWebSearch: 'shim',
    streamItemSerialization: 'auto',
    stripPromptCacheKey: false,
    usageCachedTokensAccounting: 'auto',
    vendorDialect: 'standard',
  });
  expect(parsedClaude.optionOverrides).toEqual({ inlineSystem: 'rewrite-all' });

  const cachedMistral = db.prepare("SELECT model_json FROM upstream_models WHERE upstream_id = 'up_custom' AND model_id = 'mistral-large'").get() as { model_json: string };
  const parsedMistral = JSON.parse(cachedMistral.model_json) as Record<string, unknown>;
  expect(parsedMistral.options).toMatchObject({
    vendorDialect: 'mistral',
    openaiChatCompletionsCustomTools: 'shim',
    openaiResponsesCompaction: 'native-decrypt',
    openaiResponsesCustomTools: 'shim',
    openaiResponsesAgentMessages: 'shim',
    openaiResponsesStandaloneToolOutput: 'shim',
    instructionRole: 'developer',
  });
  expect(parsedMistral.optionOverrides).toBeUndefined();

  db.close();
});
