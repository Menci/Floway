import { describe, expect, it } from 'vitest';

import {
  AffinityCodec,
  affinityIdentityForCandidate,
  defineAffinityRequest,
  selectAffinityCandidates,
} from '../../../../../src/data-plane/pipelines/chat/common/affinity.ts';
import {
  applyRulesToAnthropicMessages,
  applyRulesToGeminiGenerateContent,
  applyRulesToOpenAIChatCompletions,
  applyRulesToOpenAIResponses,
} from '../../../../../src/data-plane/pipelines/chat/common/alias-rules.ts';
import { isFirstOutputTokenEvent } from '../../../../../src/data-plane/pipelines/chat/common/first-output-token.ts';
import {
  serializeAnthropicMessagesStream,
  serializeOpenAIResponsesStream,
  shouldSerializeStreamItems,
} from '../../../../../src/data-plane/pipelines/chat/common/stream-compatibility.ts';
import { chatTargetPicker } from '../../../../../src/data-plane/pipelines/chat/common/target-picker.ts';
import { reshapeTranslatedCountTokens } from '../../../../../src/data-plane/pipelines/chat/common/translated-count-tokens.ts';
import {
  makeTestCandidate,
  TEST_SERVER_SECRET,
} from '../../common/test-fixtures.ts';
import { compile, createHostScope, createStream, defineSpace, ok, required, type Result } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIResponsesPayloadEx, OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { jsonProtocolError, type UpstreamStreamError } from '@floway-dev/upstream';

describe('chat/common domain libraries', () => {
  it('affinity codec wraps/unwraps blobs and selectAffinityCandidates orders preferred -> compatible -> degrading', async () => {
    const codec = new AffinityCodec(TEST_SERVER_SECRET);
    const c1 = makeTestCandidate({ upstream: { id: 'up_1' }, model: { id: 'm1', upstreamModelId: 'm1' } });
    const c2 = makeTestCandidate({ upstream: { id: 'up_2' }, model: { id: 'm2', upstreamModelId: 'm2' } });

    const identity = affinityIdentityForCandidate(c2);
    const wrapped = await codec.wrap('sig-opaque', identity, 'anthropic:thinking');
    const unwrapped = await codec.unwrap(wrapped, 'anthropic:thinking');
    expect(unwrapped.kind).toBe('owned');
    if (unwrapped.kind === 'owned') {
      expect(unwrapped.value).toBe('sig-opaque');
      expect(unwrapped.affinity.upstreamId).toBe('up_2');
    }

    const analysis = defineAffinityRequest([identity], candidate =>
      candidate.upstream.id === 'up_2'
        ? { kind: 'accepted', degrades: false, preferred: true, materialize: () => 'ok' }
        : { kind: 'rejected' });
    const selected = selectAffinityCandidates([c1, c2], analysis);
    expect('kind' in selected).toBe(false);
    if (!('kind' in selected)) {
      expect(selected.candidates.map(c => c.upstream.id)).toEqual(['up_2']);
      expect(selected.payloadFor(c2)).toBe('ok');
    }
  });

  it('alias-rules overlays are strictly immutable on deeply frozen payloads', () => {
    const chatBody = Object.freeze({ model: 'm', messages: Object.freeze([]) }) as unknown as OpenAIChatCompletionsPayloadEx;
    const chatUpdated = applyRulesToOpenAIChatCompletions(chatBody, { reasoning: { effort: 'high' }, verbosity: 'low', serviceTier: 'priority' });
    expect(chatUpdated.reasoning_effort).toBe('high');
    expect(chatUpdated.verbosity).toBe('low');
    expect(chatUpdated.service_tier).toBe('priority');
    expect(chatUpdated.messages).toBe(chatBody.messages);

    const respBody = Object.freeze({ model: 'm', input: Object.freeze([]), reasoning: Object.freeze({ effort: 'low' }) }) as unknown as OpenAIResponsesPayloadEx;
    const respUpdated = applyRulesToOpenAIResponses(respBody, { reasoning: { summary: 'detailed' }, verbosity: 'high' });
    expect(respUpdated.reasoning).toEqual({ effort: 'low', summary: 'detailed' });
    expect(respUpdated.text).toEqual({ verbosity: 'high' });

    const anthBody = Object.freeze({ model: 'claude', max_tokens: 100, messages: [], service_tier: 'auto' }) as unknown as AnthropicMessagesPayload;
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

  it('stream-compatibility uses readonly FlagId[] and serializes interleaved Streams', async () => {
    expect(shouldSerializeStreamItems(['serialize-stream-items'], 'openaiResponses', null)).toBe(true);
    expect(shouldSerializeStreamItems([], 'anthropicMessages', 'Anthropic/JS 0.131.0')).toBe(true);
    expect(shouldSerializeStreamItems([], 'openaiResponses', 'Anthropic/JS 0.131.0')).toBe(false);

    const space = defineSpace<Record<never, never>, { anth: unknown; resp: unknown }, Record<never, never>>();
    const pipeline = space.compose('test:serialize-streams', {
      request: {},
      response: { anth: required, resp: required },
      stages: [space.stage.terminal({
        name: 'test:serialize-streams',
        response: { anth: required, resp: required },
        execute: async (_req, scope) => {
          const anthSource = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
            yield ok({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } });
            yield ok({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '', citations: null } });
            yield ok({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'B' } });
            yield ok({ type: 'content_block_stop', index: 0 });
            yield ok({ type: 'content_block_stop', index: 1 });
          })());
          const respSource = createStream<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
            yield ok({ type: 'response.output_item.added' as const, output_index: 0, sequence_number: 0, item: { id: 'i0', type: 'message' as const, role: 'assistant' as const, status: 'in_progress' as const, content: [] } });
            yield ok({ type: 'response.output_item.added' as const, output_index: 1, sequence_number: 1, item: { id: 'i1', type: 'message' as const, role: 'assistant' as const, status: 'in_progress' as const, content: [] } });
            yield ok({ type: 'response.output_item.done' as const, output_index: 0, sequence_number: 2, item: { id: 'i0', type: 'message' as const, role: 'assistant' as const, status: 'completed' as const, content: [] } });
            yield ok({ type: 'response.output_item.done' as const, output_index: 1, sequence_number: 3, item: { id: 'i1', type: 'message' as const, role: 'assistant' as const, status: 'completed' as const, content: [] } });
          })());

          const anthOut: AnthropicMessagesStreamEventEx[] = [];
          for await (const item of scope.open(serializeAnthropicMessagesStream(scope, anthSource, true))) {
            if (item.ok) anthOut.push(item.value);
          }
          const respOut: OpenAIResponsesStreamEventEx[] = [];
          for await (const item of scope.open(serializeOpenAIResponsesStream(scope, respSource, true))) {
            if (item.ok) respOut.push(item.value);
          }
          return { anth: anthOut, resp: respOut };
        },
      })],
    });

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(compile(pipeline), {}, {});
    const answer = await call;
    host.cancel(call);
    host.close();

    const anthEvents = answer.anth as Array<{ type: string; index?: number }>;
    expect(anthEvents.map(e => `${e.type}:${e.index}`)).toEqual([
      'content_block_start:0',
      'content_block_stop:0',
      'content_block_start:1',
      'content_block_delta:1',
      'content_block_stop:1',
    ]);

    const respEvents = answer.resp as Array<{ type: string; output_index?: number; sequence_number: number }>;
    expect(respEvents.map(e => `${e.type}:${e.output_index}:${e.sequence_number}`)).toEqual([
      'response.output_item.added:0:0',
      'response.output_item.done:0:1',
      'response.output_item.added:1:2',
      'response.output_item.done:1:3',
    ]);
  });

  it('first-output-token, target-picker, and translated-count-tokens work across chat protocols', () => {
    expect(isFirstOutputTokenEvent({ choices: [{ delta: { content: 'hi' } }] }, 'openaiChatCompletions')).toBe(true);
    expect(isFirstOutputTokenEvent({ choices: [{ delta: {} }] }, 'openaiChatCompletions')).toBe(false);
    expect(isFirstOutputTokenEvent({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'a' } }, 'anthropicMessages')).toBe(true);
    expect(isFirstOutputTokenEvent({ candidates: [{ content: { parts: [{ text: 'g' }] } }] }, 'geminiGenerateContent')).toBe(true);
    expect(isFirstOutputTokenEvent({ type: 'response.output_text.delta', delta: 'x' }, 'openaiResponses')).toBe(true);

    const picker = chatTargetPicker(['anthropicMessages', 'openaiResponses']);
    expect(picker.canServe({ openaiResponses: {} })).toBe(true);
    expect(picker.pick({ openaiResponses: {} })).toBe('openaiResponses');
    expect(picker.canServe({ openaiEmbeddings: {} })).toBe(false);

    const okCount = reshapeTranslatedCountTokens<'anthropicMessagesCountTokens', 'geminiGenerateContentCountTokens'>(
      { http: { status: 200, statusText: 'OK', headers: [] }, outcome: { kind: 'result', value: { totalTokens: 123 } } },
      {
        translateError: () => undefined,
        extractCount: decoded => decoded.totalTokens,
        encodeCount: count => ({ input_tokens: count }),
      },
    );
    expect(okCount.outcome).toEqual({ kind: 'result', value: { input_tokens: 123 } });

    const badCount = reshapeTranslatedCountTokens<'anthropicMessagesCountTokens', 'geminiGenerateContentCountTokens'>(
      { http: { status: 200, statusText: 'OK', headers: [] }, outcome: { kind: 'result', value: { totalTokens: 'oops' } } },
      {
        translateError: () => undefined,
        extractCount: decoded => decoded.totalTokens,
        encodeCount: count => ({ input_tokens: count }),
      },
    );
    expect(badCount.outcome.kind).toBe('error');
    if (badCount.outcome.kind === 'error') {
      expect(badCount.outcome.error.status).toBe(502);
    }

    const translatedErr = reshapeTranslatedCountTokens<'anthropicMessagesCountTokens', 'geminiGenerateContentCountTokens'>(
      {
        http: { status: 400, statusText: 'Bad Request', headers: [] },
        outcome: { kind: 'error', error: jsonProtocolError(400, { error: { message: 'bad' } }, 'upstream') },
      },
      {
        translateError: status => ({
          status,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: { type: 'error', error: { message: 'translated-bad' } },
        }),
        extractCount: decoded => decoded.totalTokens,
        encodeCount: count => ({ input_tokens: count }),
      },
    );
    expect(translatedErr.outcome.kind).toBe('error');
    if (translatedErr.outcome.kind === 'error') {
      expect(JSON.parse(new TextDecoder().decode(translatedErr.outcome.error.body!))).toEqual({
        type: 'error',
        error: { message: 'translated-bad' },
      });
    }
  });
});
