import {
  assertLocalWebSearchSupport,
  isSearchResponseLength,
  parseWebSearchOperations,
  UnsupportedLocalWebSearchFeatureError,
} from '../../../../../tools/web-search/operations.ts';
import { resolveModelCandidates } from '../../../../../upstreams/resolution.ts';
import type { CandidateEntry, SelectedCandidate, UsageObservation } from '../../../common/facts.ts';
import { localHttpHead, openaiErrorPayload } from '../../../common/lib/errors.ts';
import { alphaSearchSpace, type AlphaSearchLocalBatch } from '../lib/facts.ts';
import { alphaSearchRequestSchema, filtersFromSettings } from '../lib/request.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import {
  toUpstreamModelSnapshot,
  toUpstreamSnapshot,
  type UpstreamOutcome,
  type UpstreamPipeline,
  type UpstreamServices,
} from '@floway-dev/upstream';

const localError = (status: number | null, error: unknown) => ({
  http: status === null ? null : localHttpHead(status),
  outcome: { kind: 'error' as const, source: 'local' as const, error },
});

const localOutput = (output: string) => ({
  http: localHttpHead(200),
  outcome: { kind: 'result' as const, result: { encrypted_output: null, output } },
});

const { defineStage } = alphaSearchSpace;

export const createRouteAlphaSearchStage = (
  providerTargets: Readonly<Record<string, UpstreamPipeline<'alphaSearch', UpstreamServices>>>,
) =>
  defineStage({
    name: 'alphaSearch.route',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        'serve.startedAt': required<number>(),
        payload: required<JsonObject>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'alphaSearch'>>(),
      },
    },
    into: {
      upstream: {
        request: {
          needs: {
            'http.headers': required<HttpHeaders>(),
            payload: required<JsonObject>(),
          },
          provides: {
            candidates: required<readonly CandidateEntry[]>(),
          },
          consumes: ['serve.startedAt'],
        },
        response: {
          needs: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'alphaSearch'>>(),
            candidate: required<SelectedCandidate>(),
            usage: required<Deferred<UsageObservation>>(),
          },
          provides: {},
          consumes: [],
        },
      },
      local: {
        request: {
          needs: {},
          provides: {
            alphaSearchBatch: required<AlphaSearchLocalBatch>(),
          },
          consumes: ['http.headers', 'serve.startedAt', 'payload'],
        },
        response: {
          needs: {
            http: required<HttpResponseFact | null>(),
            outcome: required<UpstreamOutcome<'alphaSearch'>>(),
          },
          provides: {},
          consumes: [],
        },
      },
    },
    async execute(facts, scope) {
      const parsed = alphaSearchRequestSchema.safeParse(facts.payload);
      if (!parsed.success) {
        return localError(400, { error: parsed.error.issues[0]?.message ?? 'Invalid input' });
      }

      const config = await scope.services.localWebSearch.passthroughConfiguration();
      if (config.enabled) {
        const { apiKey, subject } = scope.services.auth;
        let candidate: CandidateEntry | undefined;
        if (apiKey.upstreamIds === null || apiKey.upstreamIds.includes(config.upstreamId)) {
          const resolved = await resolveModelCandidates({
            subject,
            upstreamIds: [config.upstreamId],
            randomizeUpstreams: false,
            model: config.model,
            kind: 'chat',
            repo: scope.services.repo,
          });
          const match = resolved.candidates.find(entry => entry.upstream.id === config.upstreamId);
          if (match !== undefined) {
            candidate = {
              upstream: toUpstreamSnapshot(match.upstream),
              model: toUpstreamModelSnapshot(match.model),
              ...(match.rules === undefined ? {} : { rules: match.rules }),
            };
          }
        }
        if (candidate === undefined) {
          return localError(404, openaiErrorPayload('Search model not found.'));
        }
        if (!Object.hasOwn(providerTargets, candidate.upstream.kind)) {
          throw new Error('Selected upstream does not support OpenAI search passthrough');
        }
        const { 'serve.startedAt': _startedAt, ...upstreamFacts } = facts;
        return await scope.into.upstream({ ...upstreamFacts, candidates: [candidate] });
      }

      const { commands = {}, settings } = parsed.data;
      try {
        assertLocalWebSearchSupport(commands);
      } catch (error) {
        if (!(error instanceof UnsupportedLocalWebSearchFeatureError)) throw error;
        return localOutput(error.message);
      }

      const operations = parseWebSearchOperations(commands);
      if (operations.kind !== 'ops' || operations.ops.length === 0) {
        return localOutput(
          'No web search commands were provided. Populate at least one of `search_query`, `open`, or `find`.',
        );
      }

      const length = commands.response_length;
      const {
        'http.headers': _headers,
        'serve.startedAt': _startedAt,
        payload: _payload,
        ...localRest
      } = facts;
      return await scope.into.local({
        ...localRest,
        alphaSearchBatch: {
          operations: operations.ops,
          filters: filtersFromSettings(settings),
          includeSearchActionSources: false,
          ...(isSearchResponseLength(length) ? { responseLength: length } : {}),
        },
      });
    },
  });
