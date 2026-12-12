import { test } from 'vitest';

import { defaultFlagsForCopilotModel } from '../src/defaults.ts';
import { assertEquals } from '@floway-dev/test-utils';
import type { UpstreamModel } from '@floway-dev/upstream';

// Minimal UpstreamModel stand-in — defaultFlagsForCopilotModel reads `id` and `endpoints`.
const model = (
  id: string,
  endpoints: UpstreamModel['endpoints'] = {},
): Omit<UpstreamModel, 'enabledFlags'> => ({
  id,
  upstreamModelId: id,
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  kind: 'chat',
  endpoints,
  limits: {},
});

const DISALLOWED_ONLY = { 'rewrite-disallowed-mid-conv-system-to-user': true } as const;
const REWRITE_ALL = {
  'rewrite-disallowed-mid-conv-system-to-user': true,
  'rewrite-mid-conv-system-to-user': true,
} as const;

test('defaultFlagsForCopilotModel rewrites only invalid placement for Claude >= 4.8', () => {
  assertEquals(defaultFlagsForCopilotModel(model('claude-opus-4-8')), DISALLOWED_ONLY);
  assertEquals(defaultFlagsForCopilotModel(model('claude-sonnet-5')), DISALLOWED_ONLY);
  assertEquals(defaultFlagsForCopilotModel(model('claude-newfamily-5-0')), DISALLOWED_ONLY);
});

test('defaultFlagsForCopilotModel falls back to rewrite-on when a Claude id carries no version', () => {
  // Safer than defaulting off — a Claude id we cannot version-parse
  // might route through Vertex, which still rejects inline system turns.
  // Only a positive supportsInlineSystem match (regex + `>= 4.8` version
  // tuple) narrows the overlay to invalid-placement rewriting.
  assertEquals(defaultFlagsForCopilotModel(model('claude-opus')), REWRITE_ALL);
  assertEquals(defaultFlagsForCopilotModel(model('claude-sonnet-4-5-20250929')), REWRITE_ALL);
});

test('defaultFlagsForCopilotModel enables custom-tool-shim for Chat-only models but not Responses models', () => {
  assertEquals(
    defaultFlagsForCopilotModel(model('gpt-4o', { openaiChatCompletions: {} })),
    { 'custom-tool-shim': true },
  );
  assertEquals(
    defaultFlagsForCopilotModel(model('gpt-5-codex', { openaiResponses: {} })),
    {},
  );
  assertEquals(
    defaultFlagsForCopilotModel(model('claude-opus-4-8', { openaiChatCompletions: {} })),
    { ...DISALLOWED_ONLY, 'custom-tool-shim': true },
  );
});
