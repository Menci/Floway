import { describe, expect, it } from 'vitest';

import {
  CHAT_ANTHROPIC_TARGET_REQUEST,
  CHAT_TARGET_REQUEST,
  executePairwiseTranslation,
} from '../../../../../src/pipelines/chat/common/index.ts';
import {
  applyTranslationDumpStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  protocolError,
  runFailoverStage,
  translatedResponseEdge,
  translationEdge,
  type GatewayServices,
  type UpstreamTranslationMeta,
} from '../../../../../src/pipelines/common/index.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestCandidate,
} from '../../../common/test-fixtures.ts';
import { DumpAccumulator } from '@floway-dev/gateway-dump';
import type { TextValue } from '@floway-dev/json-shared';
import {
  compile,
  compose,
  createHostScope,
  createStream,
  defineBranch,
  defineTerminal,
  err,
  ok,
  optional,
  required,
  service,
} from '@floway-dev/pipeline';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import { eventFrame, openaiErrorBody, type ProtocolFrame } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { routeAnthropicMessagesViaGeminiGenerateContent } from '@floway-dev/translate';
import {
  operationOk,
  protocolOpSpaces,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

describe('chat/common/translate (pairwise cross-space branch)', () => {
  it('requires the target protocol’s sibling slots alongside the translated payload', () => {
    const edge = translationEdge<'geminiGenerateContent', 'anthropicMessages'>({
      anthropicBeta: required<readonly string[]>(),
    });
    expect(Object.keys(edge.request.provides)).toEqual(['payload', 'anthropicBeta']);
    // @ts-expect-error Responses generation also requires an action.
    translationEdge<'geminiGenerateContent', 'openaiResponses'>({});
    // @ts-expect-error Messages count-tokens needs the same beta slot as generation.
    translationEdge<'openaiResponsesInputTokens', 'anthropicMessagesCountTokens'>({});
  });

  it('translates streams across spaces, captures upstream frames + targetApi, and propagates upstream Err without synthetic completion', async () => {
    const bg: Promise<unknown>[] = [];
    const baseEnv = createTestPipelineEnv();
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/chat/completions', headers: [] },
      Date.now(),
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const env = createTestPipelineEnv({ repo: baseEnv.repo, dump });
    const candidate = makeTestCandidate();

    const runScenario = async (targetMode: 'ok' | 'stream-err' | 'upstream-api-error' | 'input-error') => {
      const targetBody = compose({
        name: 'target:responses',
        spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
        request: CHAT_TARGET_REQUEST,
        response: GATEWAY_CORE_RESPONSE,
        stages: [defineTerminal({
          name: 'target:responses',
          response: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
          execute: async (_req, scope) => {
            if (targetMode === 'upstream-api-error') {
              return {
                response: err({
                  kind: 'protocol' as const,
                  head: { status: 429, headers: [['content-type', 'application/json']] },
                  error: openaiErrorBody('target rate limit', 'rate_limit_error'),
                }),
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
              response: operationOk({ status: 200, headers: [['x-target', 'responses']] }, stream),
            };
          },
        })],
      });

      const sourceBody = compose({
        name: 'source:chat-dispatch',
        spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
        request: CHAT_TARGET_REQUEST,
        response: { ...GATEWAY_CORE_RESPONSE, upstreamTranslation: optional },
        stages: [defineBranch({
          name: 'source:chat-dispatch',
          services: service<GatewayServices>(),
          request: {
            model: required<UpstreamModel>(),
            payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
          },
          shortCircuit: { response: required<ProtocolOperationResult<'openaiChatCompletions'>>() },
          to: {
            openaiResponses: {
              request: {
                provides: {
                  payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
                },
              },
              response: translatedResponseEdge<'openaiChatCompletions', 'openaiResponses'>(),
            },
          },
          execute: async (req, scope) => await executePairwiseTranslation({
            sourceApi: 'openaiChatCompletions',
            targetApi: 'openaiResponses',
            model: req.model,
            payload: req.payload,
            scope,
            translate: async (_payload, translateOptions) => {
              if (targetMode === 'input-error') {
                return { type: 'input-error' as const, message: 'bad input', param: 'messages' };
              }
              return {
                type: 'trip' as const,
                target: { input: [], stream: true },
                async *events(frames: AsyncIterable<ProtocolFrame<OpenAIResponsesStreamEventEx>>) {
                  for await (const frame of frames) {
                    if (frame.type === 'event' && frame.event.type === 'response.output_text.delta') {
                      yield eventFrame({
                        id: 'chunk_1',
                        object: 'chat.completion.chunk' as const,
                        created: 0,
                        model: translateOptions.fallbackModel ?? 'fallback',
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
                    model: translateOptions.fallbackModel ?? 'fallback',
                    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                  } as OpenAIChatCompletionsStreamEventEx);
                },
                error: (status, body) => {
                  expect(body).toEqual(openaiErrorBody('target rate limit', 'rate_limit_error'));
                  return {
                    status,
                    body: openaiErrorBody('rewritten for chat', 'rate_limit_error'),
                  };
                },
              };
            },
            renderInputError: inputErr => protocolError(400, openaiErrorBody(inputErr.message, 'invalid_request_error')),
            callTarget: targetPayload => scope.to.openaiResponses({ ...req, payload: targetPayload }),
          }),
        }).to({ openaiResponses: targetBody })],
      });

      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
      const call = host.run(compile(sourceBody), {
        'inbound.http.headers': [],
        candidate,
        upstream: candidate.upstream,
        model: candidate.model,
        payload: { messages: [] },
      }, env.services);
      const res = await call;
      const items: Array<{ ok: boolean; value?: unknown; error?: unknown }> = [];
      if (res.response.ok) {
        for await (const item of host.open(res.response.value.body)) {
          items.push(item);
        }
      }
      host.cancel(call);
      host.close();
      return { response: res, items };
    };

    const inputErrRes = await runScenario('input-error');
    expect(inputErrRes.response.response).toEqual(err({
      kind: 'protocol',
      head: { status: 400, headers: [] },
      error: openaiErrorBody('bad input', 'invalid_request_error'),
    }));
    expect(inputErrRes.response.upstreamTranslation).toBeUndefined();

    const okRes = await runScenario('ok');
    expect(okRes.response.response.ok).toBe(true);
    if (okRes.response.response.ok) {
      expect(okRes.response.response.value.head).toEqual({ status: 200, headers: [['x-target', 'responses']] });
    }
    expect(okRes.response.upstreamTranslation).toEqual({ targetApi: 'openaiResponses' });
    expect(okRes.items.every(i => i.ok)).toBe(true);
    expect(okRes.items).toHaveLength(2);

    const errRes = await runScenario('stream-err');
    expect(errRes.items).toHaveLength(2);
    expect(errRes.items[0]?.ok).toBe(true);
    expect(errRes.items[1]).toEqual({ ok: false, error: { kind: 'incomplete', message: 'truncated upstream' } });

    const apiErrRes = await runScenario('upstream-api-error');
    expect(apiErrRes.response.response).toEqual(err({
      kind: 'protocol',
      head: { status: 429, headers: [['content-type', 'application/json']] },
      error: openaiErrorBody('rewritten for chat', 'rate_limit_error'),
    }));
    expect(apiErrRes.response.upstreamTranslation?.targetApi).toBe('openaiResponses');
    expect(apiErrRes.response.upstreamTranslation?.errorEnvelope?.status).toBe(429);
    expect(apiErrRes.response.upstreamTranslation?.errorEnvelope?.body).toBeInstanceOf(Uint8Array);
    expect(JSON.parse(new TextDecoder().decode(apiErrRes.response.upstreamTranslation!.errorEnvelope!.body!))).toEqual(
      openaiErrorBody('target rate limit', 'rate_limit_error'),
    );

    // Input errors and pre-failover attempts never pollute dump error metadata directly.
    await dump.writeCaptured({
      status: 200,
      headers: [['content-type', 'application/json']],
      rawCaptured: true,
      streamed: false,
      bytes: new Uint8Array(),
      payloadBytes: 0,
      streamError: null,
    });
    await Promise.all(bg);

    expect(baseEnv.dumpStubs.stored).toHaveLength(1);
    const stored = baseEnv.dumpStubs.stored[0]!.record;
    expect(stored.meta.error).toBeNull();
    expect(stored.meta.targetApi).toBeNull();
  });

  it('never emits doneFrame() or synthetic EOF events when the translated stream is cancelled early', async () => {
    const bg: Promise<unknown>[] = [];
    const baseEnv = createTestPipelineEnv();
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/chat/completions', headers: [] },
      Date.now(),
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const env = createTestPipelineEnv({ repo: baseEnv.repo, dump });
    const candidate = makeTestCandidate();
    const observedFrames: ProtocolFrame<OpenAIResponsesStreamEventEx>[] = [];
    let markSecondPullStarted!: () => void;
    const secondPullStarted = new Promise<void>(resolve => { markSecondPullStarted = resolve; });

    const targetBody = compose({
      name: 'target:responses-dispose',
      spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
      request: CHAT_TARGET_REQUEST,
      response: GATEWAY_CORE_RESPONSE,
      stages: [defineTerminal({
        name: 'target:responses-dispose',
        response: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
        execute: async (_req, scope) => {
          const stream = createStream(scope, producer => (async function* () {
            yield ok({
              type: 'response.output_text.delta' as const,
              sequence_number: 0,
              item_id: 'item_1',
              output_index: 0,
              content_index: 0,
              delta: 'partial',
              logprobs: [],
            } as OpenAIResponsesStreamEventEx);
            if (!producer.signal.aborted) {
              await new Promise<void>(resolve => {
                markSecondPullStarted();
                producer.signal.addEventListener('abort', () => resolve(), { once: true });
              });
            }
          })());
          return {
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      })],
    });

    const sourceBody = compose({
      name: 'source:chat-dispose',
      spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
      request: CHAT_TARGET_REQUEST,
      response: { ...GATEWAY_CORE_RESPONSE, upstreamTranslation: optional },
      stages: [defineBranch({
        name: 'source:chat-dispose',
        services: service<GatewayServices>(),
        request: {
          model: required<UpstreamModel>(),
          payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
        },
        shortCircuit: { response: required<ProtocolOperationResult<'openaiChatCompletions'>>() },
        to: {
          openaiResponses: {
            request: {
              provides: {
                payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
              },
            },
            response: translatedResponseEdge<'openaiChatCompletions', 'openaiResponses'>(),
          },
        },
        execute: async (req, scope) => await executePairwiseTranslation({
          sourceApi: 'openaiChatCompletions',
          targetApi: 'openaiResponses',
          model: req.model,
          payload: req.payload,
          scope,
          translate: async () => ({
            type: 'trip' as const,
            target: { input: [], stream: true },
            async *events(frames: AsyncIterable<ProtocolFrame<OpenAIResponsesStreamEventEx>>) {
              for await (const frame of frames) {
                observedFrames.push(frame);
                if (frame.type === 'event' && frame.event.type === 'response.output_text.delta') {
                  yield eventFrame({
                    id: 'chunk_1',
                    object: 'chat.completion.chunk' as const,
                    created: 0,
                    model: 'gpt-test',
                    choices: [{ index: 0, delta: { content: frame.event.delta }, finish_reason: null }],
                  } as OpenAIChatCompletionsStreamEventEx);
                }
              }
              yield eventFrame({
                id: 'chunk_fake_eof',
                object: 'chat.completion.chunk' as const,
                created: 0,
                model: 'gpt-test',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              } as OpenAIChatCompletionsStreamEventEx);
            },
            error: () => undefined,
          }),
          renderInputError: inputErr => protocolError(400, openaiErrorBody(inputErr.message, 'invalid_request_error')),
          callTarget: targetPayload => scope.to.openaiResponses({ ...req, payload: targetPayload }),
        }),
      }).to({ openaiResponses: targetBody })],
    });

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
    const call = host.run(compile(sourceBody), {
      'inbound.http.headers': [],
      candidate,
      upstream: candidate.upstream,
      model: candidate.model,
      payload: { messages: [] },
    }, env.services);
    let cancelled = false;
    let secondDone = false;
    try {
      const res = await call;
      expect(res.response.ok).toBe(true);
      if (!res.response.ok) throw new Error('expected stream');
      if (res.upstreamTranslation !== undefined) {
        dump.setUpstreamTargetApi(res.upstreamTranslation.targetApi);
      }

      const reader = host.open(res.response.value.body);
      const first = await reader.next();
      expect(first.done).toBe(false);

      // Cancel the owning call mid-pull before discarding the reader.
      const secondPull = reader.next();
      await secondPullStarted;
      host.cancel(call);
      cancelled = true;
      reader.discard();
      const second = await secondPull;
      secondDone = second.done === true;
    } finally {
      if (!cancelled) host.cancel(call);
      host.close();
    }

    expect(secondDone).toBe(true);
    expect(observedFrames.some(frame => frame.type === 'done')).toBe(false);

    await dump.writeCaptured({
      status: 200,
      headers: [['content-type', 'text/event-stream']],
      rawCaptured: true,
      bytes: new Uint8Array(),
      payloadBytes: 0,
      streamError: null,
    });
    await Promise.all(bg);
    const upstreamBody = baseEnv.dumpStubs.stored[0]?.record.response.upstream?.body;
    expect(upstreamBody?.type).toBe('stream');
    if (upstreamBody?.type === 'stream') {
      expect(upstreamBody.events).toHaveLength(1);
      expect(upstreamBody.events.some(event => event.frame.type === 'done')).toBe(false);
    }
  });

  it('passes fallbackModel: req.model.id for Gemini translation and bridges flat anthropicBeta cleanly in both directions', async () => {
    const env = createTestPipelineEnv();
    const candidate = makeTestCandidate({ model: { id: 'gemini-2.5-pro', upstreamModelId: 'gemini-2.5-pro' } });

    // Direction 1: anthropicMessages -> geminiGenerateContent (flat anthropicBeta dropped at target boundary,
    // real translator uses fallbackModel: req.model.id when Gemini stream omits modelVersion).
    let targetSawAnthropicBeta = true;
    const geminiTarget = compose({
      name: 'target:gemini',
      spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContent],
      request: CHAT_TARGET_REQUEST,
      response: GATEWAY_CORE_RESPONSE,
      stages: [defineTerminal({
        name: 'target:gemini',
        request: {
          payload: required<GeminiGenerateContentPayload<TextValue>>(),
        },
        response: { response: required<ProtocolOperationResult<'geminiGenerateContent'>>() },
        execute: async (req, scope) => {
          targetSawAnthropicBeta = 'anthropicBeta' in req;
          expect('model' in req.payload).toBe(false);
          const stream = createStream(scope, () => (async function* () {
            yield ok({
              candidates: [{
                content: { role: 'model', parts: [{ text: 'hi from gemini' }] },
                finishReason: 'STOP',
              }],
            } as GeminiGenerateContentStreamEvent);
          })());
          return {
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      })],
    });

    const anthropicSource = compose({
      name: 'source:anthropic',
      spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
      request: CHAT_ANTHROPIC_TARGET_REQUEST,
      response: { ...GATEWAY_CORE_RESPONSE, upstreamTranslation: optional },
      stages: [defineBranch({
        name: 'source:anthropic',
        services: service<GatewayServices>(),
        request: {
          model: required<UpstreamModel>(),
          payload: required<AnthropicMessagesPayload<TextValue>>(),
        },
        shortCircuit: { response: required<ProtocolOperationResult<'anthropicMessages'>>() },
        to: {
          geminiGenerateContent: {
            request: {
              provides: {
                payload: required<GeminiGenerateContentPayload<TextValue>>(),
              },
            },
            response: translatedResponseEdge<'anthropicMessages', 'geminiGenerateContent'>(),
          },
        },
        execute: async (req, scope) => await executePairwiseTranslation({
          sourceApi: 'anthropicMessages',
          targetApi: 'geminiGenerateContent',
          model: req.model,
          payload: req.payload,
          scope,
          translate: (payload, options) => routeAnthropicMessagesViaGeminiGenerateContent(
            { ...payload, stream: true },
            options,
          ),
          renderInputError: inputErr => protocolError(400, {
            type: 'error',
            error: { type: 'invalid_request_error', message: inputErr.message },
          }),
          callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
        }),
      }).to({ geminiGenerateContent: geminiTarget })],
    });

    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call1 = host1.run(compile(anthropicSource), {
      'inbound.http.headers': [],
      candidate,
      upstream: candidate.upstream,
      model: candidate.model,
      payload: { max_tokens: 64, messages: [{ role: 'user', content: 'hello' }] },
      anthropicBeta: ['context-1m-2025-08-07'],
    }, env.services);
    const res1 = await call1;
    const anthEvents: AnthropicMessagesStreamEventEx[] = [];
    if (res1.response.ok) {
      for await (const item of host1.open(res1.response.value.body)) {
        if (item.ok) anthEvents.push(item.value);
      }
    }
    host1.cancel(call1);
    host1.close();

    expect(targetSawAnthropicBeta).toBe(false);
    const messageStart = anthEvents.find(event => event.type === 'message_start');
    expect(messageStart?.type === 'message_start' ? messageStart.message.model : null).toBe('gemini-2.5-pro');

    // Direction 2: openaiChatCompletions -> anthropicMessages (branch edge
    // provides flat anthropicBeta: []).
    let receivedBeta: readonly string[] | undefined;
    const anthropicTarget = compose({
      name: 'target:anthropic',
      spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
      request: CHAT_ANTHROPIC_TARGET_REQUEST,
      response: GATEWAY_CORE_RESPONSE,
      stages: [defineTerminal({
        name: 'target:anthropic',
        request: {
          anthropicBeta: required<readonly string[]>(),
        },
        response: { response: required<ProtocolOperationResult<'anthropicMessages'>>() },
        execute: async (req, scope) => {
          receivedBeta = req.anthropicBeta;
          const stream = createStream(scope, () => (async function* () {
            yield ok({ type: 'message_stop' as const } as AnthropicMessagesStreamEventEx);
          })());
          return {
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      })],
    });

    const chatToAnthropic = compose({
      name: 'source:chat-to-anthropic',
      spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
      request: CHAT_TARGET_REQUEST,
      response: { ...GATEWAY_CORE_RESPONSE, upstreamTranslation: optional },
      stages: [defineBranch({
        name: 'source:chat-to-anthropic',
        services: service<GatewayServices>(),
        request: {
          model: required<UpstreamModel>(),
          payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
        },
        shortCircuit: { response: required<ProtocolOperationResult<'openaiChatCompletions'>>() },
        to: {
          anthropicMessages: {
            request: {
              provides: {
                payload: required<AnthropicMessagesPayload<TextValue>>(),
                anthropicBeta: required<readonly string[]>(),
              },
            },
            response: translatedResponseEdge<'openaiChatCompletions', 'anthropicMessages'>(),
          },
        },
        execute: async (req, scope) => await executePairwiseTranslation({
          sourceApi: 'openaiChatCompletions',
          targetApi: 'anthropicMessages',
          model: req.model,
          payload: req.payload,
          scope,
          translate: async () => ({
            type: 'trip' as const,
            target: { max_tokens: 64, messages: [] },
            async *events(frames: AsyncIterable<ProtocolFrame<AnthropicMessagesStreamEventEx>>) {
              for await (const frame of frames) {
                if (frame.type === 'done') return;
              }
            },
            error: () => undefined,
          }),
          renderInputError: inputErr => protocolError(400, openaiErrorBody(inputErr.message, 'invalid_request_error')),
          callTarget: targetPayload => scope.to.anthropicMessages({
            ...req,
            payload: targetPayload,
            anthropicBeta: [],
          }),
        }),
      }).to({ anthropicMessages: anthropicTarget })],
    });

    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call2 = host2.run(compile(chatToAnthropic), {
      'inbound.http.headers': [],
      candidate,
      upstream: candidate.upstream,
      model: candidate.model,
      payload: { messages: [] },
    }, env.services);
    const res2 = await call2;
    if (res2.response.ok) {
      for await (const _item of host2.open(res2.response.value.body)) { /* drain */ }
    }
    host2.cancel(call2);
    host2.close();

    expect(receivedBeta).toEqual([]);
  });

  it('stamps winning attempt translation metadata and error envelope onto dump via applyTranslationDumpStage above runFailoverStage', async () => {
    const baseEnv = createTestPipelineEnv();
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/chat/completions', headers: [] },
      Date.now(),
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const env = createTestPipelineEnv({ repo: baseEnv.repo, dump });
    const c1 = makeTestCandidate({ upstream: { id: 'up_1' }, model: { id: 'm1' } });
    const c2 = makeTestCandidate({ upstream: { id: 'up_2' }, model: { id: 'm2' } });

    const pipeline = compile(compose({
      name: 'test:apply-translation-dump',
      spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
      request: { 'inbound.http.headers': required, candidates: required, payload: required },
      response: GATEWAY_CORE_RESPONSE,
      stages: [
        applyTranslationDumpStage,
        runFailoverStage,
        defineTerminal({
          name: 'test:translated-attempts',
          request: {
            upstream: required<typeof c1.upstream>(),
          },
          response: {
            response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
            upstreamTranslation: optional<UpstreamTranslationMeta>(),
          },
          execute: async req => {
            if (req.upstream.id === 'up_1') {
              const upstreamTranslation: UpstreamTranslationMeta = {
                targetApi: 'anthropicMessages',
                errorEnvelope: {
                  status: 503,
                  headers: [['content-type', 'application/json']],
                  body: new TextEncoder().encode('{"type":"error","error":{"message":"first attempt"}}'),
                },
              };
              return {
                response: protocolError(503, openaiErrorBody('retryable translated error', 'api_error')),
                upstreamTranslation,
              };
            }
            const upstreamTranslation: UpstreamTranslationMeta = {
              targetApi: 'openaiResponses',
              errorEnvelope: {
                status: 400,
                headers: [['content-type', 'application/json']],
                body: new TextEncoder().encode('{"error":{"message":"winning attempt"}}'),
              },
            };
            return {
              response: protocolError(400, openaiErrorBody('terminal translated error', 'invalid_request_error')),
              upstreamTranslation,
            };
          },
        }),
      ],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(pipeline, {
      'inbound.http.headers': [],
      candidates: [c1, c2],
      payload: { messages: [] },
    }, env.services);
    const res = await call;
    host.cancel(call);
    host.close();

    expect(res.response.ok).toBe(false);
    expect('upstreamTranslation' in res).toBe(false);

    await dump.writeCaptured({
      status: 400,
      headers: [['content-type', 'application/json']],
      rawCaptured: true,
      streamed: false,
      bytes: new Uint8Array(),
      payloadBytes: 0,
      streamError: null,
    });

    expect(baseEnv.dumpStubs.stored).toHaveLength(1);
    const stored = baseEnv.dumpStubs.stored[0]!.record;
    expect(stored.meta.targetApi).toBe('openaiResponses');
    expect(stored.response.upstream?.status).toBe(400);
    expect(stored.response.upstream?.body.type).toBe('bytes');
    if (stored.response.upstream?.body.type === 'bytes' && stored.response.upstream.body.body.kind === 'bytes') {
      expect(new TextDecoder().decode(stored.response.upstream.body.body.bytes)).toContain('winning attempt');
    }
  });
});
