import { describe, expect, test } from 'vitest';

import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_RESPONSES_COMPACT_PATH,
} from '../../../../../../src/constants.ts';
import { chatgptOpenAIResponsesCompactBuildHttpRequestStage } from '../../../../../../src/pipelines/chat/openai-responses/compact/stages/build-http-request.ts';
import type { ChatGPTActiveAccount } from '../../../../../../src/pipelines/common/lib/codex-request.ts';
import { chatgptAccountSpace } from '../../../../../../src/pipelines/space.ts';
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
  upstreamModelId: 'gpt-5.4',
  endpoints: { openaiResponses: {} },
});

describe('chatgptOpenAIResponsesCompactBuildHttpRequestStage', () => {
  test('builds POST /codex/responses/compact with JSON accept header and compact payload shape', async () => {
    expect(chatgptOpenAIResponsesCompactBuildHttpRequestStage.name).toBe('chatgpt:openai-responses-compact:build-http-request');

    let observedUrl = '';
    let observedHeaders: HttpHeaders = [];
    let observedBody: HttpRequestBody | undefined;

    const pipeline = compose({
      name: 'test:chatgpt-responses-compact-build-http-request',
      spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponsesCompact, chatgptAccountSpace],
      request: {
        model: required,
        payload: required,
        'chatgpt.account': required,
        'outbound.http.headers': required,
      },
      response: {},
      stages: [
        chatgptOpenAIResponsesCompactBuildHttpRequestStage,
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
        payload: {
          input: [{ type: 'message', role: 'user', content: 'compact me' }],
          instructions: 'Keep concise',
        },
        'chatgpt.account': activeAccount,
        'outbound.http.headers': [['session-id', 'sess-compact']],
      },
      stubUpstreamServices(),
    );

    expect(observedUrl).toBe(`${CHATGPT_BACKEND_BASE}${CHATGPT_OPENAI_RESPONSES_COMPACT_PATH}`);
    expect(getHeader(observedHeaders, 'accept')).toBe('application/json');
    expect(getHeader(observedHeaders, 'session-id')).toBe('sess-compact');
    expect(observedBody).toMatchObject({
      kind: 'json',
      value: {
        model: 'gpt-5.4',
        instructions: 'Keep concise',
      },
    });
  });
});
