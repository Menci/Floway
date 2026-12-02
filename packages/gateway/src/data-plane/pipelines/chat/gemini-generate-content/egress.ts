import { isGeminiGenerateContentOutputEvent } from './lib/usage.ts';
import { computeGeminiGenerateContentUsageStage } from './stages/compute-usage.ts';
import { shapeGeminiGenerateContentStage } from './stages/shape.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import {
  gatewayOperationFacts,
  type GatewayAuth,
  type UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import {
  createProviderDispatchStage,
  providerTargetsForOperation,
} from '../../common/stages/provider-dispatch.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import { createGeminiGenerateContentCompletenessValidator } from '../common/lib/stream-completeness.ts';
import { createStreamCompletenessStage } from '../common/stages/stream-completeness.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import {
  isGeminiGenerateContentErrorEvent,
  isGeminiGenerateContentPromptBlockReason,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface GeminiGenerateContentEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly auth: GatewayAuth;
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

export const createGeminiGenerateContentEgressPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): GeminiGenerateContentEgressPipeline =>
  gatewayOperationFacts<'geminiGenerateContent'>().compose('chat:gemini-generate-content:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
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
        isTerminalComplete: event =>
          !isGeminiGenerateContentErrorEvent(event)
          && 'promptFeedback' in event
          && isGeminiGenerateContentPromptBlockReason(event.promptFeedback?.blockReason),
      }),
      computeGeminiGenerateContentUsageStage,
      createStreamCompletenessStage<'geminiGenerateContent'>({
        name: 'stream-completeness:gemini-generate-content',
        createValidator: () => createGeminiGenerateContentCompletenessValidator(),
      }),
      shapeGeminiGenerateContentStage,
    ],
    ending: createProviderDispatchStage<'geminiGenerateContent'>({
      name: 'provider-dispatch:gemini-generate-content',
    }),
    targets: providerTargetsForOperation(plugins, 'geminiGenerateContent'),
  });
