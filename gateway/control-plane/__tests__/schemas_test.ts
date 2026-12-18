import { describe, expect, test } from 'vitest';

import { createAliasBody, updateUpstreamBody } from '../src/schemas.ts';
import { testUpstreamRegistry } from './test-utils/app.ts';
import { validateCreateUpstreamBody } from '@floway-dev/upstream-control-plane';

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
    kind: 'chat' as const,
    endpoints: { openaiChatCompletions: {} },
  }],
};

describe('upstreamModelSchema chat', () => {
  test('rejects chat on non-chat kind', () => {
    const body = structuredClone(baseLocalManual);
    const model = body.manual_models[0] as Record<string, unknown>;
    model.kind = 'embedding';
    model.endpoints = { openaiEmbeddings: {} };
    model.chat = { modalities: { input: ['text'], output: ['text'] } };
    expect(validateCreateUpstreamBody(testUpstreamRegistry, body).ok).toBe(false);
  });

  test('accepts output modalities without text', () => {
    const body = structuredClone(baseLocalManual);
    (body.manual_models[0] as Record<string, unknown>).chat = {
      modalities: { input: ['text'], output: ['image'] },
    };
    expect(validateCreateUpstreamBody(testUpstreamRegistry, body).ok).toBe(true);
  });

  test.each([[['audio'], true], [[], false]] as const)('validates %j inputs identically for manual models and alias announcements', (input, expected) => {
    const chat = { modalities: { input, output: ['text'] } };
    const body = structuredClone(baseLocalManual);
    Object.assign(body.manual_models[0], { chat });
    expect(validateCreateUpstreamBody(testUpstreamRegistry, body).ok).toBe(expected);
    expect(createAliasBody.safeParse({
      name: 'a',
      kind: 'chat',
      selection: 'first-available',
      display_name: null,
      visible_in_models_list: true,
      targets: [{ target_model_id: 'm', rules: {} }],
      announced_metadata: { chat },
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

test('validateCreateUpstreamBody rejects unregistered kinds and missing required registration config fields', () => {
  const valid = {
    kind: 'custom' as const,
    name: 'Anonymous',
    hue: 210,
    config: {
      baseUrl: 'https://anonymous.example.com',
      apiKey: '',
      endpoints: {},
    },
  };
  expect(validateCreateUpstreamBody(testUpstreamRegistry, valid).ok).toBe(true);
  expect(validateCreateUpstreamBody(testUpstreamRegistry, { ...valid, config: { apiKey: '' } }).ok).toBe(false);
  expect(validateCreateUpstreamBody(testUpstreamRegistry, { ...valid, kind: 'unregistered' }).ok).toBe(false);
});

test('updateUpstreamBody validates open upstream kind slugs', () => {
  expect(updateUpstreamBody.safeParse({ kind: 'acme-ai' }).success).toBe(true);
  expect(updateUpstreamBody.safeParse({ kind: 'Bad_Kind' }).success).toBe(false);
});
