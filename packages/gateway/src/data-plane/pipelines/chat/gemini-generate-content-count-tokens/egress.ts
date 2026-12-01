import { geminiGenerateContentCountTokensSpace } from './lib/facts.ts';
import { prepareGeminiGenerateContentCountTokens } from './stages/prepare.ts';
import type { UsageObservation } from '../../common/facts.ts';
import { operationTargetsFor } from '../../common/lib/plugins.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import { createDispatchProviderStage } from '../../common/stages/dispatch-provider.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentCountTokensPayload } from '@floway-dev/protocols/gemini-generate-content';
import type {
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamPlugin,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface GeminiGenerateContentCountTokensEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModelSnapshot;
  readonly aliasRules?: AliasRules;
  readonly payload: GeminiGenerateContentCountTokensPayload;
}

export interface GeminiGenerateContentCountTokensEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'geminiGenerateContentCountTokens'>;
  readonly usage: Deferred<UsageObservation>;
}

const { compose } = geminiGenerateContentCountTokensSpace;

export const createGeminiGenerateContentCountTokensEgressPipeline = (
  plugins: readonly UpstreamPlugin[],
): Pipeline<
  GeminiGenerateContentCountTokensEgressEntry,
  GeminiGenerateContentCountTokensEgressExit,
  GatewayServices
> => {
  const targets = operationTargetsFor(plugins, 'geminiGenerateContentCountTokens');
  const stages = [
    prepareGeminiGenerateContentCountTokens,
    createMeasurePerformanceStage<'geminiGenerateContentCountTokens'>({
      name: 'geminiGenerateContentCountTokens.measure-performance',
      operation: 'chat',
    }),
    createComputeUsageStage<'geminiGenerateContentCountTokens'>({
      name: 'geminiGenerateContentCountTokens.compute-usage',
      emptyBillable: true,
    }),
  ];
  const entry = {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    aliasRules: optional<AliasRules>(),
    payload: required<GeminiGenerateContentCountTokensPayload>(),
  };
  const exit = {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
    usage: required<Deferred<UsageObservation>>(),
  };
  return Object.keys(targets).length > 0
    ? compose('geminiGenerateContentCountTokens.egress', {
        entry,
        exit,
        stages,
        ending: createDispatchProviderStage('geminiGenerateContentCountTokens'),
        targets,
      })
    : compose('geminiGenerateContentCountTokens.egress', {
        entry,
        exit,
        stages,
        ending: createUnsupportedProviderStage('geminiGenerateContentCountTokens'),
      });
};
