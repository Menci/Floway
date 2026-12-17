import { describe, expect, test, vi } from 'vitest';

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
import {
  createLazyText,
  encodeHex,
  isLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { MemoryFileStore, runPipeline } from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  upstreamSpace,
} from '@floway-dev/upstream';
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
  readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
  readonly headers: HttpHeaders;
  readonly fileStore?: LazyTextBlobStore;
}): Promise<{
  readonly context: ChatGPTResponsesRequestContext;
  readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
}> => {
  let observedContext: ChatGPTResponsesRequestContext | undefined;
  let observedPayload: CanonicalOpenAIResponsesPayload<TextValue> | undefined;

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
          payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
          'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
        },
        response: {},
        execute: async req => {
          observedPayload = req.payload;
          observedContext = req['chatgpt.responsesContext'];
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
    stubUpstreamServices(args.fileStore === undefined ? {} : { fileStore: args.fileStore }),
  );

  if (observedContext === undefined || observedPayload === undefined) throw new Error('expected derived context');
  return { context: observedContext, payload: observedPayload };
};

describe('chatgptOpenAIResponsesDeriveContextStage', () => {
  test('derives identical deterministic sessionId across Standard and Lite models before default instructions', async () => {
    expect(chatgptOpenAIResponsesDeriveContextStage.name).toBe('chatgpt:derive-openai-responses-context');

    const payload: CanonicalOpenAIResponsesPayload = {
      input: [{ type: 'message', role: 'user', content: 'deterministic seed prompt' }],
    };

    const { context: std } = await runDeriveContext({ model: standardModel, payload, headers: [] });
    const { context: lite } = await runDeriveContext({ model: liteModel, payload, headers: [] });

    expect(std.responsesLite).toBe(false);
    expect(lite.responsesLite).toBe(true);
    expect(std.identity.sessionId).toBe(lite.identity.sessionId);
    expect(std.identity.installationId).toBe(activeAccount.account.openaiDeviceId);
  });

  test('derives windowId from overridden thread-id and strips Lite opt-out key from clientMetadata', async () => {
    const { context } = await runDeriveContext({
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

  test('derives identical sessionId for LazyText seed via streaming hash without unspilling payload or reading later-turn blobs', async () => {
    const promptBody = 'hydrated lazy prompt body with unicode 中文';
    const bytes = new TextEncoder().encode(promptBody);
    const sha256 = encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    const laterBytes = new TextEncoder().encode('later turn audio blob');
    const laterSha256 = encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', laterBytes)));
    const fileStore = new MemoryFileStore();
    await fileStore.put('blob-chatgpt-seed', bytes);
    await fileStore.put('blob-chatgpt-later', laterBytes);
    const getSpy = vi.spyOn(fileStore, 'get');
    const getStreamSpy = vi.spyOn(fileStore, 'getStream');

    const lazyText = createLazyText([
      { kind: 'inline', text: 'prefix: ' },
      {
        kind: 'blob',
        blob: {
          fileKey: 'blob-chatgpt-seed',
          encoding: 'utf8',
          rawByteLength: bytes.byteLength,
          textByteLength: bytes.byteLength,
          jsonEscapedByteLength: bytes.byteLength,
          sha256,
        },
      },
    ]);
    const laterLazyText = createLazyText([
      {
        kind: 'blob',
        blob: {
          fileKey: 'blob-chatgpt-later',
          encoding: 'utf8',
          rawByteLength: laterBytes.byteLength,
          textByteLength: laterBytes.byteLength,
          jsonEscapedByteLength: laterBytes.byteLength,
          sha256: laterSha256,
        },
      },
    ]);

    const turn1 = await runDeriveContext({
      model: standardModel,
      payload: {
        input: [{ type: 'message', role: 'user', content: `prefix: ${promptBody}` }],
      },
      headers: [],
    });

    const turn2 = await runDeriveContext({
      model: standardModel,
      payload: {
        input: [
          { type: 'message', role: 'user', content: lazyText },
          { type: 'message', role: 'assistant', content: 'reply 1' },
          { type: 'message', role: 'user', content: laterLazyText },
        ],
      },
      headers: [],
      fileStore,
    });

    expect(turn2.context.identity.sessionId).toBe(turn1.context.identity.sessionId);
    expect(turn2.payload.input[0]).toEqual({
      type: 'message',
      role: 'user',
      content: lazyText,
    });
    expect(isLazyText((turn2.payload.input[0] as { content: unknown }).content)).toBe(true);
    expect(isLazyText((turn2.payload.input[2] as { content: unknown }).content)).toBe(true);
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(getStreamSpy).toHaveBeenCalledTimes(1);
    expect(getStreamSpy).toHaveBeenCalledWith('blob-chatgpt-seed');

    getStreamSpy.mockClear();
    const withHeader = await runDeriveContext({
      model: standardModel,
      payload: {
        input: [{ type: 'message', role: 'user', content: lazyText }],
      },
      headers: [['session-id', 'explicit-sess']],
      fileStore,
    });
    expect(withHeader.context.identity.sessionId).toBe('explicit-sess');
    expect(getSpy).toHaveBeenCalledTimes(0);
    expect(getStreamSpy).toHaveBeenCalledTimes(0);
  });
});
