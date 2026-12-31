import { describe, expect, test } from 'vitest';

import { clientSettingsOverridesBody, createAliasBody, updateUpstreamBody, webSearchConfigSchema } from '../src/schemas.ts';
import { testUpstreamRegistry } from './test-utils/app.ts';
import { validateCreateUpstreamBody } from '@floway-dev/upstream-control-plane';

test('settings validation reports the individual fields that need correction', () => {
  const search = webSearchConfigSchema.safeParse({
    backend: 'disabled',
    tavily: { apiKey: '' },
    microsoftWebIq: { apiKey: '' },
    jina: { apiKey: '' },
    passthroughOpenAiSearch: { enabled: true, upstreamId: ' ', model: '' },
  });
  expect(search.error?.issues).toMatchObject([
    { path: ['passthroughOpenAiSearch', 'upstreamId'], message: 'Select an upstream' },
    { path: ['passthroughOpenAiSearch', 'model'], message: 'Select a model' },
  ]);
  const settings = clientSettingsOverridesBody.safeParse({ codexAutoApprovalModels: ['ok', '['] });
  expect(settings.error?.issues[0].path).toEqual(['codexAutoApprovalModels', 1]);
});

const baseLocalManual = {
  kind: 'azure' as const,
  name: 'local-manual',
  hue: 210,
  config: {
    baseUrl: 'https://a.example.com',
    apiKey: 'k',
  },
  manual_models: [{
    upstreamModelId: 'm',
    kind: 'generation' as const,
    endpoints: { openaiChatCompletions: {} },
  }],
};

describe('upstreamModelSchema generation', () => {
  test('rejects generation on non-generation kind', () => {
    const body = structuredClone(baseLocalManual);
    const model = body.manual_models[0] as Record<string, unknown>;
    model.kind = 'embedding';
    model.endpoints = { openaiEmbeddings: {} };
    model.generation = { modalities: { input: ['text'], output: ['text'] } };
    expect(validateCreateUpstreamBody(testUpstreamRegistry, body).ok).toBe(false);
  });

  test('accepts output modalities without text', () => {
    const body = structuredClone(baseLocalManual);
    (body.manual_models[0] as Record<string, unknown>).generation = {
      modalities: { input: ['text'], output: ['image'] },
    };
    expect(validateCreateUpstreamBody(testUpstreamRegistry, body).ok).toBe(true);
  });

  test('enforces output modality constraints for OpenAI image endpoints', () => {
    const missingImage = structuredClone(baseLocalManual);
    Object.assign(missingImage.manual_models[0], {
      endpoints: { openaiChatCompletions: {}, openaiImagesGenerations: {} },
      generation: { modalities: { input: ['text'], output: ['text'] } },
    });
    expect(validateCreateUpstreamBody(testUpstreamRegistry, missingImage).ok).toBe(false);

    const imageOnlyWithText = structuredClone(baseLocalManual);
    Object.assign(imageOnlyWithText.manual_models[0], {
      endpoints: { openaiImagesGenerations: {} },
      generation: { modalities: { input: ['text'], output: ['text', 'image'] } },
    });
    expect(validateCreateUpstreamBody(testUpstreamRegistry, imageOnlyWithText).ok).toBe(false);

    const validImageOnly = structuredClone(baseLocalManual);
    Object.assign(validImageOnly.manual_models[0], {
      endpoints: { openaiImagesGenerations: {} },
      generation: { modalities: { input: ['text', 'image'], output: ['image'] } },
    });
    expect(validateCreateUpstreamBody(testUpstreamRegistry, validImageOnly).ok).toBe(true);
  });

  test.each([[['audio'], true], [[], false]] as const)('validates %j inputs identically for manual models and alias announcements', (input, expected) => {
    const generation = { modalities: { input, output: ['text'] } };
    const body = structuredClone(baseLocalManual);
    Object.assign(body.manual_models[0], { generation });
    expect(validateCreateUpstreamBody(testUpstreamRegistry, body).ok).toBe(expected);
    expect(createAliasBody.safeParse({
      name: 'a',
      kind: 'generation',
      selection: 'first-available',
      display_name: null,
      visible_in_models_list: true,
      targets: [{ target_model_id: 'm', rules: {} }],
      announced_metadata: { generation },
    }).success).toBe(expected);
  });
});

test('upstream creation leaves omitted upstream and model flag overrides absent', () => {
  expect(validateCreateUpstreamBody(testUpstreamRegistry, baseLocalManual)).toStrictEqual({
    ok: true,
    data: baseLocalManual,
  });
});

describe('upstreamModelSchema rerank', () => {
  const hybridRerank = () => ({
    kind: 'custom' as const,
    name: 'rerank',
    hue: 210,
    config: {
      baseUrl: 'https://rerank.example.com',
      apiKey: 'key',
      endpoints: {},
    },
    manual_models: [{
      upstreamModelId: 'reranker',
      kind: 'rerank' as const,
      endpoints: { rerank: {} },
      rerankTarget: { protocol: 'cohere-v2' as const },
    }],
  });

  test('derives rerank from its sole endpoint before validating the target', () => {
    const body = hybridRerank();
    delete (body.manual_models[0] as Partial<typeof body.manual_models[0]>).kind;
    expect(validateCreateUpstreamBody(testUpstreamRegistry, body).ok).toBe(true);
  });
});

describe('upstreamModelSchema decision', () => {
  const model = {
    upstreamModelId: 'decider',
    kind: 'decision' as const,
    endpoints: { decision: {} },
  };

  test.each([
    { protocol: 'typesafe-systemone' },
    { protocol: 'typesafe-systemone', path: '/v1/systemone' },
    { protocol: 'openai-decisions' },
    { protocol: 'gemini-decisions' },
  ] as const)('preserves decisionTarget %j on create and update', decisionTarget => {
    const manual_models = [{ ...model, decisionTarget }];
    const body = {
      kind: 'custom' as const,
      name: 'decision',
      hue: 210,
      config: {
        baseUrl: 'https://decision.example.com',
        apiKey: 'key',
        endpoints: {},
        ingressHeadersRules: [],
      },
      manual_models,
    };
    expect(validateCreateUpstreamBody(testUpstreamRegistry, body)).toMatchObject({
      ok: true,
      data: { manual_models },
    });
    expect(updateUpstreamBody.parse({ manual_models })).toStrictEqual({ manual_models });
  });

  test('rejects an unsupported decision protocol', () => {
    expect(updateUpstreamBody.safeParse({
      manual_models: [{ ...model, decisionTarget: { protocol: 'unknown' } }],
    }).success).toBe(false);
  });

  test('rejects decisionTarget on a non-decision model', () => {
    expect(updateUpstreamBody.safeParse({
      manual_models: [{
        ...model,
        kind: 'generation',
        endpoints: { openaiChatCompletions: {} },
        decisionTarget: { protocol: 'typesafe-systemone' },
      }],
    }).success).toBe(false);
  });

  test('permits provider-derived decision targets to be omitted', () => {
    expect(updateUpstreamBody.parse({ manual_models: [model] })).toStrictEqual({
      manual_models: [model],
    });
  });
});

test('updateUpstreamBody validates open upstream kind slugs', () => {
  expect(updateUpstreamBody.safeParse({ kind: 'acme-ai' }).success).toBe(true);
  expect(updateUpstreamBody.safeParse({ kind: 'Bad_Kind' }).success).toBe(false);
});
