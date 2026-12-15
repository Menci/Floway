import {
  collectOperationStreamResponse,
  protocolError,
  type GatewayServices,
  type StreamCollector,
} from '../../../common/index.ts';
import { openaiInternalErrorPayload } from '../../../common/lib/openai-errors.ts';
import {
  defineStep,
  isStream,
  ok,
  required,
  service,
  type Err,
} from '@floway-dev/pipeline';
import {
  isJsonObject,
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

const httpStatusForOpenAIErrorBody = (errorObj: Readonly<Record<string, unknown>>): number => {
  const providerFields = isJsonObject(errorObj.provider_specific_fields)
    ? errorObj.provider_specific_fields
    : undefined;
  const providerCode = providerFields?.code;
  if (typeof providerCode === 'number' && Number.isInteger(providerCode) && providerCode >= 400 && providerCode <= 599) {
    return providerCode;
  }
  const code = typeof errorObj.code === 'string' ? errorObj.code : undefined;
  if (code === 'content_policy_violation' || code === 'moderation_blocked' || code === 'invalid_prompt') {
    return 400;
  }
  if (code === 'rate_limit_exceeded') return 429;
  switch (errorObj.type) {
  case 'invalid_request_error': return 400;
  case 'authentication_error': return 401;
  case 'permission_error': return 403;
  case 'not_found_error': return 404;
  case 'conflict_error': return 409;
  case 'rate_limit_error': return 429;
  case 'overloaded_error': return 503;
  default: return 502;
  }
};

const inBandErrorToProtocolError = (
  event: OpenAIImagesStreamEvent,
  head: HttpResponseHead,
): Err<OperationError<OpenAIErrorBodyEx>> => {
  if (isJsonObject(event.error)) {
    const status = httpStatusForOpenAIErrorBody(event.error);
    return protocolError(status, { error: event.error as OpenAIErrorBodyEx['error'] }, head.headers);
  }
  const message = openaiErrorPayloadMessage(event) ?? 'Image upstream stream reported an error.';
  return protocolError(502, openaiErrorBody(message, 'server_error'), head.headers);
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
