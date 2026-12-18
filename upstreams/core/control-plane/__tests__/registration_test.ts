import { Hono } from 'hono';
import { describe, expect, expectTypeOf, test, vi } from 'vitest';
import { z } from 'zod';

import {
  createUpstreamControlPlaneRegistry,
  defineUpstreamControlPlaneRegistration,
  validateCreateUpstreamBody,
  type AnyUpstreamControlPlaneRegistration,
  type CreateUpstreamBodySchema,
  type DashboardUpstreamRecordBase,
  type MergeUpstreamControlPlaneRoutesSchema,
  type RedactedSerializedForUpstreams,
  type UpstreamControlPlaneRegistry,
} from '../src/index.ts';
import type { AuthVars } from '@floway-dev/gateway-runtime';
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
  test('supports find, layered plugin overlays, change booleans, conflict detection, and subscriptions', () => {
    const builtinCopilot = makeControlPlaneRegistration('copilot', z.object({ mode: z.literal('builtin') }));
    const builtinCustom = makeControlPlaneRegistration('custom', z.object({ baseUrl: z.string() }));
    const pluginCopilot = makeControlPlaneRegistration('copilot', z.object({ mode: z.literal('plugin') }));
    const pluginCopilotB = makeControlPlaneRegistration('copilot', z.object({ mode: z.literal('plugin-b') }));
    const pluginAcme = makeControlPlaneRegistration('acme-ai', z.object({ apiKey: z.string().min(1) }));

    const registry = createUpstreamControlPlaneRegistry([builtinCopilot, builtinCustom]);
    const observedVersions: number[] = [];
    const listener = vi.fn(() => {
      observedVersions.push(registry.getVersion());
    });
    const unsubscribe = registry.subscribe(listener);
    const v0 = registry.getVersion();

    expect(registry.find('copilot')).toBe(builtinCopilot);
    expect(registry.find('acme-ai')).toBeUndefined();
    expect(registry.isBuiltin('copilot')).toBe(true);
    expect(registry.isBuiltin('acme-ai')).toBe(false);
    expect(registry.getPluginOwner('copilot')).toBeNull();
    expect(registry.kinds()).toEqual(['copilot', 'custom']);

    expect(registry.setPluginOverlay('plugin-a', [])).toBe(false);
    expect(registry.clearPluginOverlay('plugin-a')).toBe(false);
    expect(registry.clearPluginOverlaysForTesting()).toBe(false);
    expect(registry.getVersion()).toBe(v0);
    expect(listener).toHaveBeenCalledTimes(0);

    expect(registry.setPluginOverlay('plugin-a', [pluginCopilot, pluginAcme])).toBe(true);
    expect(registry.getVersion()).toBe(v0 + 1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(observedVersions).toEqual([v0 + 1]);
    expect(registry.find('copilot')).toBe(pluginCopilot);
    expect(registry.find('acme-ai')).toBe(pluginAcme);
    expect(registry.get('copilot')).toBe(pluginCopilot);
    expect(registry.get('acme-ai')).toBe(pluginAcme);
    expect(registry.has('acme-ai')).toBe(true);
    expect(registry.isBuiltin('copilot')).toBe(true);
    expect(registry.isBuiltin('acme-ai')).toBe(false);
    expect(registry.getPluginOwner('copilot')).toBe('plugin-a');
    expect(registry.getPluginOwner('acme-ai')).toBe('plugin-a');
    expect(registry.list()).toEqual([pluginCopilot, builtinCustom, pluginAcme]);
    expect(registry.kinds()).toEqual(['copilot', 'custom', 'acme-ai']);

    expect(registry.setPluginOverlay('plugin-a', [pluginCopilot, pluginAcme])).toBe(false);
    expect(registry.getVersion()).toBe(v0 + 1);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(() => registry.setPluginOverlay('plugin-b', [makeControlPlaneRegistration('acme-ai', z.object({}))]))
      .toThrow(/conflicts with plugin "plugin-a"/i);
    expect(registry.getVersion()).toBe(v0 + 1);
    expect(listener).toHaveBeenCalledTimes(1);

    // Dropping 'copilot' from plugin-a frees ownership so plugin-b can register it.
    expect(registry.setPluginOverlay('plugin-a', [pluginAcme])).toBe(true);
    expect(registry.getPluginOwner('copilot')).toBeNull();
    expect(registry.setPluginOverlay('plugin-b', [pluginCopilotB])).toBe(true);
    expect(registry.getPluginOwner('copilot')).toBe('plugin-b');
    expect(registry.find('copilot')).toBe(pluginCopilotB);

    expect(registry.clearPluginOverlay('plugin-a')).toBe(true);
    expect(registry.clearPluginOverlay('plugin-a')).toBe(false);
    expect(registry.has('acme-ai')).toBe(false);
    expect(registry.find('acme-ai')).toBeUndefined();
    expect(registry.getPluginOwner('acme-ai')).toBeNull();

    expect(registry.clearPluginOverlaysForTesting()).toBe(true);
    expect(registry.clearPluginOverlaysForTesting()).toBe(false);
    expect(registry.get('copilot')).toBe(builtinCopilot);
    expect(registry.getPluginOwner('copilot')).toBeNull();
    expect(registry.kinds()).toEqual(['copilot', 'custom']);

    const callsBeforeUnsub = listener.mock.calls.length;
    unsubscribe();
    expect(registry.setPluginOverlay('plugin-a', [pluginAcme])).toBe(true);
    expect(listener).toHaveBeenCalledTimes(callsBeforeUnsub);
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

  test('preserves Registrations tuple inference for body schemas, serializers, and mounted route schemas without a runtime registrations array', () => {
    const withRoutes = defineUpstreamControlPlaneRegistration<DashboardUpstreamRecordBase & { kind: 'copilot' }>()({
      kind: 'copilot',
      runtime: {
        kind: 'copilot',
        defaultOptions: EMPTY_OPTION_DEFAULTS,
        catalogMode: 'remote',
        pipelines: {},
        getModels: async () => [],
      },
      createBodyFields: { config: z.object({ mode: z.literal('builtin') }) },
      normalizeConfig: record => record.config,
      serializeRedacted: base => ({ ...base, kind: 'copilot' as const }),
      serializeFull: base => ({ ...base, kind: 'copilot' as const }),
      serializeBlueprint: base => ({ ...base, kind: 'copilot' as const }),
      createRoutes: () => new Hono<{ Variables: AuthVars }>().get('/ping', c => c.json({ ok: true as const })),
    });
    const custom = makeControlPlaneRegistration('custom', z.object({ baseUrl: z.string() }));
    const registry = createUpstreamControlPlaneRegistry([withRoutes, custom]);

    expect('registrations' in registry).toBe(false);

    const inspectRegistry = <Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
      _reg: UpstreamControlPlaneRegistry<Registrations>,
    ): {
      readonly createKind: z.input<CreateUpstreamBodySchema<Registrations>>['kind'];
      readonly redactedKind: RedactedSerializedForUpstreams<Registrations>['kind'];
      readonly routesPath: keyof MergeUpstreamControlPlaneRoutesSchema<Registrations>;
    } => ({} as never);

    const inferred = inspectRegistry(registry);

    expectTypeOf(inferred.createKind).toEqualTypeOf<'copilot' | 'custom'>();
    expectTypeOf(inferred.redactedKind).toEqualTypeOf<'copilot' | 'custom'>();
    expectTypeOf(inferred.routesPath).toEqualTypeOf<'/copilot/ping'>();
  });
});
