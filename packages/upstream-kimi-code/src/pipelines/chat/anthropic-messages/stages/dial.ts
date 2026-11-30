import { selectKimiCodeMessagesModel } from '../../../../model-selection.ts';
import { kimiCodeMessagesWireBody, setKimiCodeMessagesSpeed } from '../../../../speed.ts';
import { kimiCodeFactsFor } from '../../../common/facts.ts';
import { prepareKimiCodeDialRequest } from '../../../common/lib/request.ts';
import { formatAnthropicError, invalidSpeed, mapProtocolEvents, MAX_KIMI_CODE_ERROR_BODY_BYTES } from '../../../common/lib/response.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { decodeAnthropicMessagesStream, type AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { httpDialError, parseUpstreamStream, type UpstreamModelSnapshot, type UpstreamOutcome, type UpstreamSnapshot } from '@floway-dev/upstream';

const { defineStage } = kimiCodeFactsFor<'anthropicMessages'>();

export const dialAnthropicMessages = defineStage({
  name: 'kimi-code.anthropicMessages.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<AnthropicMessagesPayload>(),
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
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
        usageModelKey: optional<string>(),
      },
      consumes: ['http.error'],
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
    },
  },
  async execute(facts, scope) {
    const { 'http.headers': headers, upstream, model, payload, ...rest } = facts;
    const selection = selectKimiCodeMessagesModel(model, payload.speed);
    if (!selection.ok) return invalidSpeed(selection.error, formatAnthropicError);
    const { modelId, speed } = selection.value;
    const usageModel = modelId === model.upstreamModelId ? {} : { usageModelKey: modelId };
    const body = { ...kimiCodeMessagesWireBody(payload), model: modelId, stream: true };
    const { 'http.error': failure, ...answer } = await scope.next({
      ...rest,
      upstream,
      model,
      ...prepareKimiCodeDialRequest(headers, upstream, '/messages', body),
    });
    if (failure !== undefined) {
      return {
        ...answer,
        ...(failure.kind !== 'abort' && usageModel),
        outcome: httpDialError(failure, formatAnthropicError),
      };
    }
    if (answer.http === null) throw new Error('Expected Kimi Code HTTP response headers or a dial error');
    const decode = speed === undefined
      ? decodeAnthropicMessagesStream
      : mapProtocolEvents(decodeAnthropicMessagesStream, event => setKimiCodeMessagesSpeed(event, speed));
    const parsed = await parseUpstreamStream(answer.http, scope, decode, formatAnthropicError, MAX_KIMI_CODE_ERROR_BODY_BYTES);
    return {
      ...answer,
      ...(parsed.http !== null && usageModel),
      http: parsed.http,
      outcome: parsed.outcome,
    };
  },
});
