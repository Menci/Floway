import { DatabaseSync } from 'node:sqlite';

import { expect, test } from 'vitest';

import { decodeUpstreamManualModel, decodeUpstreamOptionOverrides } from '../../src/upstreams/codecs.ts';
import { migrationSqlByFilename } from '../test-sqlite.ts';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';
import {
  parseOptionOverridesWire,
  resolveEffectiveOptions,
  type UpstreamModelConfig,
  type UpstreamOptionOverrides,
} from '@floway-dev/upstream-shared';

const MIGRATION = '0083_canonical_protocol_names.sql';

// The shape an operator's row carried before the rename. Four ids abbreviated a
// protocol and are rewritten by 0083, then promoted into typed options by 0107.
const LEGACY_OVERRIDES = {
  'responses-compact-shim': true,
  'messages-web-search-shim': false,
  'vendor-qwen': true,
};

const LEGACY_CONFIG = {
  baseUrl: 'https://upstream.example/v1',
  apiKey: 'sk-legacy',
  ingressHeadersRules: [],
  endpoints: { openaiResponses: {} },
  models: [
    {
      upstreamModelId: 'wire-a',
      kind: 'chat',
      endpoints: { openaiResponses: {} },
      flagOverrides: {
        'responses-web-search-shim': true,
        'responses-image-generation-shim': false,
        'usage-exclusive-cached-tokens': true,
      },
    },
    // A model with no overrides at all must stay free of empty override maps
    // across both 0083 and 0107.
    { upstreamModelId: 'wire-b', kind: 'chat', endpoints: { openaiResponses: {} } },
  ],
};

test('the canonical flag-id migration renames the four protocol ids and migrates cleanly into typed options', () => {
  const db = new DatabaseSync(':memory:');
  let after0083Overrides: Record<string, unknown> | undefined;
  let after0083Models: Array<Record<string, unknown>> | undefined;

  for (const [filename, sql] of migrationSqlByFilename) {
    if (filename === MIGRATION) {
      db.prepare(`
        INSERT INTO upstreams (id, provider, name, created_at, updated_at, config_json, flag_overrides, hue)
        VALUES ('up_legacy', 'custom', 'Legacy', '', '', ?, ?, 210)
      `).run(JSON.stringify(LEGACY_CONFIG), JSON.stringify(LEGACY_OVERRIDES));
    }
    db.exec(sql);
    if (filename === MIGRATION) {
      const row = db.prepare("SELECT flag_overrides, config_json FROM upstreams WHERE id = 'up_legacy'").get() as {
        flag_overrides: string;
        config_json: string;
      };
      after0083Overrides = JSON.parse(row.flag_overrides) as Record<string, unknown>;
      after0083Models = (JSON.parse(row.config_json) as { models: Array<Record<string, unknown>> }).models;
    }
  }

  expect(after0083Overrides).toEqual({
    'openai-responses-compact-shim': true,
    'anthropic-messages-web-search-shim': false,
    'vendor-qwen': true,
  });
  expect(after0083Models?.find(m => m.upstreamModelId === 'wire-a')?.flagOverrides).toEqual({
    'openai-responses-web-search-shim': true,
    'openai-responses-image-generation-shim': false,
    'usage-exclusive-cached-tokens': true,
  });
  expect(after0083Models?.find(m => m.upstreamModelId === 'wire-b')?.flagOverrides).toBeUndefined();

  const row = db.prepare('SELECT option_overrides AS overrides FROM upstreams').get() as { overrides: string };
  const manualRows = db.prepare("SELECT config_json FROM upstream_manual_models WHERE upstream_id = 'up_legacy' ORDER BY position").all() as { config_json: string }[];
  db.close();

  const overrides = decodeUpstreamOptionOverrides(row.overrides, 'up_legacy');
  const manualModels: UpstreamModelConfig[] = manualRows.map(entry => decodeUpstreamManualModel(entry.config_json, 'up_legacy'));
  const modelOverrides = (wireId: string): UpstreamOptionOverrides | undefined =>
    manualModels.find(model => model.upstreamModelId === wireId)?.optionOverrides;

  expect(overrides).toEqual({
    openaiResponsesCompaction: 'shim',
    anthropicMessagesWebSearch: 'native',
    openaiChatCompletionsMaxTokensParam: 'max_tokens',
    openaiChatCompletionsDisableThinkingStyle: 'qwen-enable-thinking-false',
    openaiResponsesDisableThinkingStyle: 'enable-thinking-false',
  });
  expect(modelOverrides('wire-a')).toEqual({
    openaiResponsesWebSearch: 'shim',
    openaiResponsesImageGeneration: 'native',
    usageCachedTokensAccounting: 'exclusive',
  });
  expect(modelOverrides('wire-b')).toBeUndefined();

  const resolved = resolveEffectiveOptions(
    stubUpstreamOptions({
      anthropicMessagesWebSearch: 'shim',
      openaiResponsesImageGeneration: 'shim',
    }),
    [overrides, modelOverrides('wire-a')],
  );
  expect(resolved.openaiResponsesCompaction).toBe('shim');
  expect(resolved.anthropicMessagesWebSearch).toBe('native');
  expect(resolved.openaiChatCompletionsMaxTokensParam).toBe('max_tokens');
  expect(resolved.openaiChatCompletionsDisableThinkingStyle).toBe('qwen-enable-thinking-false');
  expect(resolved.openaiResponsesDisableThinkingStyle).toBe('enable-thinking-false');
  expect(resolved.openaiResponsesWebSearch).toBe('shim');
  expect(resolved.openaiResponsesImageGeneration).toBe('native');
  expect(resolved.usageCachedTokensAccounting).toBe('exclusive');

  expect(() => parseOptionOverridesWire(overrides)).not.toThrow();
});
