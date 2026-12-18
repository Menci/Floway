import { afterEach, describe, expect, test } from 'vitest';

import {
  upstreamRegistry,
  type UpstreamOptionDefaults,
  type UpstreamRegistration,
} from '../src/index.ts';

const EMPTY_OPTION_DEFAULTS: UpstreamOptionDefaults = {
  anthropicMessagesStripBillingAttribution: false,
  anthropicMessagesWebSearch: 'native',
  disableReasoningOnForcedToolChoice: false,
  emptyToolsToolChoiceNone: false,
  geminiGenerateContentUrlContext: 'native',
  geminiGenerateContentWebSearch: 'native',
  inlineSystem: 'keep',
  instructionRole: 'preserve',
  openaiChatCompletionsCustomTools: 'native',
  openaiResponsesAgentMessages: 'native',
  openaiResponsesCollaboration: 'native',
  openaiResponsesCompaction: 'native',
  openaiResponsesCustomTools: 'native',
  openaiResponsesImageGeneration: 'native',
  openaiResponsesNullUnresolvedFunctionCallNamespace: false,
  openaiResponsesStandaloneToolOutput: 'native',
  openaiResponsesPersistentEffort: { preset: 'off' },
  openaiResponsesStore: 'preserve',
  openaiResponsesWebSearch: 'native',
  streamItemSerialization: 'auto',
  stripPromptCacheKey: false,
  usageCachedTokensAccounting: 'auto',
  vendorDialect: 'standard',
};

const stubRegistration = (kind: UpstreamRegistration['kind']): UpstreamRegistration => ({
  kind,
  defaultOptions: EMPTY_OPTION_DEFAULTS,
  catalogMode: 'remote',
  pipelines: {},
  getModels: async () => [],
});

describe('upstreamRegistry', () => {
  const snapshot = upstreamRegistry.list();

  afterEach(() => {
    upstreamRegistry.replaceAllForTesting(snapshot);
  });

  test('registers, looks up, lists, and rejects duplicate or malformed kinds', () => {
    const custom = stubRegistration('custom');
    const plugin = stubRegistration('acme-ai');

    upstreamRegistry.replaceAllForTesting([]);
    upstreamRegistry.register(custom);
    upstreamRegistry.register(plugin);

    expect(upstreamRegistry.get('custom')).toBe(custom);
    expect(upstreamRegistry.get('acme-ai')).toBe(plugin);
    expect(upstreamRegistry.list()).toEqual([custom, plugin]);
    expect(() => upstreamRegistry.register(stubRegistration('custom'))).toThrow(/already registered/i);
    expect(() => upstreamRegistry.register(stubRegistration('Bad_Kind'))).toThrow(TypeError);
    expect(() => upstreamRegistry.get('vertex')).toThrow(/not registered/i);
  });

  test('replaceAllForTesting swaps registrations atomically and rejects duplicates', () => {
    const ollama = stubRegistration('ollama');
    upstreamRegistry.replaceAllForTesting([ollama]);
    expect(upstreamRegistry.list()).toEqual([ollama]);
    expect(() => upstreamRegistry.replaceAllForTesting([ollama, stubRegistration('ollama')])).toThrow(/already registered/i);
  });
});
