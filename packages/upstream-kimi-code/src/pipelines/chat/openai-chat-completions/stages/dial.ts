import { selectKimiCodeOpenAIModel } from '../../../../model-selection.ts';
import { setKimiCodeChatCompletionsTier } from '../../../../speed.ts';
import { kimiCodeFactsFor } from '../../../common/facts.ts';
import { prepareKimiCodeDialRequest } from '../../../common/lib/request.ts';
import { formatOpenAIError, invalidSpeed, mapProtocolEvents, MAX_KIMI_CODE_ERROR_BODY_BYTES } from '../../../common/lib/response.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { decodeOpenAIChatCompletionsStream, type OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { httpDialError, parseUpstreamStream, type UpstreamModelSnapshot, type UpstreamOutcome, type UpstreamSnapshot } from '@floway-dev/upstream';

const { defineStage } = kimiCodeFactsFor<'openaiChatCompletions'>();

export const dialOpenAIChatCompletions = defineStage({
  name: 'kimi-code.openaiChatCompletions.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<OpenAIChatCompletionsPayloadEx>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
      },
      consumes: ['payload'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        usageModelKey: optional<string>(),
      },
      consumes: ['http.error'],
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
    },
  },
  async execute(facts, scope) {
    const { 'http.headers': headers, upstream, model, payload, ...rest } = facts;
    const selection = selectKimiCodeOpenAIModel(model, payload.service_tier);
    if (!selection.ok) return invalidSpeed(selection.error, formatOpenAIError);
    const { modelId, tier } = selection.value;
    const usageModel = modelId === model.upstreamModelId ? {} : { usageModelKey: modelId };
    const body = { ...payload, ...(tier !== undefined && { service_tier: tier }), model: modelId, stream: true };
    const { 'http.error': failure, ...answer } = await scope.next({
      ...rest,
      upstream,
      model,
      ...prepareKimiCodeDialRequest(headers, upstream, '/chat/completions', body),
    });
    if (failure !== undefined) {
      return {
        ...answer,
        ...(failure.kind !== 'abort' && usageModel),
        outcome: httpDialError(failure, formatOpenAIError),
      };
    }
    if (answer.http === null) throw new Error('Expected Kimi Code HTTP response headers or a dial error');
    const decode = tier === undefined
      ? decodeOpenAIChatCompletionsStream
      : mapProtocolEvents(decodeOpenAIChatCompletionsStream, event => setKimiCodeChatCompletionsTier(event, tier));
    const parsed = await parseUpstreamStream(answer.http, scope, decode, formatOpenAIError, MAX_KIMI_CODE_ERROR_BODY_BYTES);
    return {
      ...answer,
      ...(parsed.http !== null && usageModel),
      http: parsed.http,
      outcome: parsed.outcome,
    };
  },
});
