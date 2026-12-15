import { describe, expect, it, vi } from 'vitest';

import {
  createStampResponseIdStage,
  protocolError,
} from '../../../../src/pipelines/common/index.ts';
import {
  compile,
  compose,
  createHostScope,
  createStream,
  defineTerminal,
  err,
  isStream,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsPayloadEx,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  isOpenAICompletionsErrorEvent,
  type OpenAICompletionsPayload,
  type OpenAICompletionsResult,
} from '@floway-dev/protocols/openai-completions';
import {
  operationOk,
  protocolOpSpaces,
  type OperationStreamError,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

describe('createStampResponseIdStage', () => {
  it('stamps a single generated id across stream events, preserves untouched references, forwards stream Err, and discards upstream on early stop', async () => {
    let counter = 0;
    const generateId = vi.fn(() => `chatcmpl-test-${++counter}`);
    const errorEvent: OpenAIChatCompletionsStreamEventEx = { error: { message: 'mid-stream failure' } };
    let onUpstreamDisposed: (() => void) | undefined;
    let mode: 'normal' | 'stream-err' | 'early-stop' | 'http-err' = 'normal';

    const pipeline = compile(compose({
      name: 'test:stamp-response-id:stream',
      spaces: [protocolOpSpaces.openaiChatCompletions],
      request: { payload: required },
      response: { response: required },
      stages: [
        createStampResponseIdStage('openaiChatCompletions', {
          generateId,
          stampEvent: (event, id) => (isOpenAIChatCompletionsErrorEvent(event) ? event : { ...event, id }),
        }),
        defineTerminal({
          name: 'test:stamp-response-id:stream-terminal',
          request: { payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>() },
          response: { response: required<ProtocolOperationResult<'openaiChatCompletions'>>() },
          execute: async (_req, scope) => {
            if (mode === 'http-err') {
              return { response: protocolError(429, { error: { message: 'rate limited' } }) };
            }
            const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(
              scope,
              () => (async function* () {
                try {
                  yield ok({
                    id: '',
                    object: 'chat.completion.chunk' as const,
                    created: 1,
                    model: 'gpt-test',
                    choices: [{ index: 0, delta: { role: 'assistant', content: 'a' }, finish_reason: null }],
                  });
                  if (mode === 'stream-err') {
                    yield err({ kind: 'incomplete', message: 'eof' });
                    return;
                  }
                  if (mode === 'early-stop') {
                    yield ok({
                      id: 'up-2',
                      object: 'chat.completion.chunk' as const,
                      created: 1,
                      model: 'gpt-test',
                      choices: [{ index: 0, delta: { content: 'b' }, finish_reason: 'stop' }],
                    });
                    return;
                  }
                  yield ok({
                    id: 'upstream-different-id',
                    object: 'chat.completion.chunk' as const,
                    created: 1,
                    model: 'gpt-test',
                    choices: [{ index: 0, delta: { content: 'b' }, finish_reason: 'stop' }],
                  });
                  yield ok(errorEvent);
                } finally {
                  onUpstreamDisposed?.();
                }
              })(),
            );
            return { response: operationOk({ status: 200, headers: [] }, stream) };
          },
        }),
      ],
    }));

    const payload: OpenAIChatCompletionsPayloadEx = { messages: [{ role: 'user', content: 'hi' }] };

    // 1. Normal stream: single generated id across chunks; error event keeps exact reference.
    {
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
      const call = host.run(pipeline, { payload }, {});
      const res = await call;
      expect(res.response.ok).toBe(true);
      if (res.response.ok) {
        const items: Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>[] = [];
        for await (const item of host.open(res.response.value.body)) items.push(item);
        expect(items).toHaveLength(3);
        expect(items[0]?.ok && !isOpenAIChatCompletionsErrorEvent(items[0].value) ? items[0].value.id : null).toBe('chatcmpl-test-1');
        expect(items[1]?.ok && !isOpenAIChatCompletionsErrorEvent(items[1].value) ? items[1].value.id : null).toBe('chatcmpl-test-1');
        expect(items[2]?.ok ? items[2].value : null).toBe(errorEvent);
      }
      host.cancel(call);
      host.close();
      expect(generateId).toHaveBeenCalledTimes(1);
    }

    // 2. Stream Err propagates intact.
    mode = 'stream-err';
    {
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
      const call = host.run(pipeline, { payload }, {});
      const res = await call;
      expect(res.response.ok).toBe(true);
      if (res.response.ok) {
        const items: Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>[] = [];
        for await (const item of host.open(res.response.value.body)) items.push(item);
        expect(items).toHaveLength(2);
        expect(items[0]?.ok && !isOpenAIChatCompletionsErrorEvent(items[0].value) ? items[0].value.id : null).toBe('chatcmpl-test-2');
        expect(items[1]).toEqual(err({ kind: 'incomplete', message: 'eof' }));
      }
      host.cancel(call);
      host.close();
    }

    // 3. Early consumer break discards upstream reader cleanly.
    mode = 'early-stop';
    const disposed = new Promise<void>(resolve => { onUpstreamDisposed = resolve; });
    {
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
      const call = host.run(pipeline, { payload }, {});
      const res = await call;
      expect(res.response.ok).toBe(true);
      if (res.response.ok) {
        const reader = host.open(res.response.value.body);
        const first = await reader.next();
        expect(first.done).toBe(false);
        reader.discard();
      }
      host.cancel(call);
      host.close();
      await disposed;
    }

    // 4. Non-ok OperationError passes through without calling generateId.
    mode = 'http-err';
    const callsBeforeErr = generateId.mock.calls.length;
    {
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
      const call = host.run(pipeline, { payload }, {});
      const res = await call;
      expect(res.response.ok).toBe(false);
      if (!res.response.ok) {
        expect(res.response.error.kind).toBe('protocol');
      }
      host.cancel(call);
      host.close();
      expect(generateId).toHaveBeenCalledTimes(callsBeforeErr);
    }
  });

  it('stamps scalar responses on dual stream/scalar operations via stampScalar', async () => {
    const generateId = vi.fn(() => 'cmpl-scalar-1');

    const pipeline = compile(compose({
      name: 'test:stamp-response-id:scalar',
      spaces: [protocolOpSpaces.openaiCompletions],
      request: { payload: required },
      response: { response: required },
      stages: [
        createStampResponseIdStage('openaiCompletions', {
          generateId,
          stampEvent: (event, id) => (isOpenAICompletionsErrorEvent(event) ? event : { ...event, id }),
          stampScalar: (result, id) => ({ ...result, id }),
        }),
        defineTerminal({
          name: 'test:stamp-response-id:scalar-terminal',
          request: { payload: required<OpenAICompletionsPayload>() },
          response: { response: required<ProtocolOperationResult<'openaiCompletions'>>() },
          execute: async () => {
            const scalar: OpenAICompletionsResult = {
              id: 'upstream-cmpl',
              object: 'text_completion',
              created: 42,
              model: 'davinci-002',
              choices: [{ index: 0, text: 'done', finish_reason: 'stop' }],
            };
            return { response: operationOk({ status: 200, headers: [] }, scalar) };
          },
        }),
      ],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(pipeline, { payload: { prompt: 'hi' } }, {});
    const res = await call;
    expect(res.response.ok).toBe(true);
    if (res.response.ok) {
      expect(isStream(res.response.value.body)).toBe(false);
      expect(res.response.value.body).toEqual({
        id: 'cmpl-scalar-1',
        object: 'text_completion',
        created: 42,
        model: 'davinci-002',
        choices: [{ index: 0, text: 'done', finish_reason: 'stop' }],
      });
    }
    host.cancel(call);
    host.close();
    expect(generateId).toHaveBeenCalledTimes(1);
  });
});
