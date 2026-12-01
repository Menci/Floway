import { openaiCompletionsUsageOptions } from './lib/usage.ts';
import { encodeOpenAICompletions } from './stages/encode.ts';
import { includeOpenAICompletionsUsage } from './stages/include-usage.ts';
import { parseOpenAICompletions } from './stages/parse.ts';
import {
  gatewayFactsFor,
  type GatewayHttpRequestFacts,
  type HttpResponseExit,
  type SelectedCandidate,
  type UsageObservation,
} from '../../common/facts.ts';
import { isOpenAIErrorPayload, localHttpHead, openaiErrorPayload } from '../../common/lib/errors.ts';
import { operationTargetsFor } from '../../common/lib/plugins.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import { createDiscoverCandidatesStage } from '../../common/stages/discover-candidates.ts';
import { createDispatchProviderStage } from '../../common/stages/dispatch-provider.ts';
import { createFailoverStage } from '../../common/stages/failover.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { storeUsage } from '../../common/stages/store-usage.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = gatewayFactsFor<'openaiCompletions'>();

export const createOpenAICompletionsHttpPipeline = (
  plugins: readonly UpstreamPlugin[],
): Pipeline<GatewayHttpRequestFacts, HttpResponseExit, GatewayServices> => {
  const targets = operationTargetsFor(plugins, 'openaiCompletions');
  const entry = {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
    'serve.startedAt': required<number>(),
  };
  const exit = {
    http: required<HttpResponseFact | null>(),
    usage: optional<Deferred<UsageObservation>>(),
    candidate: optional<SelectedCandidate>(),
  };
  const stages = [
    parseOpenAICompletions,
    encodeOpenAICompletions,
    includeOpenAICompletionsUsage,
    createDiscoverCandidatesStage<'openaiCompletions'>({
      name: 'openaiCompletions.discover-candidates',
      kind: 'chat',
      supports: ({ upstream, model }) =>
        Object.hasOwn(targets, upstream.kind) && model.endpoints.openaiCompletions !== undefined,
      onEmpty: ({ requestedModel, exists }) => ({
        http: localHttpHead(exists ? 400 : 404),
        outcome: {
          kind: 'error',
          source: 'local',
          error: openaiErrorPayload(
            exists
              ? `Model ${requestedModel} does not support the /completions endpoint.`
              : `Model ${requestedModel} is not available on any configured upstream.`,
          ),
        },
      }),
    }),
    createFailoverStage<'openaiCompletions'>({ name: 'openaiCompletions.failover' }),
    createMeasurePerformanceStage<'openaiCompletions'>({
      name: 'openaiCompletions.measure-performance',
      operation: 'text_completion',
      isFirstOutput: event => Array.isArray(event.choices) && event.choices.some(choice => typeof choice.text === 'string' && choice.text.length > 0),
      isInBandErrorEvent: event => isOpenAIErrorPayload(event),
    }),
    storeUsage,
    createComputeUsageStage<'openaiCompletions'>(openaiCompletionsUsageOptions),
  ] as const;
  return Object.keys(targets).length > 0
    ? compose('openaiCompletions.http', {
        entry,
        exit,
        stages,
        ending: createDispatchProviderStage('openaiCompletions'),
        targets,
      })
    : compose('openaiCompletions.http', {
        entry,
        exit,
        stages,
        ending: createUnsupportedProviderStage('openaiCompletions'),
      });
};
