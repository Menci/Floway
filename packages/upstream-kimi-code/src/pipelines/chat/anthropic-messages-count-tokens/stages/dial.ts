import { selectKimiCodeMessagesModel } from '../../../../model-selection.ts';
import { kimiCodeMessagesWireBody } from '../../../../speed.ts';
import { kimiCodeFactsFor } from '../../../common/facts.ts';
import { prepareKimiCodeDialRequest } from '../../../common/lib/request.ts';
import {
  formatAnthropicError,
  invalidSpeed,
  MAX_KIMI_CODE_COUNT_TOKENS_BODY_BYTES,
  MAX_KIMI_CODE_ERROR_BODY_BYTES,
} from '../../../common/lib/response.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  decodeAnthropicMessagesCountTokensResult,
  type AnthropicMessagesCountTokensPayload,
  type AnthropicMessagesCountTokensResult,
} from '@floway-dev/protocols/anthropic-messages';
import {
  httpDialError,
  parseJsonBody,
  parseUpstreamResult,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = kimiCodeFactsFor<'anthropicMessagesCountTokens'>();

export const dialAnthropicMessagesCountTokens = defineStage({
  name: 'kimi-code.anthropicMessagesCountTokens.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<AnthropicMessagesCountTokensPayload>(),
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
        outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      },
      consumes: ['http.error'],
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
    },
  },
  async execute(facts, scope) {
    const { 'http.headers': headers, upstream, model, payload, ...rest } = facts;
    const selection = selectKimiCodeMessagesModel(model, payload.speed);
    if (!selection.ok) return invalidSpeed(selection.error, formatAnthropicError);
    const { modelId } = selection.value;
    const body = { ...kimiCodeMessagesWireBody(payload), model: modelId };
    const { 'http.error': failure, ...answer } = await scope.next({
      ...rest,
      upstream,
      model,
      ...prepareKimiCodeDialRequest(headers, upstream, '/messages/count_tokens', body),
    });
    if (failure !== undefined) {
      return { ...answer, outcome: httpDialError(failure, formatAnthropicError) };
    }
    if (answer.http === null) throw new Error('Expected Kimi Code HTTP response headers or a dial error');
    const parsed = await parseUpstreamResult<AnthropicMessagesCountTokensResult | null>(
      answer.http,
      scope,
      (bytes, { status }) => {
        if (status === 204 || status === 205) return { ok: true, value: null };
        const json = parseJsonBody(bytes);
        return json.ok ? decodeAnthropicMessagesCountTokensResult(json.value) : json;
      },
      formatAnthropicError,
      {
        maxResultBodyBytes: MAX_KIMI_CODE_COUNT_TOKENS_BODY_BYTES,
        maxErrorBodyBytes: MAX_KIMI_CODE_ERROR_BODY_BYTES,
      },
    );
    return { ...answer, http: parsed.http, outcome: parsed.outcome };
  },
});
