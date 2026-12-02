import { matchDataPlaneHttpRoute } from '../../../http/routes-table.ts';
import {
  gatewayBaseFacts,
  type GatewayAuth,
  type SelectedCandidate,
  type UsageEntry,
} from '../facts.ts';
import { encodeUtf8 } from '../lib/body-reader.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';

const NOT_FOUND_HEADERS: HttpHeaders = [['content-type', 'application/json']];

export const httpDispatchStage = gatewayBaseFacts.defineStage({
  name: 'http-dispatch',
  request: {
    needs: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
      auth: required<GatewayAuth>(),
    },
  },
  into: {
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      selectedCandidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<readonly UsageEntry[]>>(),
    },
  },
  execute: async (facts, scope) => {
    const route = matchDataPlaneHttpRoute(facts['http.method'], new URL(facts['http.url']).pathname);
    const target = route !== null ? scope.into[route.id] : undefined;
    if (target === undefined) {
      return {
        http: {
          status: 404,
          headers: NOT_FOUND_HEADERS,
          body: encodeUtf8(JSON.stringify({
            error: {
              message: 'Not Found',
              type: 'invalid_request_error',
            },
          })),
          startedAt: performance.now(),
        },
      };
    }

    return await target(facts);
  },
});
