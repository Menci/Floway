import { describe, expect, test } from 'vitest';

import {
  CHATGPT_ALPHA_SEARCH_PATH,
  CHATGPT_BACKEND_BASE,
} from '../../../../../src/constants.ts';
import type { ChatGPTActiveAccount } from '../../../../../src/pipelines/common/lib/codex-request.ts';
import { chatgptAlphaSearchBuildHttpRequestStage } from '../../../../../src/pipelines/search/alpha-search/stages/build-http-request.ts';
import { chatgptAccountSpace } from '../../../../../src/pipelines/space.ts';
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
import { protocolOpSpaces, upstreamBaseSpace } from '@floway-dev/upstream';

const activeAccount: ChatGPTActiveAccount = {
  identity: { email: 'a@b.com', chatgptAccountId: 'acc', chatgptUserId: 'usr', planType: 'plus' },
  account: {
    chatgptAccountId: 'acc',
    refresh_token: 'rt_v1',
    state: 'active',
    state_updated_at: '2026-01-01T00:00:00Z',
    openaiDeviceId: '11111111-2222-4333-8444-555555555555',
    accessToken: null,
    quotaSnapshot: null,
  },
};

const model = stubUpstreamModel({
  id: 'gpt-5.4',
  upstreamModelId: 'different-catalog-id',
  endpoints: { openaiResponses: {} },
});

describe('chatgptAlphaSearchBuildHttpRequestStage', () => {
  test('builds POST /codex/alpha/search with Codex headers and caller turn metadata', async () => {
    expect(chatgptAlphaSearchBuildHttpRequestStage.name).toBe('chatgpt:alpha-search:build-http-request');

    let observedUrl = '';
    let observedHeaders: HttpHeaders = [];
    let observedBody: HttpRequestBody | undefined;

    const pipeline = compose({
      name: 'test:chatgpt-alpha-search-build-http-request',
      spaces: [upstreamBaseSpace, protocolOpSpaces.alphaSearch, chatgptAccountSpace],
      request: {
        model: required,
        payload: required,
        'chatgpt.account': required,
        'outbound.http.headers': required,
      },
      response: {},
      stages: [
        chatgptAlphaSearchBuildHttpRequestStage,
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
        model,
        payload: { id: 'search-session', commands: { search_query: [{ q: 'Floway' }] } },
        'chatgpt.account': activeAccount,
        'outbound.http.headers': [['x-codex-turn-metadata', '{"turn_id":"turn-search"}']],
      },
      stubUpstreamServices(),
    );

    expect(observedUrl).toBe(`${CHATGPT_BACKEND_BASE}${CHATGPT_ALPHA_SEARCH_PATH}`);
    expect(getHeader(observedHeaders, 'session-id')).toBe('search-session');
    expect(getHeader(observedHeaders, 'x-codex-turn-metadata')).toBe('{"turn_id":"turn-search"}');
    expect(observedBody).toEqual({
      kind: 'json',
      value: {
        id: 'search-session',
        model: 'gpt-5.4',
        commands: { search_query: [{ q: 'Floway' }] },
      },
    });
  });
});
