import { describe, expect, test } from 'vitest';

import {
  CHATGPT_ALPHA_SEARCH_PATH,
  CHATGPT_BACKEND_BASE,
} from '../../../../../src/constants.ts';
import type { ChatGPTActiveAccount } from '../../../../../src/pipelines/common/lib/codex-request.ts';
import { chatgptAlphaSearchPrepareRequestStage } from '../../../../../src/pipelines/search/alpha-search/stages/prepare-request.ts';
import { chatgptOpSpaces } from '../../../../../src/pipelines/space.ts';
import { getHeader, ok, required, type HttpHeaders } from '@floway-dev/pipeline';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
} from '@floway-dev/test-utils';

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

const requestSpec = {
  model: required,
  payload: required,
  'chatgpt.account': required,
  'outbound.http.headers': required,
} as const;

const childRequestSpec = {
  model: required,
  payload: required,
  'chatgpt.account': required,
  'outbound.http.url': required,
  'outbound.http.method': required,
  'outbound.http.headers': required,
  'outbound.http.body': required,
} as const;

const responseSpec = {
  'outbound.http.head': required,
} as const;

describe('chatgptAlphaSearchPrepareRequestStage', () => {
  test('prepares POST /codex/alpha/search with Codex headers and caller turn metadata', async () => {
    let observedUrl = '';
    let observedHeaders: HttpHeaders = [];
    let observedBody: unknown;

    await runStepStageContract({
      space: chatgptOpSpaces.alphaSearch,
      stage: chatgptAlphaSearchPrepareRequestStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec: responseSpec,
      request: {
        model,
        payload: { id: 'search-session', commands: { search_query: [{ q: 'Floway' }] } },
        'chatgpt.account': activeAccount,
        'outbound.http.headers': [['x-codex-turn-metadata', '{"turn_id":"turn-search"}']],
      },
      services: stubUpstreamServices(),
      next: async childReq => {
        observedUrl = childReq['outbound.http.url'];
        observedHeaders = childReq['outbound.http.headers'];
        observedBody = childReq['outbound.http.body'];
        return { 'outbound.http.head': ok({ status: 200, headers: [] }) };
      },
    });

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
