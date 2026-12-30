import { Hono } from 'hono';
import { describe, expect, expectTypeOf, test } from 'vitest';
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
  openaiChatCompletionsContinuousUsageStats: false,
  openaiChatCompletionsCustomTools: 'native',
  openaiChatCompletionsDisableThinkingStyle: 'effort-none',
  openaiChatCompletionsJsonSchemaFallback: 'native',
  openaiChatCompletionsTargetProtocol: 'auto',
  openaiChatCompletionsMaxTokensParam: 'max_completion_tokens',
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
  assistantPrefill: 'allow',
  budgetToEffortThresholds: { lowMax: 2048, mediumMax: 8192, highMax: 32768 },
  openaiChatCompletionsToolResultMedia: 'hoist-to-user',
  anthropicMessagesTopLevelUnionToolSchema: 'envelope',
  anthropicMessagesFallbackMaxTokens: { preset: 'auto' },
  anthropicMessagesThinkingModeTranslation: 'auto',
  geminiGenerateContentThinkingControlStyle: 'auto',
  geminiGenerateContentMissingThoughtSignature: 'skip-sentinel',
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
  test('validateCreateUpstreamBody validates dynamically against active builtin and plugin registrations', () => {
    const builtinCopilot = makeControlPlaneRegistration('copilot', z.object({ mode: z.literal('builtin') }));
    const pluginCopilot = makeControlPlaneRegistration('copilot', z.object({ mode: z.literal('plugin') }));
    const pluginAcme = makeControlPlaneRegistration('acme-ai', z.object({ apiKey: z.string().min(1) }));
    const registry = createUpstreamControlPlaneRegistry([builtinCopilot]);

    expect(validateCreateUpstreamBody(registry, null).ok).toBe(false);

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

  test('preserves Registrations tuple inference for body schemas, serializers, and mounted route schemas', () => {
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
