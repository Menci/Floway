import { copilotFactsFor } from '../../../common/facts.ts';
import { formatOpenAIError } from '../../../common/lib/format-errors.ts';
import { dispatchedAnswer, jsonBytes } from '../../../common/lib/wire-request.ts';
import { setHeader, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { httpDialError, type UpstreamModelSnapshot, type UpstreamOutcome, type UpstreamPayload } from '@floway-dev/upstream';

const space = copilotFactsFor<'decision'>();

export const dial = space.defineStage({
  name: 'copilot.decision.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        payload: required<UpstreamPayload<'decision'>>(),
        'copilot.modelId': required<string>(),
        model: required<UpstreamModelSnapshot>(),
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
        outcome: optional<UpstreamOutcome<'decision'>>(),
        usageModelKey: optional<string>(),
      },
      consumes: ['http.error', 'copilot.dispatched'],
    },
  },
  async execute(facts, scope) {
    const { 'copilot.modelId': modelId, payload, ...request } = facts;
    const target = request.model.decisionTarget;
    if (target === undefined) throw new Error(`Copilot decision model ${request.model.id} has no outbound target`);
    const catalogModelId = request.model.upstreamModelId;
    const body = jsonBytes(serializeDecisionRequest(target.protocol, modelId, payload));
    const headers = setHeader(request['http.headers'], 'content-type', 'application/json');
    const received = await scope.next({
      ...request,
      'http.url': target.path ?? DEFAULT_DECISION_PATHS[target.protocol],
      'http.method': 'POST',
      'http.headers': headers,
      'http.body': body,
    });
    const { failure, answer } = dispatchedAnswer(received, modelId, catalogModelId);
    return failure === undefined
      ? answer
      : { ...answer, outcome: httpDialError(failure, formatOpenAIError) };
  },
});
