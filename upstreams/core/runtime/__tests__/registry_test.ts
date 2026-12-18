import { afterEach, describe, expect, test, vi } from 'vitest';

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

    expect(upstreamRegistry.find('custom')).toBe(custom);
    expect(upstreamRegistry.find('acme-ai')).toBe(plugin);
    expect(upstreamRegistry.find('vertex')).toBeUndefined();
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

  test('plugin overlays override builtins, report change booleans, track reverse-index ownership, and notify subscribers', () => {
    const builtinCopilot = stubRegistration('copilot');
    const builtinCustom = stubRegistration('custom');
    const pluginCopilot = stubRegistration('copilot');
    const pluginCopilotB = stubRegistration('copilot');
    const pluginAcme = stubRegistration('acme-ai');

    upstreamRegistry.replaceAllForTesting([builtinCopilot, builtinCustom]);

    const observedVersions: number[] = [];
    const listener = vi.fn(() => {
      observedVersions.push(upstreamRegistry.getVersion());
    });
    const unsubscribe = upstreamRegistry.subscribe(listener);
    const v0 = upstreamRegistry.getVersion();

    try {
      expect(upstreamRegistry.has('copilot')).toBe(true);
      expect(upstreamRegistry.has('acme-ai')).toBe(false);
      expect(upstreamRegistry.find('copilot')).toBe(builtinCopilot);
      expect(upstreamRegistry.find('acme-ai')).toBeUndefined();
      expect(upstreamRegistry.isBuiltin('copilot')).toBe(true);
      expect(upstreamRegistry.getPluginOwner('copilot')).toBeNull();

      // No-op mutations return false without bumping version or notifying listeners.
      expect(upstreamRegistry.setPluginOverlay('plugin-a', [])).toBe(false);
      expect(upstreamRegistry.clearPluginOverlay('plugin-a')).toBe(false);
      expect(upstreamRegistry.clearPluginOverlaysForTesting()).toBe(false);
      expect(upstreamRegistry.getVersion()).toBe(v0);
      expect(listener).toHaveBeenCalledTimes(0);

      expect(upstreamRegistry.setPluginOverlay('plugin-a', [pluginCopilot, pluginAcme])).toBe(true);
      expect(upstreamRegistry.getVersion()).toBe(v0 + 1);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(observedVersions).toEqual([v0 + 1]);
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

      // Re-setting an identical overlay is a no-op.
      expect(upstreamRegistry.setPluginOverlay('plugin-a', [pluginCopilot, pluginAcme])).toBe(false);
      expect(upstreamRegistry.getVersion()).toBe(v0 + 1);
      expect(listener).toHaveBeenCalledTimes(1);

      // Cross-plugin conflicts throw without mutating ownership or notifying listeners.
      expect(() => upstreamRegistry.setPluginOverlay('plugin-b', [stubRegistration('acme-ai')])).toThrow(/conflicts with plugin "plugin-a"/i);
      expect(upstreamRegistry.getVersion()).toBe(v0 + 1);
      expect(listener).toHaveBeenCalledTimes(1);

      // Dropping 'copilot' from plugin-a clears its reverse-index entry so plugin-b can claim it.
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

      expect(upstreamRegistry.clearPluginOverlaysForTesting()).toBe(true);
      expect(upstreamRegistry.clearPluginOverlaysForTesting()).toBe(false);
      expect(upstreamRegistry.getPluginOwner('copilot')).toBeNull();
      expect(upstreamRegistry.list()).toEqual([builtinCopilot, builtinCustom]);

      // Failed update on an active plugin leaves its reverse-index ownership intact.
      expect(upstreamRegistry.setPluginOverlay('plugin-a', [pluginAcme])).toBe(true);
      expect(() => upstreamRegistry.setPluginOverlay('plugin-a', [pluginAcme, stubRegistration('acme-ai')])).toThrow(/duplicate/i);
      expect(upstreamRegistry.getPluginOwner('acme-ai')).toBe('plugin-a');

      const callsBeforeReplace = listener.mock.calls.length;
      upstreamRegistry.replaceAllForTesting([builtinCustom]);
      expect(listener).toHaveBeenCalledTimes(callsBeforeReplace + 1);
      expect(upstreamRegistry.has('acme-ai')).toBe(false);
      expect(upstreamRegistry.getPluginOwner('acme-ai')).toBeNull();
      expect(upstreamRegistry.setPluginOverlay('plugin-b', [pluginAcme])).toBe(true);
    } finally {
      unsubscribe();
    }

    const callsAfterUnsub = listener.mock.calls.length;
    expect(upstreamRegistry.clearPluginOverlaysForTesting()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(callsAfterUnsub);
  });
});
