import {
  billableUsageFromGeminiEventSafe,
  isGeminiGenerateContentOutputEvent,
} from './lib/usage.ts';
import { shapeGeminiGenerateContentStage } from './stages/shape.ts';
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
import { createGeminiGenerateContentCompletenessValidator } from '../common/lib/stream-completeness.ts';
import { createStreamCompletenessStage } from '../common/stages/stream-completeness.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import {
  createGeminiGenerateContentCandidateCompletion,
  isGeminiGenerateContentPromptBlockReason,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface GeminiGenerateContentEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly candidate: ModelCandidate;
  readonly payload: UpstreamPayload<'geminiGenerateContent'>;
}

export interface GeminiGenerateContentEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'geminiGenerateContent'>;
  readonly usage: Deferred<readonly UsageEntry[]>;
}

export type GeminiGenerateContentEgressPipeline = Pipeline<
  GeminiGenerateContentEgressEntry,
  GeminiGenerateContentEgressExit,
  GatewayServices,
  keyof GeminiGenerateContentEgressEntry,
  keyof GeminiGenerateContentEgressExit
>;

// Gemini wire errors travel as terminal `Err` items from `decodeGeminiGenerateContentStream`.
// `promptFeedback.blockReason` terminates the stream monotonically, while candidate
// completion tracks every observed candidate index across chunks so multi-candidate
// streams are not marked complete before all observed candidates finish.
const isGeminiPromptBlockedEvent = (event: GeminiGenerateContentStreamEvent): boolean =>
  'promptFeedback' in event && isGeminiGenerateContentPromptBlockReason(event.promptFeedback?.blockReason);

const createGeminiTerminalCompleteObserver = (): ((event: GeminiGenerateContentStreamEvent) => boolean) => {
  const completion = createGeminiGenerateContentCandidateCompletion();
  return event => {
    completion.observe(event);
    return completion.isComplete();
  };
};

export const createGeminiGenerateContentEgressPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): GeminiGenerateContentEgressPipeline =>
  gatewayOperationFacts<'geminiGenerateContent'>().compose('chat:gemini-generate-content:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
      usage: required<Deferred<readonly UsageEntry[]>>(),
    },
    stages: [
      recordUsageStage,
      createMeasurePerformanceStage<'geminiGenerateContent'>({
        operation: 'chat',
        isFirstOutputToken: isGeminiGenerateContentOutputEvent,
        isTerminalComplete: isGeminiPromptBlockedEvent,
        createTerminalCompleteObserver: createGeminiTerminalCompleteObserver,
      }),
      createComputeUsageStage<'geminiGenerateContent'>({
        name: 'compute-usage:gemini-generate-content',
        createStreamReader: context => event => {
          const billableUsage = billableUsageFromGeminiEventSafe(event, context.warn);
          return billableUsage === null ? null : { billableUsage };
        },
      }),
      createStreamCompletenessStage<'geminiGenerateContent'>({
        name: 'stream-completeness:gemini-generate-content',
        createValidator: () => createGeminiGenerateContentCompletenessValidator(),
      }),
      shapeGeminiGenerateContentStage,
    ],
    ending: createDispatchUpstreamStage<'geminiGenerateContent'>({
      name: 'dispatch-upstream:gemini-generate-content',
    }),
    targets: providerTargetsForOperation(plugins, 'geminiGenerateContent'),
  });
