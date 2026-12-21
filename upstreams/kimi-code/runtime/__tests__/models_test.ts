import { afterEach, expect, test, vi } from 'vitest';

import { kimiCodeUpstreamRegistration } from '../src/registration.ts';
import { config, rawModel, record, speedCatalog } from './fixtures.ts';
import { priceRequest } from '@floway-dev/pricing';
import { testFetcher, withMockedFetch } from '@floway-dev/test-utils';
import { UpstreamModelsUnavailableError } from '@floway-dev/upstream';
import { stubUpstreamRuntimeRepo } from '@floway-dev/upstream/testing';

afterEach(() => { vi.restoreAllMocks(); });

test('the live catalog owns model capabilities, context and reasoning effort', async () => {
  await withMockedFetch(request => {
    expect(request.url).toBe('https://api.kimi.com/coding/v1/models');
    expect(request.headers.get('authorization')).toBe(`Bearer ${config.apiKey}`);
    return Response.json({
      data: [
        rawModel(),
        rawModel({ id: 'optional-thinking', supports_thinking_type: 'enabled', supports_image_in: false, think_efforts: undefined }),
        rawModel({ id: 'toggleable-effort', supports_thinking_type: 'enabled' }),
        rawModel({ id: 'no-reasoning', supports_reasoning: false }),
      ],
    });
  }, async () => {
    const models = await kimiCodeUpstreamRegistration.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() });
    expect(models).toHaveLength(4);
    expect(models[0]).toMatchObject({
      id: 'kimi-arbitrary-model', display_name: 'Kimi A catalog model', upstreamModelId: 'arbitrary-model', kind: 'generation',
      limits: { max_context_window_tokens: 1_048_576 },
      endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {} },
      generation: { modalities: { input: ['text', 'image'], output: ['text'] }, reasoning: { effort: { supported: ['low', 'high', 'max'], default: 'high' } } },
    });
    expect(models[0].options.openaiChatCompletionsCustomTools).toBe('shim');
    expect(models[0].options.openaiResponsesAgentMessages).toBe('shim');
    expect(models[0].options.openaiResponsesCustomTools).toBe('shim');
    expect(models[1].generation?.reasoning).toBeUndefined();
    expect(models[1].generation?.modalities?.input).toEqual(['text']);
    expect(models[2].generation?.reasoning).toEqual({ effort: { supported: ['low', 'high', 'max'], default: 'high' }, can_disable: true });
    expect(models[3].generation?.reasoning).toBeUndefined();
  });
});

test('catalog failures preserve their HTTP evidence and do not synthesize models', async () => {
  await withMockedFetch(() => new Response('invalid key', { status: 401, headers: { 'x-upstream': 'kimi' } }), async () => {
    try {
      await kimiCodeUpstreamRegistration.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() });
      throw new Error('Expected catalog failure');
    } catch (error) {
      expect(error).toBeInstanceOf(UpstreamModelsUnavailableError);
      expect((error as UpstreamModelsUnavailableError).httpResponse).toMatchObject({ status: 401, body: 'invalid key' });
    }
  });
});

test('overseas region uses the overseas coding service and operator option overrides', async () => {
  const rec = record({ config: { ...config, region: 'overseas' }, optionOverrides: { openaiResponsesAgentMessages: 'native' } });
  await withMockedFetch(request => {
    expect(request.url).toBe('https://api.kimi.ai/coding/v1/models');
    return Response.json({ data: [rawModel()] });
  }, async () => expect((await kimiCodeUpstreamRegistration.getModels(rec, { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() }))[0].options.openaiResponsesAgentMessages).toBe('native'));
});

test.each([false, true])('the published catalog labels grouped families while preserving raw identities (reversed: %s)', async reversed => {
  const expected = [
    ['kimi-for-coding', 'Kimi K2.8 Preview', 'kimi-k2.8-preview'],
    ['kimi-for-coding-highspeed', 'Kimi K2.7 Code', 'kimi-k2.7-code'],
    ['k3', 'Kimi K3', 'kimi-k3'],
    ['k3.1-pro', 'Kimi K3.1 Pro', 'kimi-k3.1-pro'],
  ];
  const catalog = speedCatalog();
  await withMockedFetch(() => Response.json({ data: reversed ? catalog.toReversed() : catalog }), async () => {
    const models = await kimiCodeUpstreamRegistration.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() });
    expect(models).toHaveLength(expected.length);
    expect(models.map(model => [model.upstreamModelId, model.display_name, model.id])).toEqual(expect.arrayContaining(expected));
    expect(models.map(model => model.upstreamData)).toEqual(expect.arrayContaining([{ standardModelId: 'kimi-for-coding' }, { fastModelId: 'kimi-for-coding-highspeed' }, { standardModelId: 'k3' }, { standardModelId: 'k3.1-pro', fastModelId: 'k3.1-pro-highspeed' }]));
    expect(models.some(model => model.id === 'kimi-for-coding')).toBe(false);
    expect(priceRequest(models.find(model => model.id === 'kimi-k2.8-preview')!.pricing!, { serviceTier: 'priority' }).rates?.input_tokens).toBe('0.0000019');
    expect(models.find(model => model.id === 'kimi-k3-256k')).toBeUndefined();
    expect(priceRequest(models.find(model => model.id === 'kimi-k3')!.pricing!, {}).rates?.input_tokens).toBe('0.000003');
    expect(priceRequest(models.find(model => model.id === 'kimi-k3')!.pricing!, { serviceTier: 'priority' }).rates?.output_tokens).toBe('0.00003');
    expect(priceRequest(models.find(model => model.id === 'kimi-k3.1-pro')!.pricing!, { serviceTier: 'priority' }).rates?.output_tokens).toBe('0.00002');
    expect(priceRequest(models.find(model => model.id === 'kimi-k2.7-code')!.pricing!, { serviceTier: 'fast' }).rates?.input_tokens).toBe('0.0000019');
  });
});

test('a same-version lane inherits its base presentation and intersects context and modalities regardless of catalog order', async () => {
  await withMockedFetch(() => Response.json({
    data: [
      rawModel({ id: 'kimi-for-coding-highspeed', display_name: 'K9.9 Code Highspeed', context_length: 262_144, supports_image_in: false }),
      rawModel({ id: 'kimi-for-coding', display_name: 'K9.9 Code' }),
    ],
  }), async () => {
    const models = await kimiCodeUpstreamRegistration.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() });
    expect(models).toHaveLength(1);
    expect(models[0]).toMatchObject({
      id: 'kimi-k9.9-code', display_name: 'Kimi K9.9 Code', upstreamModelId: 'kimi-for-coding',
      upstreamData: { standardModelId: 'kimi-for-coding', fastModelId: 'kimi-for-coding-highspeed' },
      limits: { max_context_window_tokens: 262_144 }, generation: { modalities: { input: ['text'], output: ['text'] } },
    });
  });
});

test('an unparseable coding alias is skipped without hiding other catalog rows', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await withMockedFetch(() => Response.json({ data: [rawModel({ id: 'kimi-for-coding', display_name: 'a name with no version' }), rawModel({ id: 'unrelated', display_name: 'another name without a version' })] }), async () => {
    const models = await kimiCodeUpstreamRegistration.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() });
    expect(models.map(model => [model.id, model.upstreamModelId])).toEqual([['kimi-unrelated', 'unrelated']]);
  });
});

test('unrecognized identity cannot merge conflicting raw rows into one public family', async () => {
  await withMockedFetch(() => Response.json({ data: [rawModel({ id: 'unknown', display_name: 'Unknown' }), rawModel({ id: 'unknown-highspeed', display_name: 'Unknown Highspeed' })] }), async () => {
    await expect(kimiCodeUpstreamRegistration.getModels(record(), { fetcher: testFetcher, repo: stubUpstreamRuntimeRepo() })).rejects.toMatchObject({ name: 'UpstreamModelsUnavailableError', cause: new TypeError('Kimi Code catalog contains conflicting model families: kimi-unknown') });
  });
});
