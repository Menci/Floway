import { describe, expect, test } from 'vitest';

import type { CatalogModel, CodexCatalogCapabilities } from '../../src/codex/catalog.ts';
import { synthesizeCatalogEntry } from '../../src/codex/synthesize.ts';
import type { InternalModel } from '@floway-dev/gateway-catalog';
import type { UpstreamModel } from '@floway-dev/upstream';
import { stubUpstreamModel } from '@floway-dev/upstream/testing';

const base: InternalModel = {
  id: 'deepseek-v4-pro',
  display_name: 'DeepSeek V4 Pro',
  kind: 'generation',
  limits: { max_context_window_tokens: 128000 },
  endpoints: { openaiChatCompletions: {} },
};

// A realistic bundled entry — richer than the miss-path BASELINE and used as
// `source` when the caller matched the registry model against the codex
// bundled catalog.
const bundledBase: CatalogModel = {
  slug: 'gpt-5.5',
  display_name: 'GPT-5.5',
  priority: 1,
  visibility: 'list',
  input_modalities: ['text', 'image'],
  supports_image_detail_original: true,
  web_search_tool_type: 'text_and_image',
  supported_reasoning_levels: [{ effort: 'medium', description: '' }],
  default_reasoning_level: 'medium',
  context_window: 272_000,
  max_context_window: 272_000,
  service_tiers: [{ id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' }],
  model_messages: { instructions_template: 'BUNDLED PROMPT' },
  truncation_policy: { mode: 'tokens', limit: 20000 },
};

const ultraCapabilities: CodexCatalogCapabilities = {
  ultraReasoningLevel: { effort: 'ultra', description: 'Maximum reasoning with automatic task delegation' },
};

describe('synthesizeCatalogEntry', () => {
  test('synthesizes a text-only entry that names the routed model', () => {
    const entry = synthesizeCatalogEntry(base);
    expect(entry.slug).toBe('deepseek-v4-pro');
    expect(entry.display_name).toBe('DeepSeek V4 Pro');
    expect(entry.context_window).toBe(128000);
    expect(entry.max_context_window).toBe(128000);
    expect(entry.input_modalities).toEqual(['text']);
    expect(entry.supports_image_detail_original).toBe(false);
    expect(entry.web_search_tool_type).toBe('text');
    expect(entry.tool_mode).toBe('code_mode_only');
    expect(entry.apply_patch_tool_type).toBe('freeform');
    expect(entry.supports_search_tool).toBe(false);
    expect(entry.include_skills_usage_instructions).toBe(false);
    expect(entry.include_plugin_usage_instructions).toBe(false);
    expect(entry.include_apps_usage_instructions).toBe(false);
    expect(entry.multi_agent_version).toBe('v2');
    expect(entry.supported_reasoning_levels).toEqual([]);
    expect(entry.service_tiers).toEqual([]);
    // Synthesized models derive their Codex-CLI agent prompt from the bundled
    // flagship entry (`gpt-6.3-astra`) — see synthesized-base-instructions.ts.
    expect(Object.hasOwn(entry, 'base_instructions')).toBe(false);
    expect(entry.model_messages?.instructions_template).toContain('DeepSeek V4 Pro');
    expect(entry.model_messages?.instructions_template).toContain('deepseek-v4-pro');
  });

  test('rewrites synthesized instructions for single-channel models and code mode', () => {
    const named = synthesizeCatalogEntry(base).model_messages?.instructions_template ?? '';
    expect(named).toMatch(/^You are Codex, an agent running in the Codex CLI\. You are powered by the model named "DeepSeek V4 Pro"\. The exact model ID is "deepseek-v4-pro"\./);
    expect(named).toContain('Any assistant message emitted without a tool call immediately ends your turn');
    expect(named).toContain('write_stdin');
    expect(named).toContain('::browser-complete{...}');
    expect(named).toContain('cua_repl');
    expect(named).toContain('ALL_TOOLS');

    const lowered = named.toLowerCase();
    for (const forbidden of [
      'based on gpt-',
      'commentary',
      'channel',
      'send_message_to_user_async',
      'request_user_input_async',
    ]) {
      expect(lowered).not.toContain(forbidden);
    }

    const bare = synthesizeCatalogEntry({ ...base, display_name: 'deepseek-v4-pro' }).model_messages?.instructions_template ?? '';
    expect(bare).toMatch(/^You are Codex, an agent running in the Codex CLI\. You are powered by the model "deepseek-v4-pro"\./);
  });

  test('strips legacy base_instructions from matched catalog entries', () => {
    const entry = synthesizeCatalogEntry(base, {
      ...bundledBase,
      base_instructions: 'LEGACY PROMPT',
    });
    expect(Object.hasOwn(entry, 'base_instructions')).toBe(false);
    expect(entry.model_messages?.instructions_template).toBe('BUNDLED PROMPT');
  });

  test('uses the provider input cap for both windows', () => {
    const entry = synthesizeCatalogEntry({ ...base, limits: { max_context_window_tokens: 1000000, max_prompt_tokens: 936000 } });
    expect(entry.context_window).toBe(936000);
    expect(entry.max_context_window).toBe(936000);
  });

  test('falls back to matched catalog context window when provider limits are absent', () => {
    const entry = synthesizeCatalogEntry({ ...base, limits: {} }, bundledBase);
    expect(entry.context_window).toBe(272_000);
    expect(entry.max_context_window).toBe(272_000);
  });

  test('a matching client snapshot alone cannot grant audio input', () => {
    const entry = synthesizeCatalogEntry(base, { ...bundledBase, input_modalities: ['text', 'audio'] }, { audioInput: true });
    expect(entry.input_modalities).toEqual(['text']);
  });

  test('advertises Codex audio on native Responses and audio-capable translated routes, and withholds it on Anthropic Messages', () => {
    const generation: NonNullable<UpstreamModel['generation']> = { modalities: { input: ['text', 'image', 'audio'], output: ['text'] } };
    for (const endpoints of [
      { openaiResponses: {} },
      { geminiGenerateContent: {} },
      { openaiChatCompletions: {} },
      { openaiResponses: {}, anthropicMessages: {} },
    ] as const) {
      const entry = synthesizeCatalogEntry({ ...base, endpoints, generation }, undefined, { audioInput: true });
      expect(entry.input_modalities).toEqual(['text', 'image', 'audio']);
    }
    for (const endpoints of [
      { anthropicMessages: {} },
      { anthropicMessages: {}, geminiGenerateContent: {} },
    ] as const) {
      const entry = synthesizeCatalogEntry({ ...base, endpoints, generation }, undefined, { audioInput: true });
      expect(entry.input_modalities).toEqual(['text', 'image']);
    }
  });

  test('audio requires an audio-capable route on every candidate and declared audio input on every direct chat fallback', () => {
    const generation: NonNullable<UpstreamModel['generation']> = { modalities: { input: ['text', 'audio'], output: ['text'] } };
    const primary = stubUpstreamModel({ endpoints: { openaiResponses: {} }, generation });
    const gemini = stubUpstreamModel({ endpoints: { geminiGenerateContent: {} }, generation });
    const anthropic = stubUpstreamModel({ endpoints: { anthropicMessages: {} }, generation });
    const listed = (fallback: UpstreamModel) => synthesizeCatalogEntry(
      { ...base, endpoints: { ...primary.endpoints, ...fallback.endpoints }, generation },
      undefined,
      { audioInput: true },
      undefined,
      [primary, fallback],
    ).input_modalities;
    expect(listed(primary)).toEqual(['text', 'audio']);
    expect(listed(gemini)).toEqual(['text', 'audio']);
    expect(listed(anthropic)).toEqual(['text']);
    expect(listed({ ...gemini, generation: { modalities: { input: ['text'], output: ['text'] } } })).toEqual(['text']);

    const aliased = (contributions: readonly UpstreamModel[]) => synthesizeCatalogEntry(
      {
        ...base,
        endpoints: Object.assign({}, ...contributions.map(model => model.endpoints)),
        generation,
        aliasedFrom: { selection: 'first-available', targets: [] },
      },
      undefined,
      { audioInput: true },
      undefined,
      contributions,
    ).input_modalities;
    expect(aliased([gemini])).toEqual(['text', 'audio']);
    expect(aliased([gemini, anthropic])).toEqual(['text']);
  });

  test('rejects original detail when one of several providers does not state it', () => {
    const draft: Partial<UpstreamModel> = {
      id: 'gpt-5.5',
      upstreamModelId: 'gpt-5.5',
      endpoints: { openaiResponses: {} },
    };
    const generation = { image_detail_original: true };
    const accepting = stubUpstreamModel({ ...draft, generation });
    const rejecting = stubUpstreamModel(draft);

    for (const chatUpstreamModels of [[accepting, rejecting], [rejecting, accepting]]) {
      const entry = synthesizeCatalogEntry({ ...base, generation }, bundledBase, {}, undefined, chatUpstreamModels);
      expect(entry.supports_image_detail_original).toBe(false);
    }
  });

  test.each(['max', 'xhigh'])('adds Ultra and maps it to the last thinking preset %s while exposing none from can_disable', effort => {
    const entry = synthesizeCatalogEntry({
      ...base,
      generation: { reasoning: { effort: { supported: ['low', effort], default: 'low' }, can_disable: true } },
    }, undefined, ultraCapabilities);
    expect(entry.supported_reasoning_levels).toEqual([
      { effort: 'none', description: '' },
      { effort: 'low', description: '' },
      { effort, description: '' },
      ultraCapabilities.ultraReasoningLevel,
    ]);
    expect(entry.multi_agent_version).toBe('v2');
    expect(entry.multi_agent_reasoning_effort).toBe(effort);
  });

  test('preserves advertised presets for clients without confirmed Ultra support', () => {
    const entry = synthesizeCatalogEntry({
      ...base,
      generation: { reasoning: { effort: { supported: ['xhigh'], default: 'xhigh' } } },
    }, undefined, {});
    expect(entry.supported_reasoning_levels).toEqual([{ effort: 'xhigh', description: '' }]);
    expect(entry.multi_agent_reasoning_effort).toBeUndefined();
  });

  describe('with a bundled base', () => {
    test('bundled input_modalities are preserved without inheriting image-detail support', () => {
      const entry = synthesizeCatalogEntry(base, bundledBase);
      expect(entry.input_modalities).toEqual(['text', 'image']);
      expect(entry.supports_image_detail_original).toBe(false);
      expect(entry.web_search_tool_type).toBe('text_and_image');
    });

    test.each(['v1', 'v2'])('preserves the explicit Ultra mapping for multi-agent %s', multiAgentVersion => {
      const entry = synthesizeCatalogEntry(base, {
        ...bundledBase,
        supported_reasoning_levels: [
          { effort: 'xhigh', description: 'Extra high' },
          { effort: 'max', description: 'Maximum' },
          { effort: 'ultra', description: 'Existing Ultra' },
        ],
        multi_agent_version: multiAgentVersion,
        multi_agent_reasoning_effort: 'xhigh',
      });
      expect(entry.supported_reasoning_levels).toEqual([
        { effort: 'xhigh', description: 'Extra high' },
        { effort: 'max', description: 'Maximum' },
        { effort: 'ultra', description: 'Existing Ultra' },
      ]);
      expect(entry.multi_agent_version).toBe(multiAgentVersion);
      expect(entry.multi_agent_reasoning_effort).toBe('xhigh');
    });

    test('maps Ultra to the last non-Ultra effort, wherever Ultra sits', () => {
      const supportedReasoning = ['high', 'ultra', 'vendor-specific'].map(effort => ({ effort, description: effort }));
      const entry = synthesizeCatalogEntry(base, {
        ...bundledBase,
        supported_reasoning_levels: supportedReasoning,
        default_reasoning_level: 'none',
        multi_agent_version: 'v2',
      });
      expect(entry.multi_agent_reasoning_effort).toBe('vendor-specific');
      expect(entry.supported_reasoning_levels).toEqual(supportedReasoning);
    });

    test('adds Ultra from registry-overlaid presets while retaining a valid catalog mapping', () => {
      const entry = synthesizeCatalogEntry({
        ...base,
        generation: { reasoning: { effort: { supported: ['xhigh'], default: 'xhigh' } } },
      }, {
        ...bundledBase,
        supported_reasoning_levels: [
          { effort: 'xhigh', description: 'Extra high' },
          { effort: 'max', description: 'Maximum' },
          { effort: 'ultra', description: 'Existing Ultra' },
        ],
        multi_agent_reasoning_effort: 'xhigh',
      }, ultraCapabilities);
      expect(entry.supported_reasoning_levels).toEqual([
        { effort: 'xhigh', description: '' },
        ultraCapabilities.ultraReasoningLevel,
      ]);
      expect(entry.default_reasoning_level).toBe('xhigh');
      expect(entry.multi_agent_reasoning_effort).toBe('xhigh');
    });
  });

  describe('persistent mode mapping', () => {
    const persistentCapabilities: CodexCatalogCapabilities = {
      ...ultraCapabilities,
      clientVersion: '0.177.3',
      persistentProfile: {
        reasoningLevel: { effort: 'persistent', description: 'Keep working on long-running tasks' },
        instructions: 'Official persistent instructions',
        turnBudget: { budget_seconds: 86400, refresh_interval_seconds: 43200 },
      },
    };

    test('withholds persistent for non-native models when option is off and exposes profile when mapped', () => {
      const model: InternalModel = {
        ...base,
        generation: { reasoning: { effort: { supported: ['low', 'high', 'max'], default: 'high' } } },
      };
      const off = synthesizeCatalogEntry(model, undefined, persistentCapabilities, undefined, [
        { endpoints: { openaiChatCompletions: {} }, generation: model.generation, persistentEffort: { preset: 'off' } },
      ]);
      expect(off.supported_reasoning_levels?.some(level => level.effort === 'persistent')).toBe(false);
      expect(off.model_messages?.persistent_instructions).toBeUndefined();

      const mapped = synthesizeCatalogEntry(model, undefined, persistentCapabilities, undefined, [
        { endpoints: { openaiChatCompletions: {} }, generation: model.generation, persistentEffort: { preset: 'highest' } },
      ]);
      expect(mapped.supported_reasoning_levels).toEqual([
        { effort: 'low', description: '' },
        { effort: 'high', description: '' },
        { effort: 'max', description: '' },
        ultraCapabilities.ultraReasoningLevel,
        persistentCapabilities.persistentProfile!.reasoningLevel,
      ]);
      expect(mapped.multi_agent_reasoning_effort).toBe('max');
      expect(mapped.model_messages?.persistent_instructions).toBe('Official persistent instructions');
      expect(mapped.model_messages?.persistent_turn_budget).toEqual({ budget_seconds: 86400, refresh_interval_seconds: 43200 });
      expect(mapped.experimental_supported_tools).toEqual([
        'clock',
        'send_message_to_user_async',
        'request_user_input_async',
      ]);
    });

    test('replaces stale persistent fields on matched entries that do not natively advertise persistent', () => {
      const matchedWithNull = synthesizeCatalogEntry(
        { ...base, generation: { reasoning: { effort: { supported: ['high'], default: 'high' } } } },
        {
          ...bundledBase,
          model_messages: { instructions_template: 'MATCHED', persistent_instructions: null },
          experimental_supported_tools: ['clock'],
        },
        persistentCapabilities,
        undefined,
        [{ endpoints: { openaiResponses: {} }, persistentEffort: { preset: 'default' } }],
      );
      expect(matchedWithNull.model_messages?.persistent_instructions).toBe('Official persistent instructions');
      expect(matchedWithNull.model_messages?.persistent_turn_budget).toEqual({ budget_seconds: 86400, refresh_interval_seconds: 43200 });
      expect(matchedWithNull.experimental_supported_tools).toEqual([
        'clock',
        'send_message_to_user_async',
        'request_user_input_async',
      ]);

      const matchedWithStaleLegacy = synthesizeCatalogEntry(
        { ...base, generation: { reasoning: { effort: { supported: ['high'], default: 'high' } } } },
        {
          ...bundledBase,
          model_messages: { instructions_template: 'MATCHED', persistent_instructions: 'LEGACY 2027 DEADLINE' },
          experimental_supported_tools: ['send_user_message_async', 'clock'],
        },
        persistentCapabilities,
        undefined,
        [{ endpoints: { openaiResponses: {} }, persistentEffort: { value: 'high' } }],
      );
      expect(matchedWithStaleLegacy.model_messages?.persistent_instructions).toBe('Official persistent instructions');
      expect(matchedWithStaleLegacy.model_messages?.persistent_turn_budget).toEqual({ budget_seconds: 86400, refresh_interval_seconds: 43200 });
      expect(matchedWithStaleLegacy.experimental_supported_tools).toEqual([
        'send_user_message_async',
        'clock',
        'send_message_to_user_async',
        'request_user_input_async',
      ]);
    });

    test('keeps native ChatGPT persistent models unaffected by option value and requires every route to support persistent', () => {
      const nativeModel: InternalModel = {
        ...base,
        endpoints: { openaiResponses: {} },
        generation: { reasoning: { effort: { supported: ['low', 'max'], default: 'low' } } },
      };
      const nativeBase: CatalogModel = {
        ...bundledBase,
        supported_reasoning_levels: [
          { effort: 'low', description: 'Low' },
          { effort: 'persistent', description: 'Native persistent' },
        ],
        model_messages: { instructions_template: 'NATIVE', persistent_instructions: 'NATIVE PERSISTENT' },
        experimental_supported_tools: ['clock'],
      };

      const nativeWithOff = synthesizeCatalogEntry(nativeModel, nativeBase, persistentCapabilities, undefined, [
        { endpoints: { openaiResponses: {} }, generation: nativeModel.generation, supportsDisabledReasoning: true, persistentEffort: { preset: 'off' } },
      ]);
      expect(nativeWithOff.supported_reasoning_levels?.some(level => level.effort === 'persistent')).toBe(true);
      expect(nativeWithOff.model_messages?.persistent_instructions).toBe('NATIVE PERSISTENT');

      const mixedNativeAndOff = synthesizeCatalogEntry(nativeModel, nativeBase, persistentCapabilities, undefined, [
        { endpoints: { openaiResponses: {} }, generation: nativeModel.generation, supportsDisabledReasoning: true, persistentEffort: { preset: 'off' } },
        { endpoints: { openaiChatCompletions: {} }, generation: nativeModel.generation, persistentEffort: { preset: 'off' } },
      ]);
      expect(mixedNativeAndOff.supported_reasoning_levels?.some(level => level.effort === 'persistent')).toBe(false);

      const mixedNativeAndShimmed = synthesizeCatalogEntry(nativeModel, nativeBase, persistentCapabilities, undefined, [
        { endpoints: { openaiResponses: {} }, generation: nativeModel.generation, supportsDisabledReasoning: true, persistentEffort: { preset: 'off' } },
        { endpoints: { openaiChatCompletions: {} }, generation: nativeModel.generation, persistentEffort: { value: 'high' } },
      ]);
      expect(mixedNativeAndShimmed.supported_reasoning_levels?.some(level => level.effort === 'persistent')).toBe(true);

      const literalOffEffort = synthesizeCatalogEntry(nativeModel, undefined, persistentCapabilities, undefined, [
        { endpoints: { openaiChatCompletions: {} }, generation: nativeModel.generation, persistentEffort: { value: 'off' } },
      ]);
      expect(literalOffEffort.supported_reasoning_levels?.some(level => level.effort === 'persistent')).toBe(true);

      const devBuild = synthesizeCatalogEntry(nativeModel, undefined, { clientVersion: '0.0.0' }, undefined, [
        { endpoints: { openaiChatCompletions: {} }, generation: nativeModel.generation, persistentEffort: { preset: 'highest' } },
      ]);
      expect(devBuild.supported_reasoning_levels?.some(level => level.effort === 'persistent')).toBe(true);
      expect(devBuild.model_messages?.persistent_instructions).toBeTruthy();

      const incompatibleNative = synthesizeCatalogEntry(
        nativeModel,
        { ...nativeBase, minimal_client_version: '0.178.0' },
        persistentCapabilities,
        undefined,
        [{ endpoints: { openaiResponses: {} }, generation: nativeModel.generation, supportsDisabledReasoning: true, persistentEffort: { preset: 'off' } }],
      );
      expect(incompatibleNative.supported_reasoning_levels?.some(level => level.effort === 'persistent')).toBe(false);

      const prePersistentClient = synthesizeCatalogEntry(nativeModel, undefined, { clientVersion: '0.160.0' }, undefined, [
        { endpoints: { openaiChatCompletions: {} }, generation: nativeModel.generation, persistentEffort: { preset: 'highest' } },
      ]);
      expect(prePersistentClient.supported_reasoning_levels?.some(level => level.effort === 'persistent')).toBe(false);
    });

    test('honors openaiResponsesTargetProtocol when deciding Codex audio input support', () => {
      const generation = { modalities: { input: ['text', 'audio'] as ('text' | 'audio')[], output: ['text'] as ('text')[] } };
      const endpoints = { anthropicMessages: {}, openaiChatCompletions: {} };
      const model = { ...base, endpoints, generation };

      const defaultRoute = synthesizeCatalogEntry(model, undefined, { audioInput: true }, undefined, [
        { endpoints, generation, openaiResponsesTargetProtocol: 'auto' },
      ]);
      expect(defaultRoute.input_modalities).not.toContain('audio');

      const overriddenToChat = synthesizeCatalogEntry(model, undefined, { audioInput: true }, undefined, [
        { endpoints, generation, openaiResponsesTargetProtocol: 'openaiChatCompletions' },
      ]);
      expect(overriddenToChat.input_modalities).toContain('audio');
    });
  });
});
