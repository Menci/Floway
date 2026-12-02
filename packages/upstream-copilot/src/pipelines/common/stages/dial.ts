import { finishCopilotDial, type PreparedCopilotRequest } from '../lib/dial.ts';
import type { HttpHeaders, HttpResponseFact, HttpTransportResult } from '@floway-dev/http';
import { optional, required, type ProducerScope, type Result } from '@floway-dev/pipeline';
import {
  upstreamOperationFacts,
  type ProtocolError,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamRequestEntry,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export type PrepareCopilotRequest<Op extends UpstreamOperation> = (
  facts: UpstreamRequestEntry<Op>,
  scope: ProducerScope<UpstreamServices>,
) => Result<PreparedCopilotRequest<Op>, ProtocolError> | Promise<Result<PreparedCopilotRequest<Op>, ProtocolError>>;

export interface CopilotDialStageOptions<Op extends UpstreamOperation> {
  readonly name: string;
  readonly op: Op;
  readonly prepare: PrepareCopilotRequest<Op>;
}

export const createCopilotDialStage = <Op extends UpstreamOperation>(
  options: CopilotDialStageOptions<Op>,
) => upstreamOperationFacts<Op>().defineStage({
  name: options.name,
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<UpstreamPayload<Op>>(),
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

    const { payload, ...forward } = facts;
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
