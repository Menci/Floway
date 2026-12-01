import { describe, expect, test } from 'vitest';

import {
  chatBodyEntrySlots,
  chatBodyExitSlots,
  chatFactsFor,
} from '../../../../../src/data-plane/pipelines/chat/common/facts.ts';
import { createGeminiGenerateContentEgress } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/egress.ts';
import { wrapGeminiGenerateContentAffinityEgress } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/lib/affinity/egress.ts';
import { analyzeGeminiGenerateContentAffinity } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/lib/affinity/ingress.ts';
import { normalizeGeminiGenerateContentError } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/lib/errors.ts';
import { routeGeminiGenerateContent } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/stages/route.ts';
import { stripGeminiGenerateContentSafetySettings } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/stages/strip-safety-settings.ts';
import { stripGeminiGenerateContentUnsupportedPartFields } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/stages/strip-unsupported-part-fields.ts';
import { stripGeminiGenerateContentUnsupportedTools } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/stages/strip-unsupported-tools.ts';
import { suppressGeminiGenerateContentThoughtParts } from '../../../../../src/data-plane/pipelines/chat/gemini-generate-content/stages/suppress-thought-parts.ts';
import { AffinityCodec } from '../../../../../src/data-plane/pipelines/common/lib/affinity.ts';
import { createTestGatewayServices, createTestHost, httpHead } from '../../common/helpers.ts';
import {
  anthropicTextEvents,
  assembleThreeChatPipelines,
  createMockUpstreamPipeline,
  createMockUpstreamPlugin,
  createStubChatBody,
  jsonBytes,
  readBodyText,
  seedChatModel,
  streamFromItems,
} from '../common/helpers.ts';
import { asEntry, type Result } from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { doneFrame, eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentResult,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { createResponseCanary, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { ProtocolStreamError } from '@floway-dev/upstream';

const jsonWithRaw = JSON as typeof JSON & {
  rawJSON: (text: string) => unknown;
};

describe('geminiGenerateContent pipeline', () => {
  test('native streaming uses empty-event keepalive, enforces candidate completion on done, and strips models/ prefix', async () => {
    const plugin = createMockUpstreamPlugin('custom', {
      geminiGenerateContent: createMockUpstreamPipeline('geminiGenerateContent', async ({ payload, scope }) => {
        const mode = payload.contents?.[0]?.parts?.[0]?.text ?? 'ok';
        const stream = scope.createStream(async function* (): AsyncGenerator<
          Result<GeminiGenerateContentStreamEvent, ProtocolStreamError>
        > {
          if (mode === 'slow-ok') {
            await new Promise(resolve => setTimeout(resolve, 35));
            yield {
              ok: true,
              value: {
                candidates: [
                  { index: 0, content: { role: 'model', parts: [{ text: 'after-keepalive' }] }, finishReason: 'STOP' },
                ],
                usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 },
              },
            };
            return;
          }
          if (mode === 'incomplete') {
            yield {
              ok: true,
              value: {
                candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial' }] } }],
              },
            };
            return;
          }
          yield {
            ok: true,
            value: {
              candidates: [
                { index: 0, content: { role: 'model', parts: [{ text: 'done' }] }, finishReason: 'STOP' },
              ],
            },
          };
        });
        return { http: httpHead(200), outcome: { kind: 'stream', stream } };
      }),
    });

    const { geminiGenerateContentHttp } = assembleThreeChatPipelines({
      plugins: [plugin],
      keepAliveIntervalMs: 10,
    });
    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_gem',
      modelId: 'gemini-2.5-pro',
      endpoints: { geminiGenerateContent: {} },
    });

    // 1. Streaming with empty `\n\n` keepalive + URL-encoded `models/` prefix
    const h1 = createTestHost();
    const call1 = h1.host.run(
      geminiGenerateContentHttp,
      {
        'http.url': 'https://gateway.local/v1beta/models/models%2Fgemini-2.5-pro:streamGenerateContent?alt=sse',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          contents: [{ role: 'user', parts: [{ text: 'slow-ok' }] }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res1 = await call1;
    expect(res1.http?.status).toBe(200);
    const text1 = await readBodyText(h1.host, res1.http?.body ?? null);
    expect(text1.startsWith('\n\n')).toBe(true);
    expect(text1).not.toContain(': keepalive');
    expect(text1).toContain('after-keepalive');
    h1.host.discard(call1);
    h1.host.close();
    await h1.flushBackground();
    expect(h1.errors).toEqual([]);

    // 2. Incomplete streaming response emits bare JSON 500 error on done
    const h2 = createTestHost();
    const call2 = h2.host.run(
      geminiGenerateContentHttp,
      {
        'http.url': 'https://gateway.local/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          contents: [{ role: 'user', parts: [{ text: 'incomplete' }] }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res2 = await call2;
    expect(res2.http?.status).toBe(200);
    const text2 = await readBodyText(h2.host, res2.http?.body ?? null);
    expect(text2).toContain('partial');
    expect(text2).toContain('"code":500');
    expect(text2).toContain('"status":"INTERNAL"');
    h2.host.discard(call2);
    h2.host.close();
    await h2.flushBackground();
    expect(h2.errors).toEqual([]);

    // 3. Incomplete non-streaming response returns HTTP 502 UNAVAILABLE
    const h3 = createTestHost();
    const call3 = h3.host.run(
      geminiGenerateContentHttp,
      {
        'http.url': 'https://gateway.local/v1beta/models/gemini-2.5-pro:generateContent',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          contents: [{ role: 'user', parts: [{ text: 'incomplete' }] }],
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const res3 = await call3;
    expect(res3.http?.status).toBe(502);
    const json3 = JSON.parse(await readBodyText(h3.host, res3.http?.body ?? null)) as {
      error: { code: number; status: string };
    };
    expect(json3.error.code).toBe(502);
    expect(json3.error.status).toBe('UNAVAILABLE');
    h3.host.discard(call3);
    h3.host.close();
    await h3.flushBackground();
    expect(h3.errors).toEqual([]);
  });

  test('normalizes Gemini RPC errors at the native encode boundary and preserves HTTP 500 on INTERNAL', () => {
    // 1. Single-element array error extracts RPC HTTP status while preserving body
    const arrayError = [{ error: { code: 412, message: 'Precondition failed', status: 'FAILED_PRECONDITION' } }];
    const normalizedArray = normalizeGeminiGenerateContentError(
      httpHead(400),
      { kind: 'error', source: 'upstream', error: arrayError },
      false,
    );
    expect(normalizedArray.status).toBe(412);
    expect(JSON.parse(new TextDecoder().decode(normalizedArray.body as Uint8Array))).toEqual(arrayError);

    // 2. Non-Gemini upstream error wrapped into Google RPC error envelope
    const wrapped = normalizeGeminiGenerateContentError(
      httpHead(429),
      { kind: 'error', source: 'upstream', error: { error: { message: 'Rate limited' } } },
      false,
    );
    expect(wrapped.status).toBe(429);
    expect(JSON.parse(new TextDecoder().decode(wrapped.body as Uint8Array))).toEqual({
      error: { code: 429, message: 'Rate limited', status: 'RESOURCE_EXHAUSTED' },
    });

    // 3. Gateway-generated INTERNAL envelope always uses HTTP status 500
    const internalFrom418 = normalizeGeminiGenerateContentError(
      httpHead(418),
      { kind: 'error', source: 'local', error: { error: { code: 418, message: 'teapot', status: 'INTERNAL' } } },
      false,
    );
    expect(internalFrom418.status).toBe(500);
    const parsedInternal = JSON.parse(new TextDecoder().decode(internalFrom418.body as Uint8Array)) as {
      error: { code: number; status: string };
    };
    expect(parsedInternal.error.code).toBe(500);
    expect(parsedInternal.error.status).toBe('INTERNAL');
  });

  test('in-band Gemini error event bills zero requests, and non-streaming abort uses 499 CANCELLED instead of INTERNAL', async () => {
    const abortHost = createTestHost();
    const plugin = createMockUpstreamPlugin('custom', {
      geminiGenerateContent: createMockUpstreamPipeline('geminiGenerateContent', async ({ payload, scope }) => {
        const mode = payload.contents?.[0]?.parts?.[0]?.text ?? '';
        if (mode === 'in-band-err') {
          return {
            http: httpHead(200),
            outcome: {
              kind: 'stream',
              stream: streamFromItems<GeminiGenerateContentStreamEvent>(scope, [
                {
                  ok: true,
                  value: {
                    error: { code: 503, message: 'Gemini backend overloaded', status: 'UNAVAILABLE' },
                  },
                },
              ]),
            },
          };
        }
        return {
          http: httpHead(200),
          outcome: {
            kind: 'stream',
            stream: scope.createStream<GeminiGenerateContentStreamEvent, ProtocolStreamError>(async function* (producer) {
              abortHost.controller.abort(new Error('client aborted gemini collect'));
              yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
            }),
          },
        };
      }),
    });

    const { geminiGenerateContentHttp } = assembleThreeChatPipelines({ plugins: [plugin] });
    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_gem_err',
      modelId: 'gemini-err',
      endpoints: { geminiGenerateContent: {} },
    });

    // 1. In-band Gemini error event -> HTTP 503, performance failure recorded, ZERO billed usage
    const hErr = createTestHost();
    const errCall = hErr.host.run(
      geminiGenerateContentHttp,
      {
        'http.url': 'https://gateway.local/v1beta/models/gemini-err:generateContent',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ contents: [{ role: 'user', parts: [{ text: 'in-band-err' }] }] }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const errRes = await errCall;
    expect(errRes.http?.status).toBe(503);
    hErr.host.discard(errCall);
    hErr.host.close();
    await hErr.flushBackground();
    expect(hErr.errors).toEqual([]);

    const perfRows = await repo.performance.listAll();
    const totalErrors = perfRows.reduce((sum, row) => sum + row.errorsNoOutput + row.errorsWithOutput, 0);
    expect(totalErrors).toBe(1);
    const usageRows = await repo.usage.listAll();
    expect(usageRows).toHaveLength(0);

    // 2. Non-streaming abort -> HTTP 499 paired with canonical CANCELLED (NOT INTERNAL 500)
    const abortCall = abortHost.host.run(
      geminiGenerateContentHttp,
      {
        'http.url': 'https://gateway.local/v1beta/models/gemini-err:generateContent',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ contents: [{ role: 'user', parts: [{ text: 'abort-me' }] }] }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const abortRes = await abortCall;
    expect(abortRes.http?.status).toBe(499);
    const abortBody = JSON.parse(await readBodyText(abortHost.host, abortRes.http?.body ?? null)) as {
      error: { code: number; status: string; message: string };
    };
    expect(abortBody.error.code).toBe(499);
    expect(abortBody.error.status).toBe('CANCELLED');
    expect(abortBody.error.status).not.toBe('INTERNAL');
    abortHost.host.discard(abortCall);
    abortHost.host.close();
    await abortHost.flushBackground();
    expect(abortHost.errors).toEqual([]);
  });

  test('affinity egress preserves turnToken scalar metadata and merges per-chunk logprobsResult across merged frames', async () => {
    const codec = new AffinityCodec('22'.repeat(32));
    async function* frames(): AsyncGenerator<ProtocolFrame<GeminiGenerateContentStreamEvent>> {
      yield eventFrame({
        turnToken: 'turn-token-v1',
        candidates: [
          {
            index: 0,
            content: { role: 'model', parts: [{ text: 'hello' }] },
            logprobsResult: {
              topCandidates: [{ candidates: [{ token: 'hello', logProbability: -0.1 }] }],
              chosenCandidates: [{ token: 'hello', logProbability: -0.1 }],
            },
          },
        ],
      });
      yield eventFrame({
        turnToken: 'turn-token-v2',
        candidates: [
          {
            index: 0,
            content: { role: 'model', parts: [{ thoughtSignature: 'sig_tail' }] },
            finishReason: 'STOP',
            logprobsResult: {
              topCandidates: [{ candidates: [{ token: '!', logProbability: -0.2 }] }],
              chosenCandidates: [{ token: '!', logProbability: -0.2 }],
            },
          },
        ],
      });
      yield doneFrame();
    }

    const out: ProtocolFrame<GeminiGenerateContentStreamEvent>[] = [];
    for await (const frame of wrapGeminiGenerateContentAffinityEgress(frames(), {
      codec,
      affinity: {
        upstreamId: 'up_gem',
        modelId: 'gemini-2.5-pro',
        opaqueBlobCompatibilityIdentity: { upstreamId: 'up_gem', key: 'gemini-2.5-pro' },
      },
    })) {
      out.push(frame);
    }

    const eventFrames = out.filter((f): f is Extract<ProtocolFrame<GeminiGenerateContentStreamEvent>, { type: 'event' }> =>
      f.type === 'event');
    expect(eventFrames).toHaveLength(1);
    const merged = eventFrames[0]!.event as GeminiGenerateContentResult;
    expect(merged.turnToken).toBe('turn-token-v2');
    expect(merged.candidates?.[0]?.finishReason).toBe('STOP');
    expect(merged.candidates?.[0]?.logprobsResult?.chosenCandidates).toHaveLength(2);
    expect(typeof merged.candidates?.[0]?.content?.parts?.[0]?.thoughtSignature).toBe('string');
  });

  test('affinity ingress preserves JSON.rawJSON numeric tokens via klona/json', async () => {
    const codec = new AffinityCodec('33'.repeat(32));
    const affinity = {
      upstreamId: 'up_gem',
      modelId: 'gemini-2.5-pro',
      opaqueBlobCompatibilityIdentity: { upstreamId: 'up_gem', key: 'gemini-2.5-pro' },
    };
    const wrappedSig = await codec.wrap(
      'raw-sig',
      affinity,
      'gemini-generate-content.part.thoughtSignature',
    );
    const exactInt = jsonWithRaw.rawJSON('9007199254740993');
    const payload: GeminiGenerateContentPayload = {
      contents: [
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'lookup',
                args: { bigId: exactInt },
              },
              thoughtSignature: wrappedSig,
            },
          ],
        },
      ],
    };

    const analysis = await analyzeGeminiGenerateContentAffinity(payload, codec);
    const evaluation = analysis.evaluateCandidate({
      upstream: { id: 'up_gem' },
      model: {
        id: 'gemini-2.5-pro',
        upstreamModelId: 'gemini-2.5-pro',
        opaqueBlobCompatibilityScope: { bindToUpstream: true },
      },
    });
    expect(evaluation.kind).toBe('accepted');
    if (evaluation.kind !== 'accepted') return;
    const unwrapped = evaluation.materialize();

    const serialized = JSON.stringify(unwrapped);
    expect(serialized).toContain('"bigId":9007199254740993');
    expect(unwrapped.contents?.[0]?.parts?.[0]?.thoughtSignature).toBe('raw-sig');
  });

  test('suppress-thought-parts hides thought summaries on translated routes unless includeThoughts is true, while native preserves them', async () => {
    const plugin = createMockUpstreamPlugin('custom', {
      geminiGenerateContent: createMockUpstreamPipeline('geminiGenerateContent', async ({ scope }) => ({
        http: httpHead(200),
        outcome: {
          kind: 'stream',
          stream: streamFromItems<GeminiGenerateContentStreamEvent>(scope, [
            {
              ok: true,
              value: {
                candidates: [
                  {
                    index: 0,
                    content: {
                      role: 'model',
                      parts: [
                        { text: 'secret thought', thought: true },
                        { text: 'visible answer' },
                      ],
                    },
                    finishReason: 'STOP',
                  },
                ],
              },
            },
          ]),
        },
      })),
      anthropicMessages: createMockUpstreamPipeline('anthropicMessages', async ({ model, scope }) => ({
        http: httpHead(200),
        outcome: {
          kind: 'stream',
          stream: streamFromItems<AnthropicMessagesStreamEventEx>(
            scope,
            anthropicTextEvents(model.upstreamModelId, 'final text', {
              id: 'msg_th',
              inputTokens: 10,
              outputTokens: 5,
              thinking: 'hidden reasoning',
            }).map(value => ({ ok: true as const, value })),
          ),
        },
      })),
      openaiChatCompletions: createMockUpstreamPipeline('openaiChatCompletions', async ({ scope }) => ({
        http: httpHead(200),
        outcome: {
          kind: 'stream',
          stream: streamFromItems<OpenAIChatCompletionsStreamEvent>(scope, [
            {
              ok: true,
              value: {
                id: 'chatcmpl_g',
                object: 'chat.completion.chunk',
                created: 1_700_000_000,
                model: 'gpt-g',
                choices: [{ index: 0, delta: { content: 'from-oa' }, finish_reason: 'stop' }],
              },
            },
          ]),
        },
      })),
    });

    const { geminiGenerateContentHttp } = assembleThreeChatPipelines({ plugins: [plugin] });
    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_native',
      modelId: 'gem-native',
      endpoints: { geminiGenerateContent: {} },
    });
    await seedChatModel(repo, {
      upstreamId: 'up_claude',
      modelId: 'claude-translated',
      endpoints: { anthropicMessages: {} },
    });
    await seedChatModel(repo, {
      upstreamId: 'up_oa',
      modelId: 'gpt-translated',
      endpoints: { openaiChatCompletions: {} },
    });

    // 1. Native Gemini preserves thought parts even when includeThoughts is omitted
    const hNative = createTestHost();
    const cNative = hNative.host.run(
      geminiGenerateContentHttp,
      {
        'http.url': 'https://gateway.local/v1beta/models/gem-native:generateContent',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const rNative = await cNative;
    const nativeJson = JSON.parse(await readBodyText(hNative.host, rNative.http?.body ?? null)) as GeminiGenerateContentResult;
    expect(nativeJson.candidates?.[0]?.content?.parts?.some(p => p.thought === true)).toBe(true);
    hNative.host.discard(cNative);
    hNative.host.close();
    await hNative.flushBackground();
    expect(hNative.errors).toEqual([]);

    // 2. Translated route hides thought parts when includeThoughts is omitted
    const hHidden = createTestHost();
    const cHidden = hHidden.host.run(
      geminiGenerateContentHttp,
      {
        'http.url': 'https://gateway.local/v1beta/models/claude-translated:generateContent',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const rHidden = await cHidden;
    expect(rHidden.candidate?.targetApi).toBe('anthropicMessages');
    const hiddenJson = JSON.parse(await readBodyText(hHidden.host, rHidden.http?.body ?? null)) as GeminiGenerateContentResult;
    expect(hiddenJson.candidates?.[0]?.content?.parts?.some(p => p.thought === true)).toBe(false);
    expect(hiddenJson.candidates?.[0]?.content?.parts?.some(p => p.text === 'final text')).toBe(true);
    hHidden.host.discard(cHidden);
    hHidden.host.close();
    await hHidden.flushBackground();
    expect(hHidden.errors).toEqual([]);

    // 3. Translated route preserves thought parts when includeThoughts: true
    const hShown = createTestHost();
    const cShown = hShown.host.run(
      geminiGenerateContentHttp,
      {
        'http.url': 'https://gateway.local/v1beta/models/claude-translated:generateContent',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
          generationConfig: { thinkingConfig: { includeThoughts: true } },
        }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const rShown = await cShown;
    const shownJson = JSON.parse(await readBodyText(hShown.host, rShown.http?.body ?? null)) as GeminiGenerateContentResult;
    expect(shownJson.candidates?.[0]?.content?.parts?.some(p => p.thought === true && p.text === 'hidden reasoning')).toBe(true);
    hShown.host.discard(cShown);
    hShown.host.close();
    await hShown.flushBackground();
    expect(hShown.errors).toEqual([]);

    // 4. Gemini -> OpenAI Chat Completions cross-protocol translation
    const hOa = createTestHost();
    const cOa = hOa.host.run(
      geminiGenerateContentHttp,
      {
        'http.url': 'https://gateway.local/v1beta/models/gpt-translated:generateContent',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const rOa = await cOa;
    expect(rOa.http?.status).toBe(200);
    expect(rOa.candidate?.targetApi).toBe('openaiChatCompletions');
    const oaJson = JSON.parse(await readBodyText(hOa.host, rOa.http?.body ?? null)) as GeminiGenerateContentResult;
    expect(oaJson.candidates?.[0]?.content?.parts?.[0]?.text).toBe('from-oa');
    hOa.host.discard(cOa);
    hOa.host.close();
    await hOa.flushBackground();
    expect(hOa.errors).toEqual([]);
  });

  test('preserves response canary across Gemini GenerateContent body stages', async () => {
    const plugin = createMockUpstreamPlugin('custom', {
      geminiGenerateContent: createMockUpstreamPipeline('geminiGenerateContent', async ({ scope }) => ({
        http: httpHead(200),
        outcome: {
          kind: 'stream',
          stream: streamFromItems<GeminiGenerateContentStreamEvent>(scope, [
            {
              ok: true,
              value: {
                candidates: [
                  { index: 0, content: { role: 'model', parts: [{ text: 'canary-gem' }] }, finishReason: 'STOP' },
                ],
              },
            },
          ]),
        },
      })),
    });
    const egress = createGeminiGenerateContentEgress([plugin]);

    const space = chatFactsFor<'geminiGenerateContent'>();
    const canary = createResponseCanary(space);
    const entry = asEntry(canary.space.compose('test.gemini.body-canary', {
      entry: chatBodyEntrySlots<'geminiGenerateContent'>(),
      exit: chatBodyExitSlots<'geminiGenerateContent'>(),
      stages: [
        canary.assert,
        stripGeminiGenerateContentUnsupportedPartFields,
        stripGeminiGenerateContentUnsupportedTools,
        stripGeminiGenerateContentSafetySettings,
        suppressGeminiGenerateContentThoughtParts,
        canary.inject,
      ],
      ending: routeGeminiGenerateContent,
      targets: {
        native: egress,
        openaiChatCompletions: createStubChatBody('openaiChatCompletions'),
        anthropicMessages: createStubChatBody('anthropicMessages'),
        openaiResponses: createStubChatBody('openaiResponses'),
      },
    }));

    const { services } = createTestGatewayServices();
    const { host, errors, flushBackground } = createTestHost();
    const call = host.run(
      entry,
      {
        'http.headers': [['content-type', 'application/json']],
        upstream: stubUpstreamSnapshot({ id: 'up_c', kind: 'custom' }),
        model: stubUpstreamModelSnapshot({ id: 'gem-canary', upstreamModelId: 'gem-canary' }),
        target: 'geminiGenerateContent',
        payload: {
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        },
      },
      { services },
    );
    const result = await call;
    expect(result.http?.status).toBe(200);
    if (result.outcome.kind === 'stream') {
      for await (const _item of host.read(result.outcome.stream)) {
        // drain
      }
    }
    host.discard(call);
    host.close();
    await flushBackground();
    expect(errors).toEqual([]);
  });

  test('parses relative Gemini GenerateContent URLs symmetrically with httpDispatch', async () => {
    const plugin = createMockUpstreamPlugin('custom', {
      geminiGenerateContent: createMockUpstreamPipeline('geminiGenerateContent', async ({ scope }) => ({
        http: httpHead(200),
        outcome: {
          kind: 'stream',
          stream: streamFromItems<GeminiGenerateContentStreamEvent>(scope, [
            {
              ok: true,
              value: {
                candidates: [
                  { index: 0, content: { role: 'model', parts: [{ text: 'relative-ok' }] }, finishReason: 'STOP' },
                ],
              },
            },
          ]),
        },
      })),
    });

    const { repo, services } = createTestGatewayServices();
    await seedChatModel(repo, {
      upstreamId: 'up_custom',
      modelId: 'gemini-2.5-flash',
      endpoints: { geminiGenerateContent: {} },
    });

    const { geminiGenerateContentHttp } = assembleThreeChatPipelines({ plugins: [plugin] });

    const { host, errors, flushBackground } = createTestHost();
    const call = host.run(
      geminiGenerateContentHttp,
      {
        'http.url': '/v1beta/models/gemini-2.5-flash:generateContent',
        'http.method': 'POST',
        'http.headers': [['content-type', 'application/json']],
        'http.body': jsonBytes({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
        'serve.startedAt': Date.now(),
      },
      { services },
    );
    const result = await call;
    expect(result.http?.status).toBe(200);
    const body = JSON.parse(await readBodyText(host, result.http?.body ?? null)) as GeminiGenerateContentResult;
    expect(body.candidates?.[0]?.content?.parts?.[0]?.text).toBe('relative-ok');
    host.discard(call);
    host.close();
    await flushBackground();
    expect(errors).toEqual([]);
  });
});
