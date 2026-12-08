import { describe, expect, it } from 'vitest';

import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
  defineChatOpSpace,
} from '../../../../../src/data-plane/pipelines/chat/common/space.ts';
import {
  createTranslateEdge,
  executePairwiseTranslation,
} from '../../../../../src/data-plane/pipelines/chat/common/translate.ts';
import { defineGatewayOpSpace } from '../../../../../src/data-plane/pipelines/common/space.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestCandidate,
} from '../../common/test-fixtures.ts';
import {
  compile,
  createHostScope,
  createStream,
  err,
  ok,
} from '@floway-dev/pipeline';
import { eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { jsonProtocolError, streamOutcome } from '@floway-dev/upstream';

describe('chat/common/translate (pairwise cross-space branch)', () => {
  it('translates streams across spaces, captures upstream frames + targetApi, and propagates upstream Err without synthetic completion', async () => {
    const bg: Promise<unknown>[] = [];
    const baseEnv = createTestPipelineEnv();
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/chat/completions', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      p => { bg.push(p); },
      true,
      undefined,
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const env = createTestPipelineEnv({ repo: baseEnv.repo, dump });
    const candidate = makeTestCandidate();

    const chatSpace = defineChatOpSpace<'openaiChatCompletions'>();
    const responsesSpace = defineGatewayOpSpace<'openaiResponses'>();

    const runScenario = async (targetMode: 'ok' | 'stream-err' | 'upstream-api-error' | 'input-error') => {
      const targetBody = responsesSpace.compose('target:responses', {
        request: CHAT_BODY_REQUEST,
        response: CHAT_BODY_RESPONSE,
        stages: [responsesSpace.stage.terminal({
          name: 'target:responses',
          request: CHAT_BODY_REQUEST,
          response: CHAT_BODY_RESPONSE,
          execute: async (_req, scope) => {
            if (targetMode === 'upstream-api-error') {
              return {
                http: { status: 429, statusText: 'Too Many Requests', headers: [['content-type', 'application/json']] },
                outcome: {
                  kind: 'error',
                  error: jsonProtocolError(429, { error: { message: 'target rate limit' } }, 'upstream'),
                },
              };
            }
            const stream = createStream(scope, () => (async function* () {
              yield ok({
                type: 'response.output_text.delta' as const,
                sequence_number: 0,
                item_id: 'item_1',
                output_index: 0,
                content_index: 0,
                delta: 'hello',
                logprobs: [],
              } as OpenAIResponsesStreamEventEx);
              if (targetMode === 'stream-err') {
                yield err({ kind: 'incomplete' as const, message: 'truncated upstream' });
              }
            })());
            return {
              http: { status: 200, statusText: 'OK', headers: [] },
              outcome: streamOutcome(stream),
            };
          },
        })],
      });

      const sourceBody = chatSpace.compose('source:chat-dispatch', {
        request: CHAT_BODY_REQUEST,
        response: CHAT_BODY_RESPONSE,
        stages: [chatSpace.stage.branch({
          name: 'source:chat-dispatch',
          request: CHAT_BODY_REQUEST,
          shortCircuit: CHAT_BODY_RESPONSE,
          to: {
            openaiResponses: createTranslateEdge(responsesSpace),
          },
          execute: async (req, scope) => {
            const translated = await executePairwiseTranslation({
              sourceApi: 'openaiChatCompletions',
              targetApi: 'openaiResponses',
              candidate: req.candidate,
              payload: req.payload,
              scope,
              translate: async payload => {
                if (targetMode === 'input-error') {
                  return { type: 'input-error' as const, message: 'bad input', param: 'messages' };
                }
                return {
                  type: 'trip' as const,
                  target: { model: payload.model, input: [], stream: true },
                  async *events(frames: AsyncIterable<ProtocolFrame<OpenAIResponsesStreamEventEx>>) {
                    for await (const frame of frames) {
                      if (frame.type === 'event' && frame.event.type === 'response.output_text.delta') {
                        yield eventFrame({
                          id: 'chunk_1',
                          object: 'chat.completion.chunk' as const,
                          created: 0,
                          model: payload.model,
                          choices: [{ index: 0, delta: { content: frame.event.delta }, finish_reason: null }],
                        } as OpenAIChatCompletionsStreamEventEx);
                      }
                    }
                    // Translator attempts to emit a synthetic completion on EOF;
                    // executePairwiseTranslation must suppress it when sourceErr fired.
                    yield eventFrame({
                      id: 'chunk_synthetic_end',
                      object: 'chat.completion.chunk' as const,
                      created: 0,
                      model: payload.model,
                      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                    } as OpenAIChatCompletionsStreamEventEx);
                  },
                  error: status => ({
                    status,
                    headers: new Headers({ 'content-type': 'application/json' }),
                    body: { error: { message: 'rewritten for chat' } },
                  }),
                };
              },
              renderInputError: inputErr => jsonProtocolError(400, { error: { message: inputErr.message } }, 'local'),
              callTarget: targetPayload => scope.to.openaiResponses({ ...req, payload: targetPayload }),
            });
            return translated.response;
          },
        }).to({ openaiResponses: targetBody })],
      });

      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
      const call = host.run(compile(sourceBody), {
        'http.headers': [],
        candidate,
        upstream: candidate.upstream,
        model: candidate.model,
        payload: { model: 'gpt-test', messages: [] },
      }, env.services);
      const res = await call;
      const items: Array<{ ok: boolean; value?: unknown; error?: unknown }> = [];
      if (res.outcome.kind === 'stream') {
        for await (const item of host.open(res.outcome.stream)) {
          items.push(item);
        }
      }
      host.cancel(call);
      host.close();
      return { response: res, items };
    };

    const inputErrRes = await runScenario('input-error');
    expect(inputErrRes.response.outcome.kind).toBe('error');
    if (inputErrRes.response.outcome.kind === 'error') {
      expect(inputErrRes.response.outcome.error.status).toBe(400);
      expect(inputErrRes.response.outcome.error.source).toBe('local');
    }

    const okRes = await runScenario('ok');
    expect(okRes.items.every(i => i.ok)).toBe(true);
    expect(okRes.items).toHaveLength(2);

    const errRes = await runScenario('stream-err');
    expect(errRes.items).toHaveLength(2);
    expect(errRes.items[0]?.ok).toBe(true);
    expect(errRes.items[1]).toEqual({ ok: false, error: { kind: 'incomplete', message: 'truncated upstream' } });

    const apiErrRes = await runScenario('upstream-api-error');
    expect(apiErrRes.response.outcome.kind).toBe('error');
    if (apiErrRes.response.outcome.kind === 'error') {
      expect(JSON.parse(new TextDecoder().decode(apiErrRes.response.outcome.error.body!))).toEqual({
        error: { message: 'rewritten for chat' },
      });
    }

    await dump.writeCaptured({
      status: 429,
      headers: [['content-type', 'application/json']],
      rawCaptured: true,
      bytes: new Uint8Array(),
      payloadBytes: 0,
      streamError: null,
    });
    await Promise.all(bg);

    expect(baseEnv.dumpStubs.stored).toHaveLength(1);
    const stored = baseEnv.dumpStubs.stored[0]!.record;
    expect(stored.meta.targetApi).toBe('openaiResponses');
    expect(stored.response.upstream?.status).toBe(429);
    expect(stored.response.upstream?.body.type).toBe('bytes');
    if (stored.response.upstream?.body.type === 'bytes') {
      expect(JSON.parse(new TextDecoder().decode(stored.response.upstream.body.body))).toEqual({
        error: { message: 'target rate limit' },
      });
    }
  });
});
