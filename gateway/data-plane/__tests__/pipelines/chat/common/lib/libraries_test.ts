import { describe, expect, it } from 'vitest';

import {
  AffinityCodec,
  affinityIdentity,
  defineAffinityAnalysis,
  selectAffinityCandidates,
} from '../../../../../src/pipelines/chat/common/lib/affinity.ts';
import {
  applyRulesToAnthropicMessages,
  applyRulesToGeminiGenerateContent,
  applyRulesToOpenAIChatCompletions,
  applyRulesToOpenAIResponses,
} from '../../../../../src/pipelines/chat/common/lib/alias-rules.ts';
import {
  isAnthropicMessagesFirstOutputToken,
  isGeminiGenerateContentFirstOutputToken,
  isOpenAIChatCompletionsFirstOutputToken,
  isOpenAIResponsesFirstOutputToken,
} from '../../../../../src/pipelines/chat/common/lib/first-output-token.ts';
import {
  serializeAnthropicMessagesStream,
  serializeOpenAIResponsesStream,
  shouldSerializeStreamItems,
} from '../../../../../src/pipelines/chat/common/lib/stream-compatibility.ts';
import { buildChatTranslateOptions } from '../../../../../src/pipelines/chat/common/lib/translate.ts';
import { reshapeTranslatedCountTokens } from '../../../../../src/pipelines/chat/common/lib/translated-count-tokens.ts';
import { chatTargetPicker, countTokensTargetPicker } from '../../../../../src/pipelines/chat/common/target.ts';
import type { GatewayServices } from '../../../../../src/pipelines/common/index.ts';
import {
  makeTestCandidate,
  makeTestUpstreamModel,
  makeTestUpstreamRegistration,
  TEST_SERVER_SECRET,
  withUpstreamRegistrations,
} from '../../../common/test-fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import { decodeHex } from '@floway-dev/json-shared';
import {
  compile,
  compose,
  createHostScope,
  createStream,
  defineSpace,
  defineTerminal,
  err,
  ok,
  required,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type {
  GeminiGenerateContentCountTokensResult,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIResponsesPayloadEx, OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import {
  appendOpaqueTrailer,
  concatBytes,
  decodeOpaqueValue,
  operationOk,
  protocolOpSpaces,
  splitOpaqueTrailer,
  uint16be,
  UPSTREAM_ANTHROPIC_REQUEST,
  OPERATION_RESPONSE,
  upstreamSpace,
  type OperationStreamError,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

describe('chat/common domain libraries', () => {
  it('affinity codec wraps/unwraps blobs and selectAffinityCandidates orders preferred -> compatible -> degrading', async () => {
    const codec = new AffinityCodec(TEST_SERVER_SECRET);
    const c1 = makeTestCandidate({ upstream: { id: 'up_1' }, model: { id: 'm1', upstreamModelId: 'm1' } });
    const c2 = makeTestCandidate({ upstream: { id: 'up_2' }, model: { id: 'm2', upstreamModelId: 'm2' }, rules: { verbosity: 'low' } });

    const identity = affinityIdentity(c2.upstream, c2.model, c2.rules);
    expect(identity.rules).toEqual({ verbosity: 'low' });
    const wrapped = await codec.wrap('sig-opaque', identity, 'anthropic:thinking');
    const unwrapped = await codec.unwrap(wrapped, 'anthropic:thinking');
    expect(unwrapped.kind).toBe('owned');
    if (unwrapped.kind === 'owned') {
      expect(unwrapped.value).toBe('sig-opaque');
      expect(unwrapped.affinity.upstreamId).toBe('up_2');
      expect(unwrapped.affinity.rules).toEqual({ verbosity: 'low' });
    }

    const encoder = new TextEncoder();
    const rootKey = await crypto.subtle.importKey('raw', new Uint8Array(decodeHex(TEST_SERVER_SECRET)), 'HKDF', false, ['deriveKey']);
    const expectedAesKey = await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: encoder.encode('floway:server-secret:v1'),
        info: encoder.encode('floway:server-secret:subkey:v1:affinity'),
      },
      rootKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt'],
    );
    const framed = splitOpaqueTrailer(wrapped, 12 + 16);
    expect(framed).not.toBeNull();
    const domainBytes = encoder.encode('anthropic:thinking');
    const aad = concatBytes(uint16be(domainBytes.length), domainBytes, decodeOpaqueValue('sig-opaque').bytes);
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: new Uint8Array(framed!.trailer.subarray(0, 12)), additionalData: new Uint8Array(aad) },
      expectedAesKey,
      new Uint8Array(framed!.trailer.subarray(12)),
    );
    expect(JSON.parse(new TextDecoder().decode(decrypted))).toMatchObject({
      version: 2,
      affinity: { upstreamId: 'up_2', modelId: 'm2', rules: { verbosity: 'low' } },
    });

    const preRotationAesKey = await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: encoder.encode('Floway server secret v1'),
        info: encoder.encode('client-carried affinity v1'),
      },
      rootKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    );
    const iv = new Uint8Array(12);
    const legacyCipher = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: new Uint8Array(aad) },
      preRotationAesKey,
      decrypted,
    ));
    const legacyWrapped = appendOpaqueTrailer(
      decodeOpaqueValue('sig-opaque'),
      concatBytes(iv, legacyCipher),
    );
    expect(await codec.unwrap(legacyWrapped, 'anthropic:thinking')).toEqual({ kind: 'foreign', value: legacyWrapped });
    expect(() => new AffinityCodec('not-a-valid-secret')).toThrow(TypeError);

    const analysis = defineAffinityAnalysis([identity], candidate =>
      candidate.upstream.id === 'up_2'
        ? { kind: 'accepted', degrades: false, preferred: true }
        : { kind: 'rejected' });
    const selected = selectAffinityCandidates([c1, c2], analysis);
    expect('kind' in selected).toBe(false);
    if (!('kind' in selected)) {
      expect(selected.map(c => c.upstream.id)).toEqual(['up_2']);
    }
  });

  it('alias-rules overlays are strictly immutable on deeply frozen model-free payloads', () => {
    const chatBody = Object.freeze({ messages: Object.freeze([]) }) as unknown as OpenAIChatCompletionsPayloadEx;
    const chatUpdated = applyRulesToOpenAIChatCompletions(chatBody, { reasoning: { effort: 'high' }, verbosity: 'low', serviceTier: 'priority' });
    expect(chatUpdated.reasoning_effort).toBe('high');
    expect(chatUpdated.verbosity).toBe('low');
    expect(chatUpdated.service_tier).toBe('priority');
    expect(chatUpdated.messages).toBe(chatBody.messages);

    const respBody = Object.freeze({ input: Object.freeze([]), reasoning: Object.freeze({ effort: 'low' }) }) as unknown as OpenAIResponsesPayloadEx;
    const respUpdated = applyRulesToOpenAIResponses(respBody, { reasoning: { summary: 'detailed' }, verbosity: 'high' });
    expect(respUpdated.reasoning).toEqual({ effort: 'low', summary: 'detailed' });
    expect(respUpdated.text).toEqual({ verbosity: 'high' });

    const anthBody = Object.freeze({ max_tokens: 100, messages: [], service_tier: 'auto' }) as unknown as AnthropicMessagesPayload;
    const anthUpdated = applyRulesToAnthropicMessages(anthBody, { reasoning: { effort: 'high', adaptive: true, summary: 'concise' }, serviceTier: 'fast' });
    expect(anthUpdated.speed).toBe('fast');
    expect('service_tier' in anthUpdated).toBe(false);
    expect(anthUpdated.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(anthUpdated.output_config).toEqual({ effort: 'high' });

    const gemBody = Object.freeze({ contents: [], generationConfig: Object.freeze({ thinkingConfig: Object.freeze({ thinkingBudget: 512 }) }) }) as unknown as GeminiGenerateContentPayload;
    const gemUpdated = applyRulesToGeminiGenerateContent(gemBody, { reasoning: { effort: 'medium' }, serviceTier: 'fast' });
    expect(gemUpdated.serviceTier).toBe('priority');
    expect(gemUpdated.generationConfig?.thinkingConfig).toEqual({ thinkingLevel: 'MEDIUM' });
  });

  it('stream-compatibility reads streamItemSerialization, serializes interleaved Streams, and handles early cancellation cleanly', async () => {
    expect(shouldSerializeStreamItems('always', 'openaiResponses', null)).toBe(true);
    expect(shouldSerializeStreamItems('auto', 'anthropicMessages', 'Anthropic/JS 0.131.0')).toBe(true);
    expect(shouldSerializeStreamItems('auto', 'openaiResponses', 'Anthropic/JS 0.131.0')).toBe(false);

    const space = defineSpace<Record<never, never>, { anth: unknown; resp: unknown }, Record<never, never>>();
    const pipeline = compose({
      name: 'test:serialize-streams',
      spaces: [space],
      request: {},
      response: { anth: required, resp: required },
      stages: [defineTerminal({
        name: 'test:serialize-streams',
        response: {
          anth: required<unknown>(),
          resp: required<unknown>(),
        },
        execute: async (_req, scope) => {
          const anthSource = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } });
            yield ok({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '', citations: null } });
            yield ok({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'B' } });
            yield ok({ type: 'content_block_stop', index: 0 });
            yield ok({ type: 'content_block_stop', index: 1 });
          })());
          const respSource = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({ type: 'response.output_item.added' as const, output_index: 0, sequence_number: 0, item: { id: 'i0', type: 'message' as const, role: 'assistant' as const, status: 'in_progress' as const, content: [] } });
            yield ok({ type: 'response.output_item.added' as const, output_index: 1, sequence_number: 1, item: { id: 'i1', type: 'message' as const, role: 'assistant' as const, status: 'in_progress' as const, content: [] } });
            yield ok({ type: 'response.output_item.done' as const, output_index: 0, sequence_number: 2, item: { id: 'i0', type: 'message' as const, role: 'assistant' as const, status: 'completed' as const, content: [] } });
            yield ok({ type: 'response.output_item.done' as const, output_index: 1, sequence_number: 3, item: { id: 'i1', type: 'message' as const, role: 'assistant' as const, status: 'completed' as const, content: [] } });
          })());

          const anthOut: AnthropicMessagesStreamEventEx[] = [];
          for await (const item of scope.open(serializeAnthropicMessagesStream(scope, anthSource))) {
            if (item.ok) anthOut.push(item.value);
          }
          const respOut: OpenAIResponsesStreamEventEx[] = [];
          for await (const item of scope.open(serializeOpenAIResponsesStream(scope, respSource))) {
            if (item.ok) respOut.push(item.value);
          }

          return {
            anth: anthOut,
            resp: respOut,
          };
        },
      })],
    });

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(compile(pipeline), {}, {});
    const res = await call;
    host.cancel(call);
    host.close();

    let markPullSuspended!: () => void;
    const pullSuspended = new Promise<void>(resolve => { markPullSuspended = resolve; });
    const cancelSpace = defineSpace<
      Record<never, never>,
      { stream: Stream<AnthropicMessagesStreamEventEx, OperationStreamError> },
      Record<never, never>
    >();
    const cancelPipeline = compose({
      name: 'test:serialize-streams-cancel',
      spaces: [cancelSpace],
      request: {},
      response: { stream: required },
      stages: [defineTerminal({
        name: 'test:serialize-streams-cancel',
        response: {
          stream: required<Stream<AnthropicMessagesStreamEventEx, OperationStreamError>>(),
        },
        execute: async (_req, scope) => {
          const bufferedSource = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>, typeof scope>(scope, producer => (async function* () {
            yield ok({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } });
            yield ok({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '', citations: null } });
            if (!producer.signal.aborted) {
              await new Promise<void>(resolve => {
                markPullSuspended();
                producer.signal.addEventListener('abort', () => resolve(), { once: true });
              });
            }
          })());
          return {
            stream: serializeAnthropicMessagesStream(scope, bufferedSource),
          };
        },
      })],
    });

    const cancelBg: Promise<unknown>[] = [];
    const cancelHost = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { cancelBg.push(p); },
    });
    const cancelCall = cancelHost.run(compile(cancelPipeline), {}, {});
    let cancelled = false;
    let firstBufferedType: string | null = null;
    let secondDone = false;
    try {
      const cancelRes = await cancelCall;
      const reader = cancelHost.open(cancelRes.stream);
      const firstBuffered = await reader.next();
      firstBufferedType = !firstBuffered.done && firstBuffered.value.ok ? firstBuffered.value.value.type : null;
      const secondPull = reader.next();
      await pullSuspended;
      cancelHost.cancel(cancelCall);
      cancelled = true;
      reader.discard();
      const second = await secondPull;
      secondDone = second.done === true;
    } finally {
      if (!cancelled) cancelHost.cancel(cancelCall);
      cancelHost.close();
    }
    const cancelSettled = await Promise.allSettled(cancelBg);
    expect(cancelSettled.every(result => result.status === 'fulfilled')).toBe(true);

    const anthEvents = res.anth as Array<{ type: string; index?: number }>;
    expect(anthEvents.map(e => `${e.type}:${e.index}`)).toEqual([
      'content_block_start:0',
      'content_block_stop:0',
      'content_block_start:1',
      'content_block_delta:1',
      'content_block_stop:1',
    ]);

    const respEvents = res.resp as Array<{ type: string; output_index?: number; sequence_number: number }>;
    expect(respEvents.map(e => `${e.type}:${e.output_index}:${e.sequence_number}`)).toEqual([
      'response.output_item.added:0:0',
      'response.output_item.done:0:1',
      'response.output_item.added:1:2',
      'response.output_item.done:1:3',
    ]);
    expect(firstBufferedType).toBe('content_block_start');
    expect(secondDone).toBe(true);
  });

  it('first-output-token, target-picker, and translated-count-tokens work across chat protocols', () => {
    expect(isOpenAIChatCompletionsFirstOutputToken({
      id: 'c1',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'm',
      choices: [{ index: 0, delta: { content: 'hi' } }],
    })).toBe(true);
    expect(isOpenAIChatCompletionsFirstOutputToken({
      id: 'c1',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'm',
      choices: [{ index: 0, delta: {} }],
    })).toBe(false);
    expect(isAnthropicMessagesFirstOutputToken({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: 'a' },
    })).toBe(true);
    expect(isAnthropicMessagesFirstOutputToken({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'step' },
    })).toBe(true);
    expect(isAnthropicMessagesFirstOutputToken({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"a":' },
    })).toBe(true);
    expect(isAnthropicMessagesFirstOutputToken({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'signature_delta', signature: 'sig' },
    })).toBe(false);
    expect(isAnthropicMessagesFirstOutputToken({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'compaction_delta', content: 'x' },
    })).toBe(false);
    expect(isGeminiGenerateContentFirstOutputToken({
      candidates: [{ content: { parts: [{ text: 'g' }] } }],
    })).toBe(true);
    expect(isOpenAIResponsesFirstOutputToken({
      type: 'response.output_text.delta',
      sequence_number: 0,
      item_id: 'i1',
      output_index: 0,
      content_index: 0,
      delta: 'x',
    })).toBe(true);

    const picker = chatTargetPicker('anthropicMessagesTargetProtocol');
    expect(picker.canServe({ openaiResponses: {} })).toBe(true);
    expect(picker.pick(makeTestUpstreamModel({ endpoints: { openaiResponses: {} } }))).toBe('openaiResponses');
    expect(picker.canServe({ openaiEmbeddings: {} })).toBe(false);

    const okResponsesCount = reshapeTranslatedCountTokens(
      {
        response: operationOk(
          { status: 200, headers: [['x-req', '2']] },
          { object: 'response.input_tokens', input_tokens: 89 },
        ),
      },
      {
        targetApi: 'openaiResponses',
        translateError: () => undefined,
        invalidResponseError: message => ({ type: 'error', error: { type: 'api_error', message } }),
        encodeCount: count => ({ input_tokens: count }),
      },
    );
    expect(okResponsesCount).toEqual({
      response: operationOk({ status: 200, headers: [['x-req', '2']] }, { input_tokens: 89 }),
      upstreamTranslation: { targetApi: 'openaiResponses' },
    });

    const dummyCountPipeline = compose({
      name: 'test:dummy-count-tokens',
      spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: OPERATION_RESPONSE,
      stages: [defineTerminal({
        name: 'test:dummy-count-tokens:terminal',
        response: { response: required<ProtocolOperationResult<'anthropicMessagesCountTokens'>>() },
        execute: async () => ({
          response: operationOk({ status: 200, headers: [] }, { input_tokens: 1 }),
        }),
      })],
    });
    const countPicker = countTokensTargetPicker('openaiResponsesTargetProtocol');
    withUpstreamRegistrations([
      makeTestUpstreamRegistration('azure', { anthropicMessagesCountTokens: dummyCountPipeline }),
    ], () => {
      expect(countPicker.canServe('azure', { openaiResponses: {} })).toBe(false);
      expect(countPicker.canServe('azure', { openaiResponses: {}, anthropicMessages: {} })).toBe(true);
      expect(countPicker.pick('azure', makeTestUpstreamModel({ endpoints: { openaiResponses: {}, anthropicMessages: {} } }))).toBe('anthropicMessages');
      expect(countPicker.pick('plugin:third-party', makeTestUpstreamModel({ endpoints: { openaiResponses: {} } }))).toBe('openaiResponses');
    });

    const okCount = reshapeTranslatedCountTokens(
      {
        response: operationOk({ status: 200, headers: [['x-req', '1']] }, { totalTokens: 123 }),
      },
      {
        targetApi: 'geminiGenerateContent',
        translateError: () => undefined,
        invalidResponseError: message => ({ type: 'error', error: { type: 'api_error', message } }),
        encodeCount: count => ({ input_tokens: count }),
      },
    );
    expect(okCount).toEqual({
      response: operationOk({ status: 200, headers: [['x-req', '1']] }, { input_tokens: 123 }),
      upstreamTranslation: { targetApi: 'geminiGenerateContent' },
    });

    const badCount = reshapeTranslatedCountTokens(
      {
        response: operationOk(
          { status: 200, headers: [] },
          { totalTokens: 'oops' } as unknown as GeminiGenerateContentCountTokensResult,
        ),
      },
      {
        targetApi: 'geminiGenerateContent',
        translateError: () => undefined,
        invalidResponseError: message => ({ type: 'error', error: { type: 'api_error', message } }),
        encodeCount: count => ({ input_tokens: count }),
      },
    );
    expect(badCount.upstreamTranslation).toEqual({ targetApi: 'geminiGenerateContent' });
    expect(badCount.response.ok).toBe(false);
    if (!badCount.response.ok && badCount.response.error.kind === 'protocol') {
      expect(badCount.response.error.head).toEqual({ status: 502, headers: [] });
      expect(badCount.response.error.error).toEqual({
        type: 'error',
        error: { type: 'api_error', message: 'Invalid upstream token counting response.' },
      });
    } else {
      throw new Error('expected 502 protocol error');
    }

    const translatedErr = reshapeTranslatedCountTokens(
      {
        response: err({
          kind: 'protocol',
          head: { status: 400, headers: [['x-err', '1']] },
          error: { error: { message: 'bad' } },
        }),
      },
      {
        targetApi: 'geminiGenerateContent',
        translateError: (status, body) => {
          expect(body).toEqual({ error: { message: 'bad' } });
          return {
            status,
            body: { type: 'error', error: { message: 'translated-bad' } },
          };
        },
        invalidResponseError: message => ({ type: 'error', error: { type: 'api_error', message } }),
        encodeCount: count => ({ input_tokens: count }),
      },
    );
    expect(translatedErr.response).toEqual(err({
      kind: 'protocol',
      head: { status: 400, headers: [['x-err', '1']] },
      error: { type: 'error', error: { message: 'translated-bad' } },
    }));
    expect(translatedErr.upstreamTranslation?.targetApi).toBe('geminiGenerateContent');
    expect(translatedErr.upstreamTranslation?.errorEnvelope?.status).toBe(400);

    const transportCause = new Error('socket hangup');
    const transportPassthrough = reshapeTranslatedCountTokens(
      {
        response: err({ kind: 'transport', error: transportCause }),
      },
      {
        targetApi: 'geminiGenerateContent',
        translateError: () => {
          throw new Error('translateError must not run on transport errors');
        },
        invalidResponseError: message => ({ type: 'error', error: { type: 'api_error', message } }),
        encodeCount: count => ({ input_tokens: count }),
      },
    );
    expect(transportPassthrough).toEqual({
      response: err({ kind: 'transport', error: transportCause }),
      upstreamTranslation: { targetApi: 'geminiGenerateContent' },
    });
  });

  it('buildChatTranslateOptions resolves anthropicMessagesFallbackMaxTokens and forwards protocol and client translation options', () => {
    const scope = {
      services: {
        auth: {
          apiKey: { serverSecret: TEST_SERVER_SECRET },
          clientSettings: resolveClientSettings({
            user: {
              openaiChatCompletionsReasoningTextField: 'reasoning_content',
              openaiChatCompletionsRoundTripSidecar: 'thinking_blocks',
            },
          }),
        },
        fileStore: undefined,
      },
    } as unknown as StageScope<GatewayServices>;

    const baseModel = makeTestUpstreamModel({
      id: 'claude-sonnet',
      limits: { max_output_tokens: 64000 },
      options: stubUpstreamOptions({
        anthropicMessagesFallbackMaxTokens: { preset: 'auto' },
        openaiChatCompletionsToolResultMedia: 'inline',
        geminiGenerateContentMissingThoughtSignature: 'omit',
      }),
    });
    const autoWithLimit = buildChatTranslateOptions(baseModel, scope);
    expect(autoWithLimit.fallbackMaxOutputTokens).toBe(64000);
    expect(autoWithLimit.openaiChatCompletionsToolResultMedia).toBe('inline');
    expect(autoWithLimit.geminiGenerateContentMissingThoughtSignature).toBe('omit');
    expect(autoWithLimit.openaiChatCompletionsReasoningTextField).toBe('reasoning_content');
    expect(autoWithLimit.openaiChatCompletionsRoundTripSidecar).toBe('thinking_blocks');

    const autoWithoutLimit = buildChatTranslateOptions(
      makeTestUpstreamModel({ id: 'claude-sonnet', limits: {} }),
      scope,
    );
    expect(autoWithoutLimit.fallbackMaxOutputTokens).toBeUndefined();

    const customOverride = buildChatTranslateOptions(
      makeTestUpstreamModel({
        id: 'claude-sonnet',
        limits: { max_output_tokens: 64000 },
        options: stubUpstreamOptions({ anthropicMessagesFallbackMaxTokens: { value: '16384' } }),
      }),
      scope,
    );
    expect(customOverride.fallbackMaxOutputTokens).toBe(16384);
  });
});
