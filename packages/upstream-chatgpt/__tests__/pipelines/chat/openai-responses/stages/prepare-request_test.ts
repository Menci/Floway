import { describe, expect, test } from 'vitest';

import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_RESPONSES_PATH,
  CHATGPT_RESPONSES_LITE_HEADER,
} from '../../../../../src/constants.ts';
import { chatgptOpenAIResponsesPrepareRequestStage } from '../../../../../src/pipelines/chat/openai-responses/stages/prepare-request.ts';
import type { ChatGPTActiveAccount } from '../../../../../src/pipelines/common/lib/codex-request.ts';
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

const liteModel = stubUpstreamModel({
  id: 'gpt-5.4-lite',
  upstreamModelId: 'gpt-5.4-lite',
  endpoints: { openaiResponses: {} },
  upstreamData: { useResponsesLite: true },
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

describe('chatgptOpenAIResponsesPrepareRequestStage', () => {
  test('projects filtered hint headers into canonical Codex headers and JSON body', async () => {
    let observedUrl = '';
    let observedMethod = '';
    let observedHeaders: HttpHeaders = [];
    let observedBody: unknown;

    await runStepStageContract({
      space: chatgptOpSpaces.openaiResponses,
      stage: chatgptOpenAIResponsesPrepareRequestStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec: responseSpec,
      request: {
        model: liteModel,
        payload: {
          input: [{ type: 'message', role: 'user', content: 'hi' }],
          instructions: 'Base',
          stream: true,
        },
        'chatgpt.account': activeAccount,
        'outbound.http.headers': [
          ['session_id', 'sess-under'],
          ['x-client-request-id', 'req-1'],
        ],
      },
      services: stubUpstreamServices(),
      next: async childReq => {
        observedUrl = childReq['outbound.http.url'];
        observedMethod = childReq['outbound.http.method'];
        observedHeaders = childReq['outbound.http.headers'];
        observedBody = childReq['outbound.http.body'];
        return { 'outbound.http.head': ok({ status: 200, headers: [] }) };
      },
    });

    expect(observedUrl).toBe(`${CHATGPT_BACKEND_BASE}${CHATGPT_OPENAI_RESPONSES_PATH}`);
    expect(observedMethod).toBe('POST');
    expect(getHeader(observedHeaders, 'accept')).toBe('text/event-stream');
    expect(getHeader(observedHeaders, 'session-id')).toBe('sess-under');
    expect(getHeader(observedHeaders, 'session_id')).toBeUndefined();
    expect(getHeader(observedHeaders, 'x-client-request-id')).toBe('req-1');
    expect(getHeader(observedHeaders, CHATGPT_RESPONSES_LITE_HEADER)).toBe('true');
    expect(observedBody).toMatchObject({
      kind: 'json',
      value: {
        model: 'gpt-5.4-lite',
        store: false,
        stream: true,
        parallel_tool_calls: false,
      },
    });
  });
});
