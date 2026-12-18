import { describe, expect, test } from 'vitest';
import { z } from 'zod';

import {
  createUpstreamControlPlaneRegistry,
  defineUpstreamControlPlaneRegistration,
  validateCreateUpstreamBody,
  type DashboardUpstreamRecordBase,
} from '../src/index.ts';
import type { UpstreamOptionDefaults, UpstreamRegistration } from '@floway-dev/upstream';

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

const makeControlPlaneRegistration = <Kind extends string>(
  kind: Kind,
  configSchema: z.ZodType,
) => {
  const runtime: UpstreamRegistration = {
    kind,
    defaultOptions: EMPTY_OPTION_DEFAULTS,
    catalogMode: 'remote',
    pipelines: {},
    getModels: async () => [],
  };
  return defineUpstreamControlPlaneRegistration<DashboardUpstreamRecordBase & { kind: Kind }>()({
    kind,
    runtime,
    createBodyFields: { config: configSchema },
    normalizeConfig: record => record.config,
    serializeRedacted: base => ({ ...base, kind }),
    serializeFull: base => ({ ...base, kind }),
    serializeBlueprint: base => ({ ...base, kind }),
  });
};

describe('UpstreamControlPlaneRegistry', () => {
  test('supports layered plugin overlays, builtin overrides, conflict detection, and version tracking', () => {
    const builtinCopilot = makeControlPlaneRegistration('copilot', z.object({ mode: z.literal('builtin') }));
    const builtinCustom = makeControlPlaneRegistration('custom', z.object({ baseUrl: z.string() }));
    const pluginCopilot = makeControlPlaneRegistration('copilot', z.object({ mode: z.literal('plugin') }));
    const pluginAcme = makeControlPlaneRegistration('acme-ai', z.object({ apiKey: z.string().min(1) }));

    const registry = createUpstreamControlPlaneRegistry([builtinCopilot, builtinCustom]);
    expect(registry.getVersion()).toBe(0);
    expect(registry.isBuiltin('copilot')).toBe(true);
    expect(registry.isBuiltin('acme-ai')).toBe(false);
    expect(registry.getPluginOwner('copilot')).toBeNull();
    expect(registry.kinds()).toEqual(['copilot', 'custom']);

    registry.setPluginOverlay('plugin-a', [pluginCopilot, pluginAcme]);
    expect(registry.getVersion()).toBe(1);
    expect(registry.get('copilot')).toBe(pluginCopilot);
    expect(registry.get('acme-ai')).toBe(pluginAcme);
    expect(registry.has('acme-ai')).toBe(true);
    expect(registry.isBuiltin('copilot')).toBe(true);
    expect(registry.isBuiltin('acme-ai')).toBe(false);
    expect(registry.getPluginOwner('copilot')).toBe('plugin-a');
    expect(registry.getPluginOwner('acme-ai')).toBe('plugin-a');
    expect(registry.list()).toEqual([pluginCopilot, builtinCustom, pluginAcme]);
    expect(registry.kinds()).toEqual(['copilot', 'custom', 'acme-ai']);

    expect(() => registry.setPluginOverlay('plugin-b', [makeControlPlaneRegistration('acme-ai', z.object({}))]))
      .toThrow(/conflicts with plugin "plugin-a"/i);
    expect(registry.getVersion()).toBe(1);

    registry.clearPluginOverlay('plugin-a');
    expect(registry.getVersion()).toBe(2);
    expect(registry.get('copilot')).toBe(builtinCopilot);
    expect(registry.has('acme-ai')).toBe(false);
    expect(registry.kinds()).toEqual(['copilot', 'custom']);
  });

  test('validateCreateUpstreamBody validates dynamically against active builtin and plugin registrations', () => {
    const builtinCopilot = makeControlPlaneRegistration('copilot', z.object({ mode: z.literal('builtin') }));
    const pluginCopilot = makeControlPlaneRegistration('copilot', z.object({ mode: z.literal('plugin') }));
    const pluginAcme = makeControlPlaneRegistration('acme-ai', z.object({ apiKey: z.string().min(1) }));
    const registry = createUpstreamControlPlaneRegistry([builtinCopilot]);

    expect(validateCreateUpstreamBody(registry, null)).toEqual({
      ok: false,
      error: 'Request body must be a JSON object',
    });

    const beforePlugin = validateCreateUpstreamBody(registry, {
      kind: 'acme-ai',
      name: 'Acme',
      hue: 120,
      config: { apiKey: 'secret' },
    });
    expect(beforePlugin.ok).toBe(false);

    registry.setPluginOverlay('plugin-a', [pluginCopilot, pluginAcme]);

    const validAcme = validateCreateUpstreamBody(registry, {
      kind: 'acme-ai',
      name: 'Acme',
      hue: 120,
      config: { apiKey: 'secret' },
    });
    expect(validAcme.ok).toBe(true);
    if (validAcme.ok) {
      expect(validAcme.data.kind).toBe('acme-ai');
      expect(validAcme.data.name).toBe('Acme');
    }

    // Plugin override changes accepted config schema for `copilot`.
    const oldCopilot = validateCreateUpstreamBody(registry, {
      kind: 'copilot',
      name: 'Copilot',
      hue: 200,
      config: { mode: 'builtin' },
    });
    expect(oldCopilot.ok).toBe(false);

    const overriddenCopilot = validateCreateUpstreamBody(registry, {
      kind: 'copilot',
      name: 'Copilot',
      hue: 200,
      config: { mode: 'plugin' },
    });
    expect(overriddenCopilot.ok).toBe(true);
  });
});
