import { billableUsageFromOpenAICompletionsUsage } from './lib/usage.ts';
import { shapeOpenAICompletionsStage } from './stages/shape.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage } from '../../common/stages/compute-usage.ts';
import {
  createDispatchUpstreamStage,
  providerTargetsForOperation,
} from '../../common/stages/dispatch-upstream.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import { isOpenAIUsageOnlyEventShape } from '@floway-dev/protocols/common';
import type {
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface OpenAICompletionsEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly candidate: ModelCandidate;
  readonly payload: UpstreamPayload<'openaiCompletions'>;
}

export interface OpenAICompletionsEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiCompletions'>;
  readonly usage: Deferred<readonly UsageEntry[]>;
}

export type OpenAICompletionsEgressPipeline = Pipeline<
  OpenAICompletionsEgressEntry,
  OpenAICompletionsEgressExit,
  GatewayServices,
  keyof OpenAICompletionsEgressEntry,
  keyof OpenAICompletionsEgressExit
>;

export const createOpenAICompletionsEgressPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): OpenAICompletionsEgressPipeline =>
  gatewayOperationFacts<'openaiCompletions'>().compose('chat:openai-completions:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'openaiCompletions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiCompletions'>>(),
      usage: required<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [
      recordUsageStage,
      createMeasurePerformanceStage<'openaiCompletions'>({
        operation: 'text_completion',
      }),
      createComputeUsageStage<'openaiCompletions'>({
        name: 'compute-usage:openai-completions',
        extractFromResult: (value, context) => {
          const root = value as unknown as {
            readonly usage?: unknown;
            readonly service_tier?: string | null;
          };
          const billableUsage = billableUsageFromOpenAICompletionsUsage(
            root.usage,
            root.service_tier,
            context.candidate.model.enabledFlags.includes('usage-exclusive-cached-tokens'),
            `${context.candidate.upstream.id}/${context.candidate.model.id}`,
            context.warn,
          );
          return billableUsage === null ? null : { billableUsage };
        },
        createStreamReader: context => {
          let usageOnlyBlock: unknown = null;
          let fallbackUsageBlock: unknown = null;
          let serviceTier: string | null | undefined;
          const declaredExclusive = context.candidate.model.enabledFlags.includes('usage-exclusive-cached-tokens');
          const identity = `${context.candidate.upstream.id}/${context.candidate.model.id}`;
          return event => {
            const eventRoot = event as unknown as {
              readonly service_tier?: string | null;
              readonly usage?: unknown;
            };
            let updated = false;
            if (eventRoot.service_tier !== undefined) {
              serviceTier = eventRoot.service_tier;
              updated = true;
            }
            if (isOpenAIUsageOnlyEventShape(event)) {
              usageOnlyBlock = eventRoot.usage;
              updated = true;
            } else if (usageOnlyBlock === null && eventRoot.usage != null) {
              fallbackUsageBlock = eventRoot.usage;
              updated = true;
            }
            if (!updated) return null;
            const observedBlock = usageOnlyBlock ?? fallbackUsageBlock;
            if (observedBlock === null) return null;
            const billableUsage = billableUsageFromOpenAICompletionsUsage(
              observedBlock,
              serviceTier,
              declaredExclusive,
              identity,
              context.warn,
            );
            return billableUsage === null ? null : { billableUsage };
          };
        },
      }),
      shapeOpenAICompletionsStage,
    ],
    ending: createDispatchUpstreamStage<'openaiCompletions'>({
      name: 'dispatch-upstream:openai-completions',
    }),
    targets: providerTargetsForOperation(plugins, 'openaiCompletions'),
  });
