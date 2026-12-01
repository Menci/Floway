import { openaiAudioTranscriptionsComputeUsageStage } from './stages/compute-usage.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts, type GatewayAuth, type UsageEntry } from '../../common/facts.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import {
  createProviderDispatchStage,
  providerTargetsForOperation,
} from '../../common/stages/provider-dispatch.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred } from '@floway-dev/pipeline';
import {
  isOpenAIAudioTranscriptionDoneEvent,
  type OpenAIAudioTranscriptionsPayload,
} from '@floway-dev/protocols/openai-audio';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export const createOpenAIAudioTranscriptionsEgressPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
) => gatewayOperationFacts<'openaiAudioTranscriptions'>().compose('openai-audio-transcriptions:egress', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    auth: required<GatewayAuth>(),
    candidate: required<ModelCandidate>(),
    payload: required<OpenAIAudioTranscriptionsPayload>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiAudioTranscriptions'>>(),
    usage: required<Deferred<readonly UsageEntry[]>>(),
  },
  stages: [
    recordUsageStage,
    createMeasurePerformanceStage<'openaiAudioTranscriptions'>({
      operation: 'audio_transcription',
      isTerminalComplete: item => isOpenAIAudioTranscriptionDoneEvent(item.data),
    }),
    openaiAudioTranscriptionsComputeUsageStage,
  ],
  ending: createProviderDispatchStage<'openaiAudioTranscriptions'>({
    name: 'openai-audio-transcriptions:provider-dispatch',
  }),
  targets: providerTargetsForOperation(plugins, 'openaiAudioTranscriptions'),
});
