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
  openaiUnsupportedUpstreamError,
  operationErrorToOpenAIErrorEvent,
  renderOpenAIHostError,
} from '../../common/lib/openai-errors.ts';
import { openaiAudioSpeechUsageOptions } from './lib/usage.ts';
import { encodeOpenAIAudioSpeechResponseStage } from './stages/encode-protocol-response.ts';
import { parseOpenAIAudioSpeechHttpStage } from './stages/parse-http.ts';
import { compose } from '@floway-dev/pipeline';
import { openaiErrorPayloadMessage, sseFrame } from '@floway-dev/protocols/common';
import { isOpenAIAudioSpeechDeltaEvent } from '@floway-dev/protocols/openai-audio';
import { protocolOpSpaces } from '@floway-dev/upstream';

const SOURCE_API = '/audio/speech';

export const openaiAudioSpeechRoute = defineHttpRoute(
  anchors => compose({
    name: 'gateway:openai-audio-speech',
    spaces: [gatewaySpace, protocolOpSpaces.openaiAudioSpeech],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      ...anchors.beforeReadBody,
      readHttpRequestStage,
      parseOpenAIAudioSpeechHttpStage,
      ...anchors.afterParse,
      encodeOpenAIAudioSpeechResponseStage,
      createEarlyStreamStage('openaiAudioSpeech', {
        toErrorEvent: error => {
          const payload = operationErrorToOpenAIErrorEvent(error);
          return { kind: 'sse' as const, frame: sseFrame(JSON.stringify(payload)), event: payload };
        },
      }),
      createResolveCandidatesStage({
        kind: 'speech',
        supports: candidate => candidate.model.endpoints.openaiAudioSpeech !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the ${SOURCE_API} endpoint.`),
      }),
      ...anchors.afterRouting,
      runFailoverStage,
      ...anchors.perAttempt,
      createRetainOnClientDisconnectStage('openaiAudioSpeech'),
      createRecordMeteringStage('openaiAudioSpeech', {
        operation: 'audio_speech',
        isFirstOutputToken: item => (
          item.kind === 'audio'
            ? item.chunk.byteLength > 0
            : isOpenAIAudioSpeechDeltaEvent(item.event)
        ),
        isInBandError: item => item.kind === 'sse' && openaiErrorPayloadMessage(item.event) !== null,
        usage: openaiAudioSpeechUsageOptions,
      }),
      createDispatchUpstreamStage('openaiAudioSpeech', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiAudioSpeech'),
      }),
    ],
  }),
  renderOpenAIHostError,
);
