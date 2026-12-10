import { describe, expect, test } from 'vitest';

import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_RESPONSES_PATH,
  CHATGPT_RESPONSES_LITE_HEADER,
} from '../../../../../src/constants.ts';
import { chatgptOpenAIResponsesBuildHttpRequestStage } from '../../../../../src/pipelines/chat/openai-responses/stages/build-http-request.ts';
import type { ChatGPTActiveAccount } from '../../../../../src/pipelines/common/lib/codex-request.ts';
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

const liteModel = stubUpstreamModel({
  id: 'gpt-5.4-lite',
  upstreamModelId: 'gpt-5.4-lite',
  endpoints: { openaiResponses: {} },
  upstreamData: { useResponsesLite: true },
});

describe('chatgptOpenAIResponsesBuildHttpRequestStage', () => {
  test('projects filtered hint headers into canonical Codex headers and JSON body', async () => {
    expect(chatgptOpenAIResponsesBuildHttpRequestStage.name).toBe('chatgpt:openai-responses:build-http-request');

    let observedUrl = '';
    let observedMethod = '';
    let observedHeaders: HttpHeaders = [];
    let observedBody: HttpRequestBody | undefined;

    const pipeline = compose({
      name: 'test:chatgpt-responses-build-http-request',
      spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponses, chatgptAccountSpace],
      request: {
        model: required,
        payload: required,
        'chatgpt.account': required,
        'outbound.http.headers': required,
      },
      response: {},
      stages: [
        chatgptOpenAIResponsesBuildHttpRequestStage,
        defineTerminal({
          name: 'test:capture',
          request: {
            'outbound.http.url': required<string>(),
            'outbound.http.method': required<string>(),
            'outbound.http.headers': required<HttpHeaders>(),
            'outbound.http.body': required<HttpRequestBody>(),
          },
          response: {},
          execute: async req => {
            observedUrl = req['outbound.http.url'];
            observedMethod = req['outbound.http.method'];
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
      stubUpstreamServices(),
    );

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
