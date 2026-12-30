import { afterEach, describe, expect, test, vi } from 'vitest';

import { CHATGPT_CLI_VERSION, CHATGPT_ORIGINATOR, CHATGPT_USER_AGENT } from '../src/constants.ts';
import {
  chatgptPlanSupportsImages,
  chatgptRawToUpstreamModel,
  fetchChatGPTCatalog,
} from '../src/models.ts';
import { directFetcher } from '@floway-dev/http';
import { STUB_UPSTREAM_OPTIONS } from '@floway-dev/upstream/testing';

const okJson = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.restoreAllMocks());

describe('fetchChatGPTCatalog', () => {
  test('calls /codex/models with auth + identity headers, returns parsed catalog from {models: [...]}', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(okJson({
      models: [
        {
          slug: 'gpt-5.4', display_name: 'GPT-5.4', visibility: 'list', context_window: 272000, max_context_window: 1000000,
          input_modalities: ['text', 'image'],
          supported_reasoning_levels: [{ effort: 'low', description: 'Fast' }, { effort: 'high', description: 'Thorough' }],
          default_reasoning_level: 'high',
        },
        { slug: 'gpt-5.4-mini', display_name: 'GPT-5.4-Mini', visibility: 'list', context_window: 272000, max_context_window: 272000 },
        { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide', context_window: 272000, max_context_window: 1000000 },
      ],
    }));
    const catalog = await fetchChatGPTCatalog({ accessToken: 'at', accountId: 'acc', fetcher: directFetcher });
    expect(catalog[0]).toEqual({
      id: 'gpt-5.4', display_name: 'GPT-5.4', context_window: 272000, max_context_window: 1000000,
      input_modalities: ['text', 'image'], reasoning_efforts: ['low', 'high'], default_reasoning_effort: 'high',
    });
    expect(catalog[2]).toEqual({ id: 'codex-auto-review', display_name: 'Codex Auto Review', context_window: 272000, max_context_window: 1000000 });
    const [url, init] = spy.mock.calls[0];
    expect(url).toBe(`https://chatgpt.com/backend-api/codex/models?client_version=${CHATGPT_CLI_VERSION}`);
    const headers = new Headers((init as RequestInit | undefined)?.headers);
    expect(headers.get('authorization')).toBe('Bearer at');
    expect(headers.get('chatgpt-account-id')).toBe('acc');
    expect(headers.get('originator')).toBe(CHATGPT_ORIGINATOR);
    expect(headers.get('user-agent')).toBe(CHATGPT_USER_AGENT);
  });

  test('preserves the upstream response when catalog fetch fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"error":"unauthorized"}', { status: 401, headers: { 'retry-after': '30' } }));
    await expect(fetchChatGPTCatalog({ accessToken: 'at', accountId: 'acc', fetcher: directFetcher })).rejects.toMatchObject({
      displayResponse: { status: 401, headers: [['content-type', 'text/plain;charset=UTF-8'], ['retry-after', '30']], body: '{\n  "error": "unauthorized"\n}' },
    });
  });

  test('falls back to context_window in limits when max_context_window is omitted or null', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okJson({
      models: [{ slug: 'future-model', display_name: 'Future', context_window: 272000, max_context_window: null }],
    }));
    const [raw] = await fetchChatGPTCatalog({ accessToken: 'at', accountId: null, fetcher: directFetcher });
    const model = chatgptRawToUpstreamModel(raw!, STUB_UPSTREAM_OPTIONS);
    expect(model.limits).toEqual({ max_context_window_tokens: 272000 });
    expect(model.upstreamData).toEqual({ useResponsesLite: false });
  });

  test('keeps new upstream modalities without rejecting other catalog entries or advertising unsupported input', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okJson({
      models: [
        { slug: 'gpt-x', display_name: 'GPT-X', context_window: 1, input_modalities: ['text', 'video', 'image', 'video', 'audio'] },
        { slug: 'gpt-old', display_name: 'GPT-Old', context_window: 1, input_modalities: ['text'] },
        { slug: 'gpt-audio', display_name: 'GPT-Audio', context_window: 1, input_modalities: ['audio'] },
        { slug: 'future', display_name: 'Future', context_window: 1, input_modalities: ['video'] },
      ],
    }));
    const catalog = await fetchChatGPTCatalog({ accessToken: 'at', accountId: 'acc', fetcher: directFetcher });
    expect(catalog).toHaveLength(4);
    expect(catalog[0].input_modalities).toEqual(['text', 'video', 'image', 'audio']);
    const models = catalog.map(raw => chatgptRawToUpstreamModel(raw, STUB_UPSTREAM_OPTIONS));
    expect(models[0].generation?.modalities).toEqual({ input: ['text', 'image', 'audio'], output: ['text'] });
    expect(models[1].generation?.modalities).toEqual({ input: ['text'], output: ['text'] });
    expect(models[2].generation?.modalities).toEqual({ input: ['audio'], output: ['text'] });
    expect(models[3].generation?.modalities).toEqual({ input: [], output: ['text'] });
  });

  test.each([null, 'text', [null], [1], [true], [{}], ['']])('rejects malformed input_modalities %j', async input_modalities => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(okJson({
      models: [{ slug: 'gpt-x', display_name: 'GPT-X', context_window: 1, input_modalities }],
    }));
    await expect(fetchChatGPTCatalog({ accessToken: 'at', accountId: 'acc', fetcher: directFetcher })).rejects.toThrow();
  });
});

describe('chatgptRawToUpstreamModel', () => {
  const noFlags = STUB_UPSTREAM_OPTIONS;

  test('exposes max_context_window when present and keeps upstreamData scoped to Responses Lite', () => {
    const m = chatgptRawToUpstreamModel({ id: 'gpt-5.4', display_name: 'GPT-5.4', context_window: 272000, max_context_window: 872000 }, noFlags);
    expect(m.endpoints).toEqual({ openaiResponses: {} });
    expect(m.kind).toBe('generation');
    expect(m.limits.max_context_window_tokens).toBe(872000);
    expect(m.upstreamData).toEqual({ useResponsesLite: false });
  });

  test('rejects a default exceeding the declared maximum', () => {
    expect(() => chatgptRawToUpstreamModel({ id: 'future-model', display_name: 'Future', context_window: 872000, max_context_window: 272000 }, noFlags))
      .toThrow();
  });

  test('populates generation and prefers medium as the derived default when raw advertises modalities and reasoning', () => {
    const m = chatgptRawToUpstreamModel({
      id: 'gpt-5.5',
      display_name: 'GPT-5.5',
      context_window: 272000,
      input_modalities: ['text', 'image'],
      reasoning_efforts: ['low', 'medium', 'high', 'xhigh'],
    }, noFlags);
    expect(m.generation).toEqual({
      modalities: { input: ['text', 'image'], output: ['text'] },
      image_detail_original: false,
      reasoning: { effort: { supported: ['low', 'medium', 'high', 'xhigh'], default: 'medium' } },
    });
  });

  test('separates Codex presets from wire efforts and repairs filtered defaults', () => {
    const raw = {
      id: 'gpt-6.3-astra', display_name: 'Astra', context_window: 272000,
      reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
      default_reasoning_effort: 'persistent',
    };
    const model = chatgptRawToUpstreamModel(raw, noFlags);
    expect(model.generation?.reasoning?.effort).toEqual({ supported: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' });
    expect(model.upstreamData).toEqual({ useResponsesLite: false, supportsDisabledReasoning: true });
    const future = chatgptRawToUpstreamModel({ ...raw, reasoning_efforts: ['persistent', 'future'] }, noFlags);
    expect(future.generation?.reasoning?.effort).toEqual({ supported: ['future'], default: 'future' });
    const clientOnly = chatgptRawToUpstreamModel({ ...raw, reasoning_efforts: ['persistent'] }, noFlags);
    expect(clientOnly.generation?.reasoning).toBeUndefined();
    expect(clientOnly.upstreamData).toHaveProperty('supportsDisabledReasoning', true);
    const ultra = chatgptRawToUpstreamModel({ ...raw, reasoning_efforts: ['high', 'ultra'], default_reasoning_effort: 'ultra' }, noFlags);
    expect(ultra.generation?.reasoning?.effort).toEqual({ supported: ['high'], default: 'high' });
    expect(ultra.upstreamData).toHaveProperty('supportsDisabledReasoning', false);
    const onlyUltra = chatgptRawToUpstreamModel({ ...raw, reasoning_efforts: ['ultra'], default_reasoning_effort: 'ultra' }, noFlags);
    expect(onlyUltra.generation?.reasoning).toBeUndefined();
    expect(onlyUltra.upstreamData).toHaveProperty('supportsDisabledReasoning', false);
    const disableable = chatgptRawToUpstreamModel({ ...raw, reasoning_efforts: ['none', 'low', 'medium', 'high'], default_reasoning_effort: 'none' }, noFlags);
    expect(disableable.generation?.reasoning).toEqual({
      effort: { supported: ['low', 'medium', 'high'], default: 'medium' },
      can_disable: true,
    });
    expect(disableable.upstreamData).toEqual({ useResponsesLite: false });
    const onlyNone = chatgptRawToUpstreamModel({ ...raw, reasoning_efforts: ['none'], default_reasoning_effort: 'none' }, noFlags);
    expect(onlyNone.generation?.reasoning).toBeUndefined();
    expect(onlyNone.upstreamData).toHaveProperty('supportsDisabledReasoning', false);
  });

  test('throws when default_reasoning_effort is not in reasoning_efforts', () => {
    expect(() => chatgptRawToUpstreamModel({
      id: 'gpt-5.5',
      display_name: 'GPT-5.5',
      context_window: 272000,
      reasoning_efforts: ['low', 'medium'],
      default_reasoning_effort: 'high',
    }, noFlags)).toThrow();
  });
});

describe('ChatGPT image capability', () => {
  test.each([
    [' FREE ', false],
    [undefined, true],
  ])('plan %j image eligibility is %s', (planType, expected) => {
    expect(chatgptPlanSupportsImages(planType)).toBe(expected);
  });
});
