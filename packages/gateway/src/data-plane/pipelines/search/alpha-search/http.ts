import { alphaSearchSpace, type AlphaSearchLocalBatch } from './lib/facts.ts';
import { filterAlphaSearchHeaders } from './stages/filter-headers.ts';
import { localExecuteAlphaSearch } from './stages/local-execute.ts';
import { parseAlphaSearch } from './stages/parse.ts';
import { createRouteAlphaSearchStage } from './stages/route.ts';
import type {
  CandidateEntry,
  GatewayHttpRequestFacts,
  HttpResponseExit,
  SelectedCandidate,
  UsageObservation,
} from '../../common/facts.ts';
import { operationTargetsFor } from '../../common/lib/plugins.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import { createDispatchProviderStage } from '../../common/stages/dispatch-provider.ts';
import { createEncodeJsonStage } from '../../common/stages/encode-json.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = alphaSearchSpace;

export const createAlphaSearchHttpPipeline = (
  plugins: readonly UpstreamPlugin[],
): Pipeline<GatewayHttpRequestFacts, HttpResponseExit, GatewayServices> => {
  const providerTargets = operationTargetsFor(plugins, 'alphaSearch');
  const upstreamEntry = {
    'http.headers': required<HttpHeaders>(),
    candidates: required<readonly CandidateEntry[]>(),
    payload: required<JsonObject>(),
  };
  const upstreamExit = {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'alphaSearch'>>(),
    candidate: required<SelectedCandidate>(),
    usage: required<Deferred<UsageObservation>>(),
  };
  const upstream = Object.keys(providerTargets).length > 0
    ? compose('alphaSearch.upstream', {
        entry: upstreamEntry,
        exit: upstreamExit,
        stages: [
          createFailoverStage<'alphaSearch'>({ name: 'alphaSearch.failover' }),
          createComputeUsageStage<'alphaSearch'>({
            name: 'alphaSearch.compute-usage',
            emptyBillable: true,
          }),
          filterAlphaSearchHeaders,
        ],
        ending: createDispatchProviderStage('alphaSearch'),
        targets: providerTargets,
      })
    : compose('alphaSearch.upstream', {
        entry: upstreamEntry,
        exit: upstreamExit,
        stages: [
          createFailoverStage<'alphaSearch'>({ name: 'alphaSearch.failover' }),
          createComputeUsageStage<'alphaSearch'>({
            name: 'alphaSearch.compute-usage',
            emptyBillable: true,
          }),
          filterAlphaSearchHeaders,
        ],
        ending: createUnsupportedProviderStage('alphaSearch'),
      });

  const local = compose('alphaSearch.local', {
    entry: {
      alphaSearchBatch: required<AlphaSearchLocalBatch>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'alphaSearch'>>(),
    },
    stages: [],
    ending: localExecuteAlphaSearch,
  });

  return compose('alphaSearch.http', {
    entry: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      candidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<UsageObservation>>(),
    },
    stages: [
      parseAlphaSearch,
      createEncodeJsonStage<'alphaSearch'>({ name: 'alphaSearch.encode' }),
    ],
    ending: createRouteAlphaSearchStage(providerTargets),
    targets: { upstream, local },
  });
};
