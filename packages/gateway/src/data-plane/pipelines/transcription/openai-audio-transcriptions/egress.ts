import { measureOpenAIAudioTranscriptionUsage } from './lib/usage.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../../common/facts.ts';
import { parseJsonBytes } from '../../common/lib/body-reader.ts';
import { requestOnlyUsageMeasurement } from '../../common/lib/usage-normalization.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createComputeUsageStage, type ExtractedUsage } from '../../common/stages/compute-usage.ts';
import {
  createDispatchUpstreamStage,
  providerTargetsForOperation,
} from '../../common/stages/dispatch-upstream.ts';
import { createMeasurePerformanceStage } from '../../common/stages/measure-performance.ts';
import { recordUsageStage } from '../../common/stages/record-usage.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import { isJsonMediaType } from '@floway-dev/protocols/common';
import {
  isOpenAIAudioTranscriptionDoneEvent,
  type OpenAIAudioTranscriptionsPayload,
} from '@floway-dev/protocols/openai-audio';
import type { UpstreamKind, UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

export interface OpenAIAudioTranscriptionsEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly candidate: ModelCandidate;
  readonly payload: OpenAIAudioTranscriptionsPayload;
}

export interface OpenAIAudioTranscriptionsEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiAudioTranscriptions'>;
  readonly usage: Deferred<readonly UsageEntry[]>;
}

export type OpenAIAudioTranscriptionsEgressPipeline = Pipeline<
  OpenAIAudioTranscriptionsEgressEntry,
  OpenAIAudioTranscriptionsEgressExit,
  GatewayServices,
  keyof OpenAIAudioTranscriptionsEgressEntry,
  keyof OpenAIAudioTranscriptionsEgressExit
>;

const extractScalarTranscriptionUsage = (
  bytes: Uint8Array,
  http: HttpResponseFact | null,
  warn: (message: string) => void,
): ExtractedUsage => {
  const contentType = http !== null ? getHeader(http.headers, 'content-type') : undefined;
  if (!isJsonMediaType(contentType)) {
    return { billableUsage: null, measurement: requestOnlyUsageMeasurement() };
  }
  const parsed = parseJsonBytes(bytes);
  if (!parsed.ok) {
    warn(
      `audio-transcription: failed to parse 2xx upstream body for /audio/transcriptions; usage row will be request-only: ${parsed.message}`,
    );
    return { billableUsage: null, measurement: requestOnlyUsageMeasurement() };
  }
  return {
    billableUsage: null,
    measurement: measureOpenAIAudioTranscriptionUsage(parsed.value, warn),
  };
};

export const createOpenAIAudioTranscriptionsEgressPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): OpenAIAudioTranscriptionsEgressPipeline =>
  gatewayOperationFacts<'openaiAudioTranscriptions'>().compose('transcription:openai-audio-transcriptions:egress', {
    entry: {
      'http.headers': required<HttpHeaders>(),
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
      createComputeUsageStage<'openaiAudioTranscriptions'>({
        name: 'compute-usage:openai-audio-transcriptions',
        extractFromResult: (bytes, context) => extractScalarTranscriptionUsage(bytes, context.http, context.warn),
        createStreamReader: context => item => (
          isOpenAIAudioTranscriptionDoneEvent(item.data)
            ? { billableUsage: null, measurement: measureOpenAIAudioTranscriptionUsage(item.data, context.warn) }
            : null
        ),
      }),
    ],
    ending: createDispatchUpstreamStage<'openaiAudioTranscriptions'>({
      name: 'dispatch-upstream:openai-audio-transcriptions',
    }),
    targets: providerTargetsForOperation(plugins, 'openaiAudioTranscriptions'),
  });
