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

  test('plugin overlays override builtins, reject cross-plugin conflicts, and restore builtins on clear', () => {
    const builtinCopilot = stubRegistration('copilot');
    const builtinCustom = stubRegistration('custom');
    const pluginCopilot = stubRegistration('copilot');
    const pluginAcme = stubRegistration('acme-ai');

    upstreamRegistry.replaceAllForTesting([builtinCopilot, builtinCustom]);

    expect(upstreamRegistry.has('copilot')).toBe(true);
    expect(upstreamRegistry.has('acme-ai')).toBe(false);
    expect(upstreamRegistry.isBuiltin('copilot')).toBe(true);
    expect(upstreamRegistry.getPluginOwner('copilot')).toBeNull();

    upstreamRegistry.setPluginOverlay('plugin-a', [pluginCopilot, pluginAcme]);
    expect(upstreamRegistry.get('copilot')).toBe(pluginCopilot);
    expect(upstreamRegistry.get('acme-ai')).toBe(pluginAcme);
    expect(upstreamRegistry.has('acme-ai')).toBe(true);
    expect(upstreamRegistry.isBuiltin('copilot')).toBe(true);
    expect(upstreamRegistry.isBuiltin('acme-ai')).toBe(false);
    expect(upstreamRegistry.getPluginOwner('copilot')).toBe('plugin-a');
    expect(upstreamRegistry.getPluginOwner('acme-ai')).toBe('plugin-a');
    expect(upstreamRegistry.list()).toEqual([pluginCopilot, builtinCustom, pluginAcme]);

    // Another plugin cannot claim a kind already owned by plugin-a.
    expect(() => upstreamRegistry.setPluginOverlay('plugin-b', [stubRegistration('acme-ai')])).toThrow(/conflicts with plugin "plugin-a"/i);
    // Same plugin can atomically replace its own overlay.
    const pluginAcmeV2 = stubRegistration('acme-ai');
    upstreamRegistry.setPluginOverlay('plugin-a', [pluginAcmeV2]);
    expect(upstreamRegistry.get('copilot')).toBe(builtinCopilot);
    expect(upstreamRegistry.get('acme-ai')).toBe(pluginAcmeV2);
    expect(upstreamRegistry.getPluginOwner('copilot')).toBeNull();

    upstreamRegistry.clearPluginOverlay('plugin-a');
    expect(upstreamRegistry.has('acme-ai')).toBe(false);
    expect(upstreamRegistry.list()).toEqual([builtinCopilot, builtinCustom]);

    // replaceAllForTesting clears plugin overlays too.
    upstreamRegistry.setPluginOverlay('plugin-a', [pluginAcme]);
    upstreamRegistry.replaceAllForTesting([builtinCustom]);
    expect(upstreamRegistry.has('acme-ai')).toBe(false);
    expect(upstreamRegistry.getPluginOwner('acme-ai')).toBeNull();
  });
});
