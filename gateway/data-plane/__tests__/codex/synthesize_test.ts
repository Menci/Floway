import { describe, expect, test } from 'vitest';

import type { CatalogModel, CodexCatalogCapabilities } from '../../src/codex/catalog.ts';
import { synthesizeCatalogEntry } from '../../src/codex/synthesize.ts';
import type { InternalModel } from '@floway-dev/gateway-catalog';
import type { UpstreamModel } from '@floway-dev/upstream';
import { stubUpstreamModel } from '@floway-dev/upstream/testing';

const base: InternalModel = {
  id: 'deepseek-v4-pro',
  display_name: 'DeepSeek V4 Pro',
  kind: 'chat',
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
  clientVersion: '0.151.0',
  ultraReasoningLevel: { effort: 'ultra', description: 'Maximum reasoning with automatic task delegation' },
};
const modern = { ...ultraCapabilities, clientVersion: '0.177.0' };

const astra = {
  ...bundledBase,
  slug: 'gpt-6.3-astra',
  supported_reasoning_levels: ['low', 'ultra', 'persistent'].map(effort => ({ effort, description: effort })),
  multi_agent_reasoning_effort: 'xhigh',
};
const capable = stubUpstreamModel({
  endpoints: { openaiResponses: {} },
  chat: { reasoning: { effort: { supported: ['high', 'max'], default: 'high' } } },
  unlistedReasoningEfforts: ['disabled'],
});
const thinking = { ...base, endpoints: capable.endpoints, chat: { reasoning: { effort: { supported: ['high'], default: 'high' } } } };

describe('synthesizeCatalogEntry', () => {
  test('local presets require client capabilities even on a matching model', () => {
    const entry = synthesizeCatalogEntry(thinking, astra, {}, undefined, [capable]);
    expect(entry.supported_reasoning_levels?.map(level => level.effort)).toEqual(['high']);
  });

  test.each([
    ['0.150.0', ['high']],
    ['0.151.0-alpha.1', ['high']],
    ['0.151.0', ['high', 'persistent']],
    ['0.177.0', ['high', 'persistent']],
  ] as const)('gates Persistent separately from exact-catalog Ultra for %s', (clientVersion, expected) => {
    const entry = synthesizeCatalogEntry(thinking, astra, { clientVersion }, undefined, [capable]);
    expect(entry.supported_reasoning_levels?.map(level => level.effort)).toEqual(expected);
  });

  test.each(['0.144.0', '0.150.0', '0.151.0-alpha.1'])('requires Max for Ultra on Codex %s even with v2 support', clientVersion => {
    const client = { ...ultraCapabilities, clientVersion };
    const entry = synthesizeCatalogEntry(thinking, undefined, client);
    expect(entry.supported_reasoning_levels?.map(level => level.effort)).toEqual(['high']);
    expect(entry.multi_agent_reasoning_effort).toBeUndefined();

    const snapshot = {
      ...bundledBase,
      supported_reasoning_levels: ['high', 'ultra'].map(effort => ({ effort, description: '' })),
      default_reasoning_level: 'ultra',
      multi_agent_reasoning_effort: 'high',
    };
    const inherited = synthesizeCatalogEntry(base, snapshot, client);
    expect(inherited.supported_reasoning_levels?.map(level => level.effort)).toEqual(['high']);
    expect(inherited.default_reasoning_level).toBe('high');

    const withMax = { ...thinking, chat: { reasoning: { effort: { supported: ['high', 'max'], default: 'high' } } } };
    const allowed = synthesizeCatalogEntry(withMax, snapshot, client);
    expect(allowed.supported_reasoning_levels?.map(level => level.effort)).toEqual(['high', 'max', 'ultra']);
    expect(allowed.multi_agent_reasoning_effort).toBe('max');
    expect(allowed.default_reasoning_level).toBe('high');
  });

  test('Codex 0.151.0 can map Ultra to a thinking effort without Max', () => {
    const entry = synthesizeCatalogEntry(thinking, undefined, ultraCapabilities);
    expect(entry.supported_reasoning_levels?.map(level => level.effort)).toEqual(['high', 'ultra']);
    expect(entry.multi_agent_reasoning_effort).toBe('high');
  });

  test('Ultra resolves only to efforts shared by all fallbacks that declare their choices', () => {
    const chat = { reasoning: { effort: { supported: ['high', 'max'], default: 'high' } } };
    const model = { ...thinking, chat };
    const both = stubUpstreamModel({ chat });
    const high = stubUpstreamModel({ chat: thinking.chat });
    const snapshot = { ...bundledBase, multi_agent_reasoning_effort: 'max' };
    for (const providers of [[both, high], [high, both]]) {
      const legacy = synthesizeCatalogEntry(model, snapshot, { ...ultraCapabilities, clientVersion: '0.150.0' }, undefined, providers);
      expect(legacy.supported_reasoning_levels?.map(level => level.effort)).toEqual(['high', 'max']);
      const current = synthesizeCatalogEntry(model, snapshot, modern, undefined, providers);
      expect(current.supported_reasoning_levels?.map(level => level.effort)).toEqual(['high', 'max', 'ultra']);
      expect(current.multi_agent_reasoning_effort).toBe('high');
    }
    const localOnly = stubUpstreamModel({ chat: {}, unlistedReasoningEfforts: ['disabled'] });
    const noCommonEffort = synthesizeCatalogEntry(model, snapshot, modern, undefined, [both, localOnly]);
    expect(noCommonEffort.supported_reasoning_levels?.map(level => level.effort)).toEqual(['high', 'max']);
  });

  test('uses an explicit Ultra mapping when the client would resolve null to Persistent', () => {
    const source = { ...astra, multi_agent_reasoning_effort: null };
    const entry = synthesizeCatalogEntry(thinking, source, modern, undefined, [capable]);
    expect(entry.multi_agent_reasoning_effort).toBe('high');
    const withMax = { ...thinking, chat: { reasoning: { effort: { supported: ['high', 'max'], default: 'high' } } } };
    expect(synthesizeCatalogEntry(withMax, source, modern, undefined, [capable]).multi_agent_reasoning_effort).toBeNull();
  });

  test('an alias slug alone cannot opt in to either local mode', () => {
    const alias = { ...thinking, id: astra.slug, aliasedFrom: { selection: 'first-available' as const, targets: [] } };
    const noThinking = synthesizeCatalogEntry({ ...alias, chat: {} }, astra, modern, undefined, []);
    expect(noThinking.supported_reasoning_levels).toEqual([]);
    const unknownClient = synthesizeCatalogEntry(alias, astra, {}, undefined, []);
    expect(unknownClient.supported_reasoning_levels?.map(level => level.effort)).toEqual(['high']);
    const capableClient = synthesizeCatalogEntry(alias, astra, modern, undefined, []);
    expect(capableClient.supported_reasoning_levels?.map(level => level.effort)).toEqual(['high', 'ultra']);
  });

  test('keeps a newer model on generic instructions without Persistent until its minimum client version', () => {
    const entry = synthesizeCatalogEntry(thinking, { ...astra, minimal_client_version: '0.177.0' },
      { ...modern, clientVersion: '0.176.0' }, undefined, [capable]);
    expect(entry.model_messages).not.toEqual(astra.model_messages);
    expect(entry.supported_reasoning_levels?.map(level => level.effort)).toEqual(['high', 'ultra']);
  });

  test('Ultra always resolves to an enabled thinking level', () => {
    const model = { ...thinking, chat: { reasoning: { effort: { supported: ['high', 'none'], default: 'high' } } } };
    for (const multi_agent_reasoning_effort of ['none', null]) {
      const entry = synthesizeCatalogEntry(model, { ...astra, multi_agent_reasoning_effort }, modern);
      expect(entry.multi_agent_reasoning_effort).toBe('high');
    }
  });

  test('requires persistent support across every fallback in either order', () => {
    const other = stubUpstreamModel({ endpoints: { openaiResponses: {} } });
    for (const providers of [[capable, other], [other, capable]]) {
      const entry = synthesizeCatalogEntry(thinking, astra, modern, undefined, providers);
      expect(entry.supported_reasoning_levels?.map(level => level.effort)).toEqual(['high', 'ultra']);
    }
  });

  test('does not invent wire efforts or Ultra for a none-only registry or an upstream with only local presets', () => {
    const none = { ...thinking, chat: { reasoning: { effort: { supported: ['none'], default: 'none' } } } };
    const entry = synthesizeCatalogEntry(none, astra, ultraCapabilities, undefined, [{ ...capable, chat: none.chat, unlistedReasoningEfforts: [] }]);
    expect(entry.supported_reasoning_levels?.map(level => level.effort)).toEqual(['none']);
    const localOnly = { ...capable, chat: {} };
    const only = synthesizeCatalogEntry({ ...thinking, chat: {} }, astra, modern, undefined, [localOnly]);
    expect(only.supported_reasoning_levels?.map(level => level.effort)).toEqual(['persistent']);
    expect(only.default_reasoning_level).toBeNull();
    const ultraOnly = synthesizeCatalogEntry({ ...thinking, chat: {} }, astra, modern, undefined, [{ ...localOnly, unlistedReasoningEfforts: [] }]);
    expect(ultraOnly.supported_reasoning_levels).toEqual([]);
    expect(ultraOnly.default_reasoning_level).toBeNull();
  });

  test('preserves an empty catalog with an explicit none default and never picks a local preset as a fallback', () => {
    const empty = synthesizeCatalogEntry(base, { ...bundledBase, supported_reasoning_levels: [], default_reasoning_level: 'none' });
    expect(empty.default_reasoning_level).toBe('none');
    const entry = synthesizeCatalogEntry(base, {
      ...bundledBase,
      supported_reasoning_levels: ['persistent', 'ultra', 'high'].map(effort => ({ effort, description: '' })),
    }, ultraCapabilities);
    expect(entry.default_reasoning_level).toBe('high');
  });

  test('keeps Codex presets and messages without mapping Ultra to Persistent', () => {
    const model_messages = { instructions_template: 'Base', persistent_instructions: 'Keep working', persistent_turn_budget: 42, extra: {} };
    const entry = synthesizeCatalogEntry(thinking, {
      ...astra,
      model_messages,
    }, modern, undefined, [capable, capable]);
    expect(entry.supported_reasoning_levels?.map(level => level.effort)).toEqual(['high', 'ultra', 'persistent']);
    expect(entry.default_reasoning_level).toBe('high');
    expect(entry.multi_agent_reasoning_effort).toBe('high');
    expect(entry.multi_agent_version).toBe('v2');
    expect(entry.model_messages).toEqual(model_messages);
  });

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

  test('does not advertise Codex audio on a translated route', () => {
    const entry = synthesizeCatalogEntry({ ...base, endpoints: { anthropicMessages: {} }, chat: { modalities: { input: ['text', 'audio'], output: ['text'] } } }, undefined, { audioInput: true });
    expect(entry.input_modalities).toEqual(['text']);
  });

  test('audio requires native Responses and audio input on every chat fallback', () => {
    const chat: NonNullable<UpstreamModel['chat']> = { modalities: { input: ['text', 'audio'], output: ['text'] } };
    const primary = stubUpstreamModel({ endpoints: { openaiResponses: {} }, chat });
    const listed = (fallback: UpstreamModel) => synthesizeCatalogEntry({ ...base, endpoints: primary.endpoints, chat }, undefined, { audioInput: true }, undefined, [primary, fallback]).input_modalities;
    expect(listed(primary)).toEqual(['text', 'audio']);
    expect(listed({ ...primary, endpoints: { anthropicMessages: {} } })).toEqual(['text']);
    expect(listed({ ...primary, chat: { modalities: { input: ['text'], output: ['text'] } } })).toEqual(['text']);
  });

  test('rejects original detail when one of several providers does not state it', () => {
    const draft: Partial<UpstreamModel> = {
      id: 'gpt-5.5',
      upstreamModelId: 'gpt-5.5',
      endpoints: { openaiResponses: {} },
    };
    const chat = { image_detail_original: true };
    const accepting = stubUpstreamModel({ ...draft, chat });
    const rejecting = stubUpstreamModel(draft);

    for (const chatUpstreamModels of [[accepting, rejecting], [rejecting, accepting]]) {
      const entry = synthesizeCatalogEntry({ ...base, chat }, bundledBase, {}, undefined, chatUpstreamModels);
      expect(entry.supports_image_detail_original).toBe(false);
    }
  });

  test.each(['max', 'xhigh'])('adds Ultra and maps it to the last thinking preset %s', effort => {
    const entry = synthesizeCatalogEntry({
      ...base,
      chat: { reasoning: { effort: { supported: ['low', effort, 'none'], default: 'low' } } },
    }, undefined, ultraCapabilities);
    expect(entry.supported_reasoning_levels).toEqual([
      { effort: 'low', description: '' },
      { effort, description: '' },
      { effort: 'none', description: '' },
      ultraCapabilities.ultraReasoningLevel,
    ]);
    expect(entry.multi_agent_version).toBe('v2');
    expect(entry.multi_agent_reasoning_effort).toBe(effort);
  });

  test.each([
    ['none-only models', 'none', ultraCapabilities],
    ['clients without confirmed Ultra support', 'xhigh', {}],
  ] as const)('preserves the advertised presets for %s', (_scenario, effort, capabilities) => {
    const entry = synthesizeCatalogEntry({
      ...base,
      chat: { reasoning: { effort: { supported: [effort], default: effort } } },
    }, undefined, capabilities);
    expect(entry.supported_reasoning_levels).toEqual([{ effort, description: '' }]);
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
      }, ultraCapabilities);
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
      }, ultraCapabilities);
      expect(entry.default_reasoning_level).toBe('high');
      expect(entry.multi_agent_reasoning_effort).toBe('vendor-specific');
      expect(entry.supported_reasoning_levels).toEqual(supportedReasoning);
    });

    test('adds Ultra from registry-overlaid presets while retaining a valid catalog mapping', () => {
      const entry = synthesizeCatalogEntry({
        ...base,
        chat: { reasoning: { effort: { supported: ['xhigh'], default: 'xhigh' } } },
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
});
