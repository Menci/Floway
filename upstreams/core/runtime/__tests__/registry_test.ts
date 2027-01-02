import { afterEach, describe, expect, test } from 'vitest';

import {
  getUpstreamContributionRegistry,
  upstreamRegistry,
  type UpstreamOptionDefaults,
  type UpstreamRegistration,
} from '../src/index.ts';

const EMPTY_OPTION_DEFAULTS: UpstreamOptionDefaults = {
  anthropicMessagesSafeguards: 'shim',
  anthropicMessagesStripBillingAttribution: false,
  anthropicMessagesTargetProtocol: 'auto',
  anthropicMessagesWebSearch: 'native',
  emptyToolsToolChoiceNone: false,
  geminiGenerateContentUrlContext: 'native',
  geminiGenerateContentTargetProtocol: 'auto',
  geminiGenerateContentWebSearch: 'native',
  inlineSystem: 'keep',
  instructionRole: 'preserve',
  onClientDisconnect: 'cancel',
  openaiChatCompletionsCustomTools: 'native',
  openaiChatCompletionsDisableThinkingStyle: 'effort-none',
  openaiChatCompletionsJsonSchemaFallback: 'native',
  openaiChatCompletionsTargetProtocol: 'auto',
  openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
  openaiChatCompletionsStreamUsage: 'include-usage',
  openaiChatCompletionsStrictFieldWhitelist: 'none',
  openaiResponsesAgentMessages: 'native',
  openaiResponsesCollaboration: 'native',
  openaiResponsesCompaction: 'native',
  openaiResponsesCustomTools: 'native',
  openaiResponsesTargetProtocol: 'auto',
  openaiResponsesDisableThinkingStyle: 'effort-none',
  openaiResponsesImageGeneration: 'native',
  openaiResponsesNullUnresolvedFunctionCallNamespace: false,
  openaiResponsesStandaloneToolOutput: 'native',
  openaiResponsesPersistentEffort: { preset: 'off' },
  openaiResponsesStore: 'preserve',
  openaiResponsesWebSearch: 'native',
  stripPromptCacheKey: false,
  usageCachedTokensAccounting: 'auto',
  usageReasoningTokensAccounting: 'auto',
  forceBreakPrefixCache: false,
  mergeConsecutiveSameRole: false,
  minMaxTokens: 0,
  budgetToEffortThresholds: { lowMax: 2048, mediumMax: 8192, highMax: 32768 },
  openaiChatCompletionsToolResultMedia: 'hoist-to-user',
  anthropicMessagesFallbackMaxTokens: { preset: 'auto' },
  geminiGenerateContentMissingThoughtSignature: 'skip-sentinel',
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

  test('plugin overlays override builtins, report change booleans, and track reverse-index ownership', () => {
    const builtinCopilot = stubRegistration('copilot');
    const builtinCustom = stubRegistration('custom');
    const pluginCopilot = stubRegistration('copilot');
    const pluginCopilotB = stubRegistration('copilot');
    const pluginAcme = stubRegistration('acme-ai');

    upstreamRegistry.replaceAllForTesting([builtinCopilot, builtinCustom]);

    expect(upstreamRegistry.has('copilot')).toBe(true);
    expect(upstreamRegistry.has('acme-ai')).toBe(false);
    expect(upstreamRegistry.find('copilot')).toBe(builtinCopilot);
    expect(upstreamRegistry.find('acme-ai')).toBeUndefined();
    expect(upstreamRegistry.isBuiltin('copilot')).toBe(true);
    expect(upstreamRegistry.getPluginOwner('copilot')).toBeNull();

    expect(upstreamRegistry.setPluginOverlay('plugin-a', [])).toBe(false);
    expect(upstreamRegistry.clearPluginOverlay('plugin-a')).toBe(false);

    expect(upstreamRegistry.setPluginOverlay('plugin-a', [pluginCopilot, pluginAcme])).toBe(true);
    expect(upstreamRegistry.find('copilot')).toBe(pluginCopilot);
    expect(upstreamRegistry.find('acme-ai')).toBe(pluginAcme);
    expect(upstreamRegistry.get('copilot')).toBe(pluginCopilot);
    expect(upstreamRegistry.get('acme-ai')).toBe(pluginAcme);
    expect(upstreamRegistry.has('acme-ai')).toBe(true);
    expect(upstreamRegistry.isBuiltin('copilot')).toBe(true);
    expect(upstreamRegistry.isBuiltin('acme-ai')).toBe(false);
    expect(upstreamRegistry.getPluginOwner('copilot')).toBe('plugin-a');
    expect(upstreamRegistry.getPluginOwner('acme-ai')).toBe('plugin-a');
    expect(upstreamRegistry.list()).toEqual([pluginCopilot, builtinCustom, pluginAcme]);
    expect(upstreamRegistry.kinds()).toEqual(['copilot', 'custom', 'acme-ai']);

    expect(upstreamRegistry.setPluginOverlay('plugin-a', [pluginCopilot, pluginAcme])).toBe(false);

    expect(() => upstreamRegistry.setPluginOverlay('plugin-b', [stubRegistration('acme-ai')])).toThrow();

    const pluginAcmeV2 = stubRegistration('acme-ai');
    expect(upstreamRegistry.setPluginOverlay('plugin-a', [pluginAcmeV2])).toBe(true);
    expect(upstreamRegistry.get('copilot')).toBe(builtinCopilot);
    expect(upstreamRegistry.get('acme-ai')).toBe(pluginAcmeV2);
    expect(upstreamRegistry.getPluginOwner('copilot')).toBeNull();
    expect(upstreamRegistry.setPluginOverlay('plugin-b', [pluginCopilotB])).toBe(true);
    expect(upstreamRegistry.get('copilot')).toBe(pluginCopilotB);
    expect(upstreamRegistry.getPluginOwner('copilot')).toBe('plugin-b');

    expect(upstreamRegistry.clearPluginOverlay('plugin-a')).toBe(true);
    expect(upstreamRegistry.clearPluginOverlay('plugin-a')).toBe(false);
    expect(upstreamRegistry.has('acme-ai')).toBe(false);
    expect(upstreamRegistry.find('acme-ai')).toBeUndefined();
    expect(upstreamRegistry.getPluginOwner('acme-ai')).toBeNull();
    expect(upstreamRegistry.list()).toEqual([pluginCopilotB, builtinCustom]);

    expect(upstreamRegistry.clearPluginOverlay('plugin-b')).toBe(true);
    expect(upstreamRegistry.getPluginOwner('copilot')).toBeNull();
    expect(upstreamRegistry.list()).toEqual([builtinCopilot, builtinCustom]);

    expect(upstreamRegistry.setPluginOverlay('plugin-a', [pluginAcme])).toBe(true);
    expect(() => upstreamRegistry.setPluginOverlay('plugin-a', [pluginAcme, stubRegistration('acme-ai')])).toThrow();
    expect(upstreamRegistry.getPluginOwner('acme-ai')).toBe('plugin-a');

    upstreamRegistry.replaceAllForTesting([builtinCustom]);
    expect(upstreamRegistry.has('acme-ai')).toBe(false);
    expect(upstreamRegistry.getPluginOwner('acme-ai')).toBeNull();
    expect(upstreamRegistry.setPluginOverlay('plugin-b', [pluginAcme])).toBe(true);
  });
});

describe('getUpstreamContributionRegistry', () => {
  test('returns a shared singleton per namespace, isolates distinct namespaces, and rejects conflicts', () => {
    expect(() => getUpstreamContributionRegistry('   ')).toThrow();

    const nsA1 = getUpstreamContributionRegistry<{ tag: string }>('test-contrib-ns-a');
    const nsA2 = getUpstreamContributionRegistry<{ tag: string }>('test-contrib-ns-a');
    const nsB = getUpstreamContributionRegistry<{ tag: string }>('test-contrib-ns-b');
    expect(nsA1).toBe(nsA2);
    expect(nsA1).not.toBe(nsB);

    try {
      const valueOne = { tag: 'one' };
      expect(nsA1.setPluginOverlay('plugin.a', [{ id: 'plugin.a:one', value: valueOne }])).toBe(true);
      expect(nsA1.setPluginOverlay('plugin.a', [{ id: 'plugin.a:one', value: valueOne }])).toBe(false);
      expect(nsA2.find('plugin.a:one')).toEqual({
        pluginId: 'plugin.a',
        id: 'plugin.a:one',
        value: valueOne,
      });
      expect(nsB.find('plugin.a:one')).toBeUndefined();
      expect(() => nsA2.setPluginOverlay('plugin.b', [{ id: 'plugin.a:one', value: { tag: 'hijack' } }])).toThrow();
      expect(nsA2.clearPluginOverlay('plugin.a')).toBe(true);
      expect(nsA1.find('plugin.a:one')).toBeUndefined();
    } finally {
      nsA1.resetForTesting();
      nsB.resetForTesting();
    }
  });
});
