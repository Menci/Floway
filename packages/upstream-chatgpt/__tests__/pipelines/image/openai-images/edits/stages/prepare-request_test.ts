import { describe, expect, test } from 'vitest';

import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_IMAGES_EDITS_PATH,
} from '../../../../../../src/constants.ts';
import {
  chatgptOpenAIImagesEditsPrepareRequestStage,
} from '../../../../../../src/pipelines/image/openai-images/edits/stages/prepare-request.ts';
import { getHeader, ok, required, type HttpHeaders } from '@floway-dev/pipeline';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
} from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  upstreamOpSpaces,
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

const requestSpec = {
  upstream: required,
  model: required,
  payload: required,
  'outbound.http.headers': required,
} as const;

const childRequestSpec = {
  upstream: required,
  model: required,
  payload: required,
  'outbound.http.url': required,
  'outbound.http.method': required,
  'outbound.http.headers': required,
  'outbound.http.body': required,
} as const;

const responseSpec = {
  'outbound.http.head': required,
} as const;

describe('chatgptOpenAIImagesEditsPrepareRequestStage', () => {
  test('serializes uploads as JSON data URLs and honors image wire headers', async () => {
    let observedUrl = '';
    let observedHeaders: HttpHeaders = [];
    let observedBody: unknown;

    await runStepStageContract({
      space: upstreamOpSpaces.openaiImagesEdits,
      stage: chatgptOpenAIImagesEditsPrepareRequestStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec: responseSpec,
      request: {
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
      services: stubUpstreamServices(),
      next: async childReq => {
        observedUrl = childReq['outbound.http.url'];
        observedHeaders = childReq['outbound.http.headers'];
        observedBody = childReq['outbound.http.body'];
        return { 'outbound.http.head': ok({ status: 200, headers: [] }) };
      },
    });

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
