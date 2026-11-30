import { copilotFactsFor } from '../../../common/facts.ts';
import { formatAnthropicMessagesError } from '../../../common/lib/format-errors.ts';
import { jsonBytes } from '../../../common/lib/wire-request.ts';
import { setHeader, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { httpDialError, type UpstreamOutcome, type UpstreamPayload } from '@floway-dev/upstream';

const space = copilotFactsFor<'anthropicMessagesCountTokens'>();

export const dial = space.defineStage({
  name: 'copilot.anthropicMessagesCountTokens.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        payload: required<UpstreamPayload<'anthropicMessagesCountTokens'>>(),
        'copilot.modelId': required<string>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
      },
      consumes: ['copilot.modelId', 'payload'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
        'copilot.dispatched': optional<true>(),
      },
      provides: {
        outcome: optional<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
      },
      consumes: ['http.error', 'copilot.dispatched'],
    },
  },
  async execute(facts, scope) {
    const { 'copilot.modelId': modelId, payload, ...request } = facts;
    const body = jsonBytes({ ...payload, model: modelId });
    const headers = setHeader(request['http.headers'], 'content-type', 'application/json');
    const { 'http.error': failure, 'copilot.dispatched': _dispatched, ...answer } = await scope.next({
      ...request,
      'http.url': '/v1/messages/count_tokens',
      'http.method': 'POST',
      'http.headers': headers,
      'http.body': body,
    });
    return failure === undefined
      ? answer
      : { ...answer, outcome: httpDialError(failure, formatAnthropicMessagesError) };
  },
});
