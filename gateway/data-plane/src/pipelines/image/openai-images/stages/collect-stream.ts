import {
  collectOperationStreamResponse,
  protocolError,
  type GatewayServices,
  type StreamCollector,
} from '../../../common/index.ts';
import {
  openaiErrorHttpStatus,
  openaiInternalErrorPayload,
} from '../../../common/lib/openai-errors.ts';
import { isJsonObject } from '@floway-dev/json-shared';
import {
  defineStep,
  isStream,
  ok,
  required,
  service,
  type Err,
} from '@floway-dev/pipeline';
import {
  openaiErrorBody,
  openaiErrorPayloadMessage,
  type OpenAIErrorBodyEx,
} from '@floway-dev/protocols/common';
import {
  createOpenAIImagesEventAccumulator,
  isOpenAIImagesErrorEvent,
  type OpenAIImagesResultEx,
  type OpenAIImagesStreamEvent,
  type OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import {
  PROTOCOL_OPS,
  type HttpResponseHead,
  type OperationError,
  type ProtocolOperationResult,
  type ProtocolOpMap,
} from '@floway-dev/upstream';

type OpenAIImagesOp = 'openaiImagesGenerations' | 'openaiImagesEdits';

const inBandErrorToProtocolError = (
  event: OpenAIImagesStreamEvent,
  head: HttpResponseHead,
): Err<OperationError<OpenAIErrorBodyEx>> => {
  if (isJsonObject(event.error)) {
    const status = openaiErrorHttpStatus(event.error);
    return protocolError(status, { error: event.error as OpenAIErrorBodyEx['error'] }, head.headers);
  }
  const message = openaiErrorPayloadMessage(event) ?? 'Image upstream stream reported an error.';
  return protocolError(502, openaiErrorBody(message, 'server_error', { code: 'bad_gateway' }), head.headers);
};

const createOpenAIImagesStreamCollector = (
  head: HttpResponseHead,
  dump: GatewayServices['dump'],
): StreamCollector<OpenAIImagesStreamItem, OpenAIImagesResultEx, OperationError<OpenAIErrorBodyEx>> => {
  const accumulator = createOpenAIImagesEventAccumulator();
  let errorEvent: OpenAIImagesStreamEvent | null = null;

  return {
    push: item => {
      if (errorEvent !== null) return;
      if (isOpenAIImagesErrorEvent(item.event)) {
        errorEvent = item.event;
        return;
      }
      accumulator.accept(item.event);
    },
    finish: () => {
      if (errorEvent !== null) {
        const message = openaiErrorPayloadMessage(errorEvent) ?? 'Image upstream stream reported an error.';
        dump?.failed(new Error(message, { cause: errorEvent }));
        return inBandErrorToProtocolError(errorEvent, head);
      }
      const collected = accumulator.result();
      if (collected === null) {
        const message = 'Image upstream stream ended without a completed image.';
        dump?.failed(new Error(message));
        return protocolError(502, openaiErrorBody(message, 'server_error'), head.headers);
      }
      return ok(collected);
    },
  };
};

// Sits above `applyTranslationDumpStage` and `runFailoverStage` so streaming
// image targets (such as translated Gemini GenerateContent) never drain inside
// failover. Native scalar OpenAI Images responses and `stream: true` requests
// pass through untouched.
export const createCollectOpenAIImagesStreamStage = <Op extends OpenAIImagesOp>(
  op: Op,
  wantsStream: (payload: ProtocolOpMap[Op]['request']['payload']) => boolean,
) =>
  defineStep({
    name: `gateway:${PROTOCOL_OPS[op].slug}:collect-stream`,
    services: service<GatewayServices>(),
    request: {
      needs: {
        payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      },
    },
    response: {
      needs: {
        response: required<ProtocolOperationResult<Op>>(),
      },
      provides: {
        response: required<ProtocolOperationResult<Op>>(),
      },
    },
    execute: async (req, scope) => {
      const streaming = wantsStream(req.payload);
      const res = await scope.next(req);
      if (streaming || !res.response.ok || !isStream(res.response.value.body)) {
        return res;
      }
      const collected = await collectOperationStreamResponse<OpenAIImagesStreamItem, OpenAIImagesResultEx>(
        scope,
        {
          ok: true,
          value: {
            head: res.response.value.head,
            body: res.response.value.body,
          },
        },
        {
          createCollector: createOpenAIImagesStreamCollector,
          renderStreamError: cause => protocolError(502, openaiInternalErrorPayload(cause)),
        },
      );
      return {
        ...res,
        response: collected as ProtocolOperationResult<Op>,
      };
    },
  });
