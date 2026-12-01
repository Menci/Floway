import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const createUnsupportedProviderStage = <Op extends UpstreamOperation>(operation: Op) => {
  const { defineStage } = upstreamFactsFor<Op>();
  return defineStage({
    name: `${operation}.unsupported-provider`,
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<Op>>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
        usageModelKey: optional<string>(),
      },
    },
    async execute(facts) {
      throw new Error(`Upstream kind "${facts.upstream.kind}" does not support operation "${operation}"`);
    },
  });
};
