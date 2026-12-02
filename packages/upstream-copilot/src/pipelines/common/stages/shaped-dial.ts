import { copilotOperationFacts } from '../facts.ts';
import { finishCopilotDial, type PreparedCopilotRequest } from '../lib/dial.ts';
import type { HttpHeaders, HttpResponseFact, HttpTransportResult } from '@floway-dev/http';
import { optional, required, type ProducerScope, type Result } from '@floway-dev/pipeline';
import type {
  ProtocolError,
  UpstreamModel,
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamRequestEntry,
  UpstreamServices,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export type PrepareShapedCopilotRequest<Op extends UpstreamOperation> = (
  facts: UpstreamRequestEntry<Op> & { readonly 'copilot.rawModelId': string },
  scope: ProducerScope<UpstreamServices>,
) => Result<PreparedCopilotRequest<Op>, ProtocolError> | Promise<Result<PreparedCopilotRequest<Op>, ProtocolError>>;

export interface CopilotShapedDialStageOptions<Op extends UpstreamOperation> {
  readonly name: string;
  readonly op: Op;
  readonly prepare: PrepareShapedCopilotRequest<Op>;
}

export const createCopilotShapedDialStage = <Op extends UpstreamOperation>(
  options: CopilotShapedDialStageOptions<Op>,
) => copilotOperationFacts<Op>().defineStage({
  name: options.name,
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<UpstreamPayload<Op>>(),
        'copilot.rawModelId': required<string>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
      },
      consumes: ['payload', 'copilot.rawModelId'],
    },
    response: {
      needs: { 'http.result': required<HttpTransportResult>() },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
        usageModelKey: optional<string>(),
      },
      consumes: ['http.result'],
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<Op>>(),
    },
  },
  execute: async (facts, scope) => {
    const prepared = await options.prepare(facts, scope);
    if (!prepared.ok) {
      return {
        http: null,
        outcome: { kind: 'error', error: prepared.error },
      };
    }

    const { payload, 'copilot.rawModelId': _consumedRawModelId, ...forward } = facts;
    return await finishCopilotDial(
      options.op,
      facts.upstream,
      facts.model,
      payload,
      prepared.value,
      request => scope.next({ ...forward, ...request }),
      scope,
    );
  },
});
