import { describe, expect, test } from 'vitest';

import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_RESPONSES_COMPACT_PATH,
} from '../../../../../../src/constants.ts';
import { chatgptOpenAIResponsesCompactPrepareRequestStage } from '../../../../../../src/pipelines/chat/openai-responses/compact/stages/prepare-request.ts';
import type { ChatGPTActiveAccount } from '../../../../../../src/pipelines/common/lib/codex-request.ts';
import { chatgptOpSpaces } from '../../../../../../src/pipelines/space.ts';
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
  upstreamModelId: 'gpt-5.4',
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

describe('chatgptOpenAIResponsesCompactPrepareRequestStage', () => {
  test('prepares POST /codex/responses/compact with JSON accept header and compact payload shape', async () => {
    let observedUrl = '';
    let observedHeaders: HttpHeaders = [];
    let observedBody: unknown;

    await runStepStageContract({
      space: chatgptOpSpaces.openaiResponsesCompact,
      stage: chatgptOpenAIResponsesCompactPrepareRequestStage,
      requestSpec,
      responseSpec,
      childRequestSpec,
      childResponseSpec: responseSpec,
      request: {
        model,
        payload: {
          input: [{ type: 'message', role: 'user', content: 'compact me' }],
          instructions: 'Keep concise',
        },
        'chatgpt.account': activeAccount,
        'outbound.http.headers': [['session-id', 'sess-compact']],
      },
      services: stubUpstreamServices(),
      next: async childReq => {
        observedUrl = childReq['outbound.http.url'];
        observedHeaders = childReq['outbound.http.headers'];
        observedBody = childReq['outbound.http.body'];
        return { 'outbound.http.head': ok({ status: 200, headers: [] }) };
      },
    });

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
