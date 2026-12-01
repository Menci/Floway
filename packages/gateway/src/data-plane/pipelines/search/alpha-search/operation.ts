import { alphaSearchSpace, type AlphaSearchLocalBatch } from './lib/facts.ts';
import { filterAlphaSearchHeaders } from './stages/filter-headers.ts';
import { localExecuteAlphaSearch } from './stages/local-execute.ts';
import { createRouteAlphaSearchStage } from './stages/route.ts';
import type { CandidateEntry, SelectedCandidate, UsageObservation } from '../../common/facts.ts';
import { operationTargetsFor } from '../../common/lib/plugins.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import { createDispatchProviderStage } from '../../common/stages/dispatch-provider.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred, type Entry } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = alphaSearchSpace;

export interface AlphaSearchOperationEntry {
  readonly 'http.headers': HttpHeaders;
  readonly 'serve.startedAt': number;
  readonly payload: JsonObject;
}

export interface AlphaSearchOperationExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'alphaSearch'>;
  readonly candidate?: SelectedCandidate;
  readonly usage?: Deferred<UsageObservation>;
}

export const createAlphaSearchOperation = (
  plugins: readonly UpstreamPlugin[],
): Entry<AlphaSearchOperationEntry, AlphaSearchOperationExit, GatewayServices> => {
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

  return asEntry(compose('alphaSearch.operation', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      'serve.startedAt': required<number>(),
      payload: required<JsonObject>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'alphaSearch'>>(),
      candidate: optional<SelectedCandidate>(),
      usage: optional<Deferred<UsageObservation>>(),
    },
    stages: [],
    ending: createRouteAlphaSearchStage(providerTargets),
    targets: { upstream, local },
  }));
};
