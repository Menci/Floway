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
  createLazyText,
  isLazyText,
  rawJsonNumber,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
import {
  compose,
  defineTerminal,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { MemoryFileStore, runPipeline } from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  upstreamSpace,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamResponsesSession, stubUpstreamServices } from '@floway-dev/upstream/testing';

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
  readonly action?: 'generate' | 'compact';
  readonly fileStore?: LazyTextBlobStore;
  readonly withoutHasher?: boolean;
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
      action: required,
      'chatgpt.account': required,
      'inbound.http.headers': required,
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
      action: args.action ?? 'generate',
      'chatgpt.account': activeAccount,
      'inbound.http.headers': args.headers,
    },
    stubUpstreamServices({
      ...(args.fileStore === undefined ? {} : { fileStore: args.fileStore }),
      ...(args.withoutHasher === true ? {} : { responsesSession: stubUpstreamResponsesSession() }),
    }),
  );

  if (observedContext === undefined || observedPayload === undefined) {
    throw new Error('expected derived context');
  }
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
    expect(JSON.parse(context.turnMetadata.header)).toMatchObject({
      session_id: 'sess-under',
      thread_id: 'thread-override',
      request_kind: 'turn',
    });
  });

  test('derives the session id from LazyText through stored digests without reading any blob', async () => {
    const fileStore = new MemoryFileStore();
    const getSpy = vi.spyOn(fileStore, 'get');
    const getStreamSpy = vi.spyOn(fileStore, 'getStream');
    const lazyBlob = (key: string, byteLength: number, textHash: string): TextValue => createLazyText([
      { kind: 'inline', text: 'prefix: ' },
      {
        kind: 'blob',
        blob: {
          fileKey: key,
          encoding: 'utf8',
          rawByteLength: byteLength,
          textByteLength: byteLength,
          jsonEscapedByteLength: byteLength,
          sha256: 'unused',
          textHash,
        },
      },
    ]);
    const payload = (seedHash: string): CanonicalOpenAIResponsesPayload<TextValue> => ({
      input: [
        { type: 'message', role: 'user', content: lazyBlob('blob-seed', 40_000, seedHash) },
        { type: 'message', role: 'assistant', content: 'reply 1' },
        { type: 'message', role: 'user', content: lazyBlob('blob-later', 40_000, 'later-digest') },
      ],
    });

    const first = await runDeriveContext({ model: standardModel, payload: payload('seed-digest'), headers: [], fileStore });
    const again = await runDeriveContext({ model: standardModel, payload: payload('seed-digest'), headers: [], fileStore });
    const otherContent = await runDeriveContext({ model: standardModel, payload: payload('other-digest'), headers: [], fileStore });

    expect(first.context.identity.sessionId).toBe(again.context.identity.sessionId);
    expect(first.context.identity.sessionId).not.toBe(otherContent.context.identity.sessionId);
    expect(isLazyText((first.payload.input[0] as { content: unknown }).content)).toBe(true);
    expect(isLazyText((first.payload.input[2] as { content: unknown }).content)).toBe(true);
    expect(getSpy).not.toHaveBeenCalled();
    expect(getStreamSpy).not.toHaveBeenCalled();
  });

  test('an explicit session id needs no hasher, and deriving one without a hasher fails', async () => {
    const payload: CanonicalOpenAIResponsesPayload = { input: [{ type: 'message', role: 'user', content: 'hi' }] };

    const explicit = await runDeriveContext({ model: standardModel, payload, headers: [['session-id', 'explicit-sess']], withoutHasher: true });
    expect(explicit.context.identity.sessionId).toBe('explicit-sess');

    await expect(runDeriveContext({ model: standardModel, payload, headers: [], withoutHasher: true }))
      .rejects.toThrow('requires the caller-scoped responses session hasher');
  });

  test('ignores RawJsonNumber client_metadata without leaking rawJSON keys', async () => {
    const { context } = await runDeriveContext({
      model: standardModel,
      payload: {
        input: [{ type: 'message', role: 'user', content: 'hi' }],
        client_metadata: rawJsonNumber('1.0'),
      } as unknown as CanonicalOpenAIResponsesPayload,
      headers: [],
    });

    expect(context.clientMetadata).toEqual({});
  });
});
