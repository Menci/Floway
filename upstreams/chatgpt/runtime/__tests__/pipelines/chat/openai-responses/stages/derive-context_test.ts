import { describe, expect, test } from 'vitest';

import { CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY } from '../../../../../src/constants.ts';
import { chatgptOpenAIResponsesDeriveContextStage } from '../../../../../src/pipelines/chat/openai-responses/stages/derive-context.ts';
import type {
  ChatGPTActiveAccount,
  ChatGPTResponsesRequestContext,
} from '../../../../../src/pipelines/common/lib/codex-request.ts';
import {
  chatgptAccountSpace,
  chatgptResponsesContextSpace,
} from '../../../../../src/pipelines/index.ts';
import {
  compose,
  defineTerminal,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { runPipeline } from '@floway-dev/test-utils';
import { protocolOpSpaces, upstreamSpace } from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamServices } from '@floway-dev/upstream/testing';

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

const standardModel = stubUpstreamModel({
  id: 'gpt-5.4',
  upstreamModelId: 'gpt-5.4',
  endpoints: { openaiResponses: {} },
  upstreamData: { useResponsesLite: false },
});

const liteModel = stubUpstreamModel({
  id: 'gpt-5.4-lite',
  upstreamModelId: 'gpt-5.4-lite',
  endpoints: { openaiResponses: {} },
  upstreamData: { useResponsesLite: true },
});

const runDeriveContext = async (args: {
  readonly model: typeof standardModel;
  readonly payload: CanonicalOpenAIResponsesPayload;
  readonly headers: HttpHeaders;
}): Promise<ChatGPTResponsesRequestContext> => {
  let observed: ChatGPTResponsesRequestContext | undefined;

  const pipeline = compose({
    name: 'test:chatgpt-derive-context',
    spaces: [
      upstreamSpace,
      protocolOpSpaces.openaiResponses,
      chatgptAccountSpace,
      chatgptResponsesContextSpace,
    ],
    request: {
      model: required,
      payload: required,
      'chatgpt.account': required,
      'outbound.http.headers': required,
    },
    response: {},
    stages: [
      chatgptOpenAIResponsesDeriveContextStage,
      defineTerminal({
        name: 'test:capture-context',
        request: {
          'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
        },
        response: {},
        execute: async req => {
          observed = req['chatgpt.responsesContext'];
          return {};
        },
      }),
    ],
  });

  await runPipeline(
    pipeline,
    {
      model: args.model,
      payload: args.payload,
      'chatgpt.account': activeAccount,
      'outbound.http.headers': args.headers,
    },
    stubUpstreamServices(),
  );

  if (observed === undefined) throw new Error('expected derived context');
  return observed;
};

describe('chatgptOpenAIResponsesDeriveContextStage', () => {
  test('derives identical deterministic sessionId across Standard and Lite models before default instructions', async () => {
    expect(chatgptOpenAIResponsesDeriveContextStage.name).toBe('chatgpt:derive-openai-responses-context');

    const payload: CanonicalOpenAIResponsesPayload = {
      input: [{ type: 'message', role: 'user', content: 'deterministic seed prompt' }],
    };

    const std = await runDeriveContext({ model: standardModel, payload, headers: [] });
    const lite = await runDeriveContext({ model: liteModel, payload, headers: [] });

    expect(std.responsesLite).toBe(false);
    expect(lite.responsesLite).toBe(true);
    expect(std.identity.sessionId).toBe(lite.identity.sessionId);
    expect(std.identity.installationId).toBe(activeAccount.account.openaiDeviceId);
  });

  test('derives windowId from overridden thread-id and strips Lite opt-out key from clientMetadata', async () => {
    const context = await runDeriveContext({
      model: liteModel,
      payload: {
        input: [{ type: 'message', role: 'user', content: 'hi' }],
        client_metadata: {
          [CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY]: 'false',
          retained: 'yes',
        },
      } as unknown as CanonicalOpenAIResponsesPayload,
      headers: [
        ['session_id', 'sess-under'],
        ['thread-id', 'thread-override'],
        ['x-client-request-id', 'req-1'],
      ],
    });

    expect(context.identity.sessionId).toBe('sess-under');
    expect(context.identity.threadId).toBe('thread-override');
    expect(context.identity.windowId).toBe('thread-override:0');
    expect(context.identity.clientRequestId).toBe('req-1');
    expect(context.clientMetadata).toEqual({ retained: 'yes' });
  });
});
