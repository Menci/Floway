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

export const createDispatchProviderStage = <Op extends UpstreamOperation>(operation: Op) => {
  const { defineStage } = upstreamFactsFor<Op>();
  return defineStage({
    name: `${operation}.dispatch-provider`,
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<Op>>(),
      },
    },
    into: {
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<UpstreamPayload<Op>>(),
        },
        provides: {},
        consumes: [],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<Op>>(),
          usageModelKey: optional<string>(),
        },
        provides: {},
        consumes: [],
      },
    },
    async execute(facts, scope) {
      const kind = facts.upstream.kind;
      const target = Object.hasOwn(scope.into, kind) ? scope.into[kind] : undefined;
      if (target === undefined) {
        throw new Error(`Upstream kind "${kind}" does not support operation "${operation}"`);
      }
      return await target(facts);
    },
  });
};
