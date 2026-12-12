import { openaiAudioTranscriptionsUsageOptions } from './lib/usage.ts';
import { encodeOpenAIAudioTranscriptionsHttpStage } from './stages/encode-http.ts';
import { parseOpenAIAudioTranscriptionsHttpStage } from './stages/parse-http.ts';
import {
  createDispatchUpstreamStage,
  createEarlyStreamHttpStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../common/index.ts';
import {
  formatOpenAIEarlyFailure,
  localApiError,
  renderOpenAIHostError,
  openaiUnsupportedUpstreamError,
} from '../../common/lib/openai-errors.ts';
import { compile, compose } from '@floway-dev/pipeline';
import { openaiErrorPayloadMessage } from '@floway-dev/protocols/common';
import { protocolOpSpaces } from '@floway-dev/upstream';

const SOURCE_API = '/audio/transcriptions';

export const openaiAudioTranscriptionsEntry = {
  entry: compile(compose({
    name: 'gateway:openai-audio-transcriptions',
    spaces: [gatewaySpace, protocolOpSpaces.openaiAudioTranscriptions],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIAudioTranscriptionsHttpStage,
      createEarlyStreamHttpStage('openaiAudioTranscriptions', {
        onNonStreamError: formatOpenAIEarlyFailure,
      }),
      encodeOpenAIAudioTranscriptionsHttpStage,
      createResolveCandidatesStage({
        kind: 'transcription',
        supports: candidate => candidate.model.endpoints.openaiAudioTranscriptions !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the ${SOURCE_API} endpoint.`),
      }),
      runFailoverStage,
      createRecordMeteringStage('openaiAudioTranscriptions', {
        operation: 'audio_transcription',
        isInBandError: item => openaiErrorPayloadMessage(item.event) !== null,
        usage: openaiAudioTranscriptionsUsageOptions,
      }),
      createDispatchUpstreamStage('openaiAudioTranscriptions', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiAudioTranscriptions'),
      }),
    ],
  })),
  renderHostError: renderOpenAIHostError,
};
