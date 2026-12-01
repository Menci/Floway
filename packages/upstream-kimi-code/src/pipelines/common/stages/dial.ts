import type { HttpHeaders, HttpResponseFact, HttpTransportResult } from '@floway-dev/http';
import { optional, required, type Result } from '@floway-dev/pipeline';
import {
  parseResponse,
  upstreamOperationFacts,
  type ParseResponseConfig,
  type ProtocolError,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamRequestEntry,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface PreparedKimiCodeRequest<Op extends UpstreamOperation> {
  readonly url: string;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array | null;
  readonly parse: ParseResponseConfig<Op>;
  readonly usageModelKey?: string;
}

export const createKimiCodeDialStage = <Op extends UpstreamOperation>(
  name: string,
  prepare: (facts: UpstreamRequestEntry<Op>) => Result<PreparedKimiCodeRequest<Op>, ProtocolError>,
) => upstreamOperationFacts<Op>().defineStage({
  name,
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
    const prepared = prepare(facts);
    if (!prepared.ok) {
      return {
        http: null,
        outcome: { kind: 'error', error: prepared.error },
      };
    }

    const { payload: _consumedPayload, ...forward } = facts;
    const back = await scope.next({
      ...forward,
      'http.url': prepared.value.url,
      'http.method': 'POST',
      'http.headers': prepared.value.headers,
      'http.body': prepared.value.body,
    });
    const { 'http.result': httpResult, ...rest } = back;
    const parsed = await parseResponse<Op>(httpResult, scope, prepared.value.parse);
    const usageModelKey = parsed.outcome.kind !== 'error'
      && prepared.value.usageModelKey !== undefined
      && prepared.value.usageModelKey !== facts.model.upstreamModelId
      ? prepared.value.usageModelKey
      : undefined;

    return {
      ...rest,
      http: parsed.http,
      outcome: parsed.outcome,
      ...(usageModelKey === undefined ? {} : { usageModelKey }),
    };
  },
});
