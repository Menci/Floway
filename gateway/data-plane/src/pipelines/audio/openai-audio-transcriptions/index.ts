import {
  createDispatchUpstreamStage,
  createEarlyStreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRetainOnClientDisconnectStage,
  defineHttpRoute,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  readHttpRequestStage,
  runFailoverStage,
} from '../../common/index.ts';
import {
  localApiError,
  operationErrorToOpenAIErrorEvent,
  renderOpenAIHostError,
  openaiUnsupportedUpstreamError,
} from '../../common/lib/openai-errors.ts';
import { openaiAudioTranscriptionsUsageOptions } from './lib/usage.ts';
import { encodeOpenAIAudioTranscriptionsResponseStage } from './stages/encode-protocol-response.ts';
import { parseOpenAIAudioTranscriptionsHttpStage } from './stages/parse-http.ts';
import { compose } from '@floway-dev/pipeline';
import { openaiErrorPayloadMessage, sseFrame } from '@floway-dev/protocols/common';
import { protocolOpSpaces } from '@floway-dev/upstream';

const SOURCE_API = '/audio/transcriptions';

export const openaiAudioTranscriptionsRoute = defineHttpRoute(
  anchors => compose({
    name: 'gateway:openai-audio-transcriptions',
    spaces: [gatewaySpace, protocolOpSpaces.openaiAudioTranscriptions],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      ...anchors.beforeReadBody,
      readHttpRequestStage,
      parseOpenAIAudioTranscriptionsHttpStage,
      ...anchors.afterParse,
      encodeOpenAIAudioTranscriptionsResponseStage,
      createEarlyStreamStage('openaiAudioTranscriptions', {
        toErrorEvent: error => {
          const payload = operationErrorToOpenAIErrorEvent(error);
          return { frame: sseFrame(JSON.stringify(payload)), event: payload };
        },
      }),
      createResolveCandidatesStage({
        kind: 'transcription',
        supports: candidate => candidate.model.endpoints.openaiAudioTranscriptions !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the ${SOURCE_API} endpoint.`),
      }),
      ...anchors.afterRouting,
      runFailoverStage,
      ...anchors.perAttempt,
      createRetainOnClientDisconnectStage('openaiAudioTranscriptions'),
      createRecordMeteringStage('openaiAudioTranscriptions', {
        operation: 'audio_transcription',
        isInBandError: item => openaiErrorPayloadMessage(item.event) !== null,
        usage: openaiAudioTranscriptionsUsageOptions,
      }),
      createDispatchUpstreamStage('openaiAudioTranscriptions', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiAudioTranscriptions'),
      }),
    ],
  }),
  renderOpenAIHostError,
);
