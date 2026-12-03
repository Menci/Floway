import { gatewayOperationFacts } from '../../../common/facts.ts';
import { createSubRequestServices } from '../../../common/services.ts';
import { loadWebSearchConfig } from '../../common/lib/config.ts';
import {
  assertLocalWebSearchSupport,
  executeOperationToText,
  isSearchResponseLength,
  parseWebSearchOperations,
  startBatchFetch,
  UnsupportedLocalWebSearchFeatureError,
  type WebSearchExecutionSession,
} from '../../common/lib/operations.ts';
import { localWebSearchFetchPageEntry } from '../../local-web-search-fetch-page/operation.ts';
import { localWebSearchQueryEntry } from '../../local-web-search-query/operation.ts';
import { alphaSearchOperationFacts } from '../lib/facts.ts';
import {
  filtersFromAlphaSearchSettings,
  type AlphaSearchRequest,
} from '../lib/request-schema.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const alphaSearchDispatchStage = gatewayOperationFacts<'alphaSearch'>().defineStage({
  name: 'dispatch:alpha-search',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      payload: required<JsonObject>(),
    },
  },
  into: {
    passthrough: {
      target: alphaSearchOperationFacts,
      request: {
        provides: {
          'http.headers': required<HttpHeaders>(),
          requestedModel: required<string>(),
          upstreamId: required<string>(),
        },
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'alphaSearch'>>(),
        },
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'alphaSearch'>>(),
    },
  },
  execute: async (facts, scope) => {
    const webSearchConfig = await loadWebSearchConfig(scope.services.gatewayRepo);

    if (webSearchConfig.passthroughOpenAiSearch.enabled) {
      const turnMetadata = getHeader(facts['http.headers'], 'x-codex-turn-metadata');
      const passthroughHeaders: HttpHeaders = turnMetadata !== undefined
        ? [['x-codex-turn-metadata', turnMetadata]]
        : [];
      scope.services.dump?.requestedModel(webSearchConfig.passthroughOpenAiSearch.model);
      return await scope.into.passthrough({
        ...facts,
        'http.headers': passthroughHeaders,
        requestedModel: webSearchConfig.passthroughOpenAiSearch.model,
        upstreamId: webSearchConfig.passthroughOpenAiSearch.upstreamId,
      });
    }

    const localResult = (output: string): {
      readonly http: HttpResponseFact | null;
      readonly outcome: UpstreamOutcome<'alphaSearch'>;
    } => ({
      http: null,
      outcome: {
        kind: 'result',
        value: { encrypted_output: null, output },
      },
    });

    const body = facts.payload as AlphaSearchRequest;
    const commands = body.commands ?? {};
    try {
      assertLocalWebSearchSupport(commands);
    } catch (error) {
      if (error instanceof UnsupportedLocalWebSearchFeatureError) {
        return localResult(error.message);
      }
      throw error;
    }

    const parsed = parseWebSearchOperations(commands);
    if (parsed.kind !== 'ops' || parsed.ops.length === 0) {
      return localResult(
        'No web search commands were provided. Populate at least one of `search_query`, `open`, or `find`.',
      );
    }

    if (scope.signal.aborted) {
      const outcome: UpstreamOutcome<'alphaSearch'> = {
        kind: 'error',
        error: {
          source: 'local',
          status: 499,
          body: {
            error: {
              type: 'cancelled',
              message: 'Request aborted.',
            },
          },
        },
      };
      return {
        http: null,
        outcome,
      };
    }

    const subServices = createSubRequestServices(scope.services);
    const responseLength = commands.response_length;

    // Track in-flight sub-request calls so a panic in one parallel branch
    // immediately aborts its siblings and every child call is settled and
    // discarded before this stage exits.
    const activeCalls = new Set<Promise<unknown>>();
    let aborted = false;
    let exiting = false;
    let abortReason: unknown;

    const abortSiblings = (reason: unknown): void => {
      if (aborted) return;
      aborted = true;
      abortReason = reason;
      if (exiting) return;
      for (const active of [...activeCalls]) {
        scope.abort(active, reason);
      }
    };

    const runSubRequest = async <T extends { readonly result: unknown }>(
      start: () => Promise<T>,
    ): Promise<T['result']> => {
      if (aborted) throw abortReason;
      const call = start();
      activeCalls.add(call);
      try {
        const answer = await call;
        if (!exiting && activeCalls.delete(call)) {
          scope.discard(call);
        }
        return answer.result;
      } catch (panic) {
        if (!exiting && activeCalls.delete(call)) {
          scope.abort(call, panic).discard();
        }
        abortSiblings(panic);
        throw panic;
      }
    };

    const session: WebSearchExecutionSession = {
      ...(isSearchResponseLength(responseLength) ? { responseLength } : {}),
      executeSearch: async request => await runSubRequest(() =>
        scope.run(localWebSearchQueryEntry, { request }, { services: subServices })),
      executeFetchPage: async request => await runSubRequest(() =>
        scope.run(localWebSearchFetchPageEntry, { request }, { services: subServices })),
      filters: filtersFromAlphaSearchSettings(body.settings),
      pageCache: subServices.localWebSearch.pageCache,
      includeSearchActionSources: false,
      signal: scope.signal,
    };

    let blocks: string[];
    try {
      const batch = await startBatchFetch(parsed, session);
      const settled = await Promise.allSettled(parsed.ops.map(op => executeOperationToText(op, session, batch)));
      const firstRejected = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected');
      if (firstRejected !== undefined) {
        throw firstRejected.reason;
      }
      blocks = settled.map(item => (item as PromiseFulfilledResult<string>).value);
    } catch (panic) {
      exiting = true;
      for (const active of [...activeCalls]) {
        scope.abort(active, panic).discard();
      }
      activeCalls.clear();
      throw panic;
    }
    exiting = true;

    return localResult(blocks.join('\n\n'));
  },
});
