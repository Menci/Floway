import { describe, expect, test } from 'vitest';

import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_IMAGES_EDITS_PATH,
} from '../../../../../../src/constants.ts';
import {
  chatgptOpenAIImagesEditsBuildHttpRequestStage,
} from '../../../../../../src/pipelines/image/openai-images/edits/stages/build-http-request.ts';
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
  id: 'up_chatgpt_img_edit',
  kind: 'chatgpt',
  name: 'ChatGPT Image Edit',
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

describe('chatgptOpenAIImagesEditsBuildHttpRequestStage', () => {
  test('serializes uploads as JSON data URLs and honors image wire headers', async () => {
    expect(chatgptOpenAIImagesEditsBuildHttpRequestStage.name).toBe('chatgpt:openai-images-edits:build-http-request');

    let observedUrl = '';
    let observedHeaders: HttpHeaders = [];
    let observedBody: HttpRequestBody | undefined;

    const pipeline = compose({
      name: 'test:chatgpt-images-edits-build-http-request',
      spaces: [upstreamBaseSpace, protocolOpSpaces.openaiImagesEdits],
      request: {
        upstream: required,
        model: required,
        payload: required,
        'outbound.http.headers': required,
      },
      response: {},
      stages: [
        chatgptOpenAIImagesEditsBuildHttpRequestStage,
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
        payload: {
          images: [{
            type: 'upload',
            file: {
              name: 'image.png',
              mediaType: 'image/png',
              bytes: new TextEncoder().encode('image'),
            },
          }],
          parameters: { prompt: 'make it blue' },
        },
        'outbound.http.headers': [
          ['originator', 'chatgpt_cca'],
          ['x-codex-image-turn-id', 'edit-turn-7'],
        ],
      },
      stubUpstreamServices(),
    );

    expect(observedUrl).toBe(`${CHATGPT_BACKEND_BASE}${CHATGPT_OPENAI_IMAGES_EDITS_PATH}`);
    expect(getHeader(observedHeaders, 'originator')).toBe('chatgpt_cca');
    expect(getHeader(observedHeaders, 'x-codex-image-turn-id')).toBe('edit-turn-7');
    expect(observedBody).toEqual({
      kind: 'json',
      value: {
        prompt: 'make it blue',
        images: [{ image_url: 'data:image/png;base64,aW1hZ2U=' }],
        model: 'gpt-image-2',
      },
    });
  });
});
