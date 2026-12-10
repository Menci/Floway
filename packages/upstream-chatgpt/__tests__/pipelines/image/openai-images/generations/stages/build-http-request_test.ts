import { describe, expect, test } from 'vitest';

import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_IMAGES_GENERATIONS_PATH,
  CHATGPT_ORIGINATOR,
} from '../../../../../../src/constants.ts';
import {
  chatgptOpenAIImagesGenerationsBuildHttpRequestStage,
} from '../../../../../../src/pipelines/image/openai-images/generations/stages/build-http-request.ts';
import {
  compose,
  defineTerminal,
  getHeader,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  toUpstreamSnapshot,
  upstreamBaseSpace,
  type UpstreamRecord,
} from '@floway-dev/upstream';

const imageModel = stubUpstreamModel({
  id: 'gpt-image-2',
  upstreamModelId: 'gpt-image-2',
  kind: 'image',
  endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
});

const upstreamSnapshot = toUpstreamSnapshot({
  id: 'up_chatgpt_img',
  kind: 'chatgpt',
  name: 'ChatGPT Image',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  config: { accounts: [{ email: 'a@b.com', chatgptAccountId: 'acc', chatgptUserId: 'usr', planType: 'plus' }] },
  state: { accounts: [] },
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  version: 1,
} as UpstreamRecord & { version: number });

describe('chatgptOpenAIImagesGenerationsBuildHttpRequestStage', () => {
  test('honors allowed originator and x-codex-image-turn-id headers and builds JSON body', async () => {
    expect(chatgptOpenAIImagesGenerationsBuildHttpRequestStage.name).toBe('chatgpt:openai-images-generations:build-http-request');

    let observedUrl = '';
    let observedHeaders: HttpHeaders = [];
    let observedBody: HttpRequestBody | undefined;

    const pipeline = compose({
      name: 'test:chatgpt-images-generations-build-http-request',
      spaces: [upstreamBaseSpace, protocolOpSpaces.openaiImagesGenerations],
      request: {
        upstream: required,
        model: required,
        payload: required,
        'outbound.http.headers': required,
      },
      response: {},
      stages: [
        chatgptOpenAIImagesGenerationsBuildHttpRequestStage,
        defineTerminal({
          name: 'test:capture',
          request: {
            'outbound.http.url': required<string>(),
            'outbound.http.headers': required<HttpHeaders>(),
            'outbound.http.body': required<HttpRequestBody>(),
          },
          response: {},
          execute: async req => {
            observedUrl = req['outbound.http.url'];
            observedHeaders = req['outbound.http.headers'];
            observedBody = req['outbound.http.body'];
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
        upstream: upstreamSnapshot,
        model: imageModel,
        payload: { prompt: 'orange circle' },
        'outbound.http.headers': [
          ['originator', 'chatgpt_cca'],
          ['x-codex-image-turn-id', 'img-turn-42'],
        ],
      },
      stubUpstreamServices(),
    );

    expect(observedUrl).toBe(`${CHATGPT_BACKEND_BASE}${CHATGPT_OPENAI_IMAGES_GENERATIONS_PATH}`);
    expect(getHeader(observedHeaders, 'originator')).toBe('chatgpt_cca');
    expect(getHeader(observedHeaders, 'x-codex-image-turn-id')).toBe('img-turn-42');
    expect(observedBody).toEqual({
      kind: 'json',
      value: { prompt: 'orange circle', model: 'gpt-image-2' },
    });

    await runPipeline(
      pipeline,
      {
        upstream: upstreamSnapshot,
        model: imageModel,
        payload: { prompt: 'blue square' },
        'outbound.http.headers': [],
      },
      stubUpstreamServices(),
    );
    expect(getHeader(observedHeaders, 'originator')).toBe(CHATGPT_ORIGINATOR);
    expect(getHeader(observedHeaders, 'x-codex-image-turn-id')).toBeTruthy();
  });
});
