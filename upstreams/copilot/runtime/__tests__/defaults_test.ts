import { test } from 'vitest';

import { COPILOT_DEFAULT_OPTIONS, defaultOptionsForCopilotModel } from '../src/defaults.ts';
import { assertEquals } from '@floway-dev/test-utils';
import type { UpstreamModel } from '@floway-dev/upstream';

// Minimal UpstreamModel stand-in — defaultOptionsForCopilotModel only reads `id`,
// so `kind`/`endpoints`/`limits` can be blank shape-satisfiers.
const model = (
  id: string,
  endpoints: UpstreamModel['endpoints'] = {},
): Omit<UpstreamModel, 'options'> => ({
  id,
  upstreamModelId: id,
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  kind: 'generation',
  endpoints,
  limits: {},
});

const DISALLOWED_ONLY = { inlineSystem: 'rewrite-disallowed' } as const;
const REWRITE_ALL = { inlineSystem: 'rewrite-all' } as const;

test('defaultOptionsForCopilotModel rewrites only invalid placement for Claude >= 4.8', () => {
  assertEquals(defaultOptionsForCopilotModel(model('claude-opus-4-8')), DISALLOWED_ONLY);
  assertEquals(defaultOptionsForCopilotModel(model('claude-sonnet-5')), DISALLOWED_ONLY);
  assertEquals(defaultOptionsForCopilotModel(model('claude-newfamily-5-0')), DISALLOWED_ONLY);
});

test('defaultOptionsForCopilotModel falls back to rewrite-all when a Claude id carries no version', () => {
  // Safer than defaulting off — a Claude id we cannot version-parse
  // might route through Vertex, which still rejects inline system turns.
  // Only a positive supportsInlineSystem match (regex + `>= 4.8` version
  // tuple) narrows the overlay to invalid-placement rewriting.
  assertEquals(defaultOptionsForCopilotModel(model('claude-opus')), REWRITE_ALL);
  assertEquals(defaultOptionsForCopilotModel(model('claude-sonnet-4-5-20250929')), REWRITE_ALL);
});

test('COPILOT_DEFAULT_OPTIONS shims custom tools on Chat Completions while keeping Responses native', () => {
  assertEquals(COPILOT_DEFAULT_OPTIONS.openaiChatCompletionsCustomTools, 'shim');
  assertEquals(COPILOT_DEFAULT_OPTIONS.openaiResponsesCustomTools, 'native');
  assertEquals(defaultOptionsForCopilotModel(model('gpt-4o', { openaiChatCompletions: {} })), {});
  assertEquals(defaultOptionsForCopilotModel(model('gpt-5-codex', { openaiResponses: {} })), {});
});
