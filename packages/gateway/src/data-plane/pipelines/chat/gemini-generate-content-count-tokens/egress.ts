import { shapeGeminiGenerateContentCountTokensStage } from './stages/shape.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import {
  createProviderDispatchStage,
  providerTargetsForOperation,
} from '../../common/stages/provider-dispatch.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Pipeline } from '@floway-dev/pipeline';
import type {
  UpstreamKind,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamPlugin,
} from '@floway-dev/upstream';

export interface GeminiGenerateContentCountTokensEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly candidate: ModelCandidate;
  readonly payload: UpstreamPayload<'geminiGenerateContentCountTokens'>;
}

export interface GeminiGenerateContentCountTokensEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'geminiGenerateContentCountTokens'>;
}

export type GeminiGenerateContentCountTokensEgressPipeline = Pipeline<
  GeminiGenerateContentCountTokensEgressEntry,
  GeminiGenerateContentCountTokensEgressExit,
  GatewayServices,
  keyof GeminiGenerateContentCountTokensEgressEntry,
  keyof GeminiGenerateContentCountTokensEgressExit
>;

// Token counting is non-billable and excluded from chat performance metrics, so
// egress mounts only native request shaping and provider dispatch.
export const createGeminiGenerateContentCountTokensEgressPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): GeminiGenerateContentCountTokensEgressPipeline =>
  gatewayOperationFacts<'geminiGenerateContentCountTokens'>().compose(
    'chat:gemini-generate-content-count-tokens:egress',
    {
      entry: {
        'http.headers': required<HttpHeaders>(),
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<'geminiGenerateContentCountTokens'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
      },
      stages: [shapeGeminiGenerateContentCountTokensStage],
      ending: createProviderDispatchStage<'geminiGenerateContentCountTokens'>({
        name: 'provider-dispatch:gemini-generate-content-count-tokens',
      }),
      targets: providerTargetsForOperation(plugins, 'geminiGenerateContentCountTokens'),
    },
  );
