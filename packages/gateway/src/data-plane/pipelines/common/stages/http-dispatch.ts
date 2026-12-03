import {
  gatewayBaseFacts,
  type SelectedCandidate,
  type UsageEntry,
} from '../facts.ts';
import { encodeUtf8 } from '../lib/body-reader.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';

const NOT_FOUND_HEADERS: HttpHeaders = [['content-type', 'application/json']];

export type MatchDataPlaneHttpRoute = (method: string, pathname: string) => { readonly id: string } | null;

export const createHttpDispatchStage = (matchRoute: MatchDataPlaneHttpRoute) =>
  gatewayBaseFacts.defineStage({
    name: 'http-dispatch',
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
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
      const route = matchRoute(facts['http.method'], new URL(facts['http.url']).pathname);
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
