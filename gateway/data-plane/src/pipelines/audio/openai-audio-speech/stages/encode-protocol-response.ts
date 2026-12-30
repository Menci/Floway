import {
  filterResponseHeaders,
  renderOperationErrorResponse,
  type GatewayServices,
  type InboundHttpResponseValue,
} from '../../../common/index.ts';
import {
  encodeBufferedHttpResponseValue,
  encodeRawByteStream,
  inboundHttpResponseValue,
  sseResponseHeaders,
} from '../../../common/lib/http-response.ts';
import {
  encodeOpenAISseFailure,
  wrapNonJsonApiError,
} from '../../../common/lib/openai-errors.ts';
import {
  encodeSseByteStream,
  SSE_COMMENT_KEEP_ALIVE_FRAME,
} from '../../../common/lib/sse-stream.ts';
import {
  defineStep,
  getHeader,
  optional,
  required,
  service,
  setHeader,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  isEventStreamMediaType,
  openaiErrorPayloadMessage,
} from '@floway-dev/protocols/common';
import type { OpenAIAudioSpeechStreamItem } from '@floway-dev/protocols/openai-audio';
import type { ProtocolOperationResult } from '@floway-dev/upstream';

export const encodeOpenAIAudioSpeechResponseStage = defineStep({
  name: 'gateway:openai-audio-speech:encode-protocol-response',
  services: service<GatewayServices>(),
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiAudioSpeech'>>(),
      'inbound.http.earlyStreamCommitted': optional<boolean>(),
    },
    consumes: ['response', 'inbound.http.earlyStreamCommitted'],
    provides: {
      'inbound.http.response': required<InboundHttpResponseValue>(),
    },
  },
  execute: async (req, scope) => {
    const {
      response,
      'inbound.http.earlyStreamCommitted': earlyStreamCommitted,
      ...rest
    } = await scope.next(req);
    if (!response.ok) {
      const rendered = renderOperationErrorResponse(response.error, {
        wrapNonJson: wrapNonJsonApiError,
      });
      return {
        ...rest,
        'inbound.http.response': encodeBufferedHttpResponseValue(rendered.head, rendered.body),
      };
    }

    const { head, body } = response.value;
    const isSse = earlyStreamCommitted === true
      || isEventStreamMediaType(getHeader(head.headers, 'content-type'));

    if (isSse) {
      const baseSseHeaders = sseResponseHeaders(head.headers);
      const headers = earlyStreamCommitted === true
        ? setHeader(baseSseHeaders, 'x-accel-buffering', 'no')
        : baseSseHeaders;
      const sseStream = encodeSseByteStream<OpenAIAudioSpeechStreamItem>(
        scope,
        body,
        () => ({
          panicLogMessage: 'Mid-stream panic while encoding OpenAI Audio Speech SSE',
          onEvent: (item, producer) => {
            if (item.kind !== 'sse') {
              throw new Error('Received raw audio chunk on an OpenAI Audio Speech SSE stream');
            }
            producer.services.dump?.frame(eventFrame(item.event));
            if (openaiErrorPayloadMessage(item.event) !== null) {
              producer.services.dump?.failed('Upstream SSE reported an error');
            }
            return [item.frame];
          },
          onError: (error, producer) => [encodeOpenAISseFailure(error, producer.services.dump)],
        }),
        SSE_COMMENT_KEEP_ALIVE_FRAME,
        { flushOnStart: earlyStreamCommitted === true },
      );
      return {
        ...rest,
        'inbound.http.response': inboundHttpResponseValue({ status: head.status, headers }, sseStream),
      };
    }

    const audioStream = encodeRawByteStream(
      scope,
      body,
      'Mid-stream panic while encoding OpenAI Audio Speech audio stream',
      item => {
        if (item.kind !== 'audio') {
          throw new Error('Received SSE item on a raw OpenAI Audio Speech byte stream');
        }
        return item.chunk;
      },
    );

    return {
      ...rest,
      'inbound.http.response': inboundHttpResponseValue(
        { status: head.status, headers: filterResponseHeaders(head.headers) },
        audioStream,
      ),
    };
  },
});
