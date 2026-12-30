import {
  abortedOperationStreamReason,
  frameSseStream,
  isAbortedOperationStreamError,
  operationStreamErrorToError,
  renderOperationErrorResponse,
  type GatewayServices,
  type InboundHttpFramedValue,
} from '../../../common/index.ts';
import {
  encodeOpenAISseFailure,
  wrapNonJsonApiError,
} from '../../../common/lib/openai-errors.ts';
import {
  carryResources,
  createStream,
  defineStep,
  err,
  getHeader,
  ok,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import {
  eventFrame,
  isEventStreamMediaType,
  openaiErrorPayloadMessage,
} from '@floway-dev/protocols/common';
import type { OpenAIAudioSpeechStreamItem } from '@floway-dev/protocols/openai-audio';
import type { AbortedFailure, ProtocolOperationResult } from '@floway-dev/upstream';

export const encodeOpenAIAudioSpeechResponseStage = defineStep({
  name: 'gateway:openai-audio-speech:encode-protocol-response',
  services: service<GatewayServices>(),
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiAudioSpeech'>>(),
    },
    consumes: ['response'],
    provides: {
      'inbound.http.framed': required<InboundHttpFramedValue>(),
    },
  },
  execute: async (req, scope) => {
    const { response, ...rest } = await scope.next(req);
    if (!response.ok) {
      return {
        ...rest,
        'inbound.http.framed': renderOperationErrorResponse(response.error, {
          wrapNonJson: wrapNonJsonApiError,
        }),
      };
    }

    const { head, body } = response.value;
    const isSse = isEventStreamMediaType(getHeader(head.headers, 'content-type'));

    if (isSse) {
      const sseStream = frameSseStream<OpenAIAudioSpeechStreamItem>(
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
      );
      return {
        ...rest,
        'inbound.http.framed': carryResources(
          {
            head,
            body: { kind: 'sse' as const, stream: sseStream },
          },
          sseStream,
        ),
      };
    }

    const audioStream = createStream<Result<Uint8Array, AbortedFailure>, typeof scope>(
      scope,
      producer => (async function* () {
        const reader = producer.open(body);
        try {
          for await (const item of reader) {
            if (!item.ok) {
              if (isAbortedOperationStreamError(item.error) || producer.signal.aborted) {
                const reason = abortedOperationStreamReason(item.error) ?? producer.signal.reason;
                yield err(reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason });
                return;
              }
              const failure = operationStreamErrorToError(item.error);
              producer.services.dump?.failed(failure);
              throw failure;
            }
            if (item.value.kind !== 'audio') {
              throw new Error('Received SSE item on a raw OpenAI Audio Speech byte stream');
            }
            yield ok(item.value.chunk);
          }
        } finally {
          reader.discard();
        }
      })(),
      { moveResources: [body] },
    );

    return {
      ...rest,
      'inbound.http.framed': carryResources(
        {
          head,
          body: { kind: 'bytes-stream' as const, stream: audioStream },
        },
        audioStream,
      ),
    };
  },
});
