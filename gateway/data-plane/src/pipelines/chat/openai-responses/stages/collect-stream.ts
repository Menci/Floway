import {
  collectOperationStreamResponse,
  createCollectStreamStage,
  protocolError,
  type GatewayServices,
  type InboundProtocolResponse,
  type StreamCollector,
} from '../../../common/index.ts';
import {
  openaiErrorHttpStatus,
  openaiInternalErrorPayload,
} from '../../../common/lib/openai-errors.ts';
import { completeOpenAIResponsesCompaction } from '../lib/compact.ts';
import { isJsonObject } from '@floway-dev/json-shared';
import {
  defineStep,
  ok,
  required,
  service,
} from '@floway-dev/pipeline';
import { eventFrame } from '@floway-dev/protocols/common';
import {
  createOpenAIResponsesEventAccumulator,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

const openaiResponsesErrorHttpStatus = (
  event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>,
): number => {
  const { type: _type, sequence_number: _sequenceNumber, ...fields } = event;
  const payload = ('error' in fields && isJsonObject(fields.error)
    ? fields.error
    : fields) as Readonly<Record<string, unknown>>;
  return openaiErrorHttpStatus(payload);
};

const errorEventWithoutSequence = (
  event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>,
): Record<string, unknown> => {
  const { sequence_number: _sequenceNumber, ...body } = event;
  return body;
};

const createOpenAIResponsesCollector = (
  dump: GatewayServices['dump'],
  options?: { readonly recordFrames?: boolean },
): StreamCollector<OpenAIResponsesStreamEventEx, OpenAIResponsesResultEx> => {
  const recordFrames = options?.recordFrames ?? true;
  const accumulator = createOpenAIResponsesEventAccumulator();

  return {
    push: event => {
      if (recordFrames) dump?.frame(eventFrame(event));
      accumulator.accept(event);
    },
    finish: () => {
      const outcome = accumulator.outcome();
      if (outcome.kind === 'response') {
        if (outcome.response.status === 'failed') {
          dump?.failed('OpenAI Responses response.failed');
        }
        return ok(outcome.response);
      }

      if (outcome.kind === 'error') {
        dump?.failed('message' in outcome.error ? outcome.error.message : outcome.error.error.message);
        return protocolError(
          openaiResponsesErrorHttpStatus(outcome.error),
          errorEventWithoutSequence(outcome.error),
        );
      }

      const missingError = new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
      dump?.failed(missingError);
      return protocolError(502, openaiInternalErrorPayload(missingError));
    },
  };
};

const renderOpenAIResponsesStreamError = (cause: Error) =>
  protocolError(502, openaiInternalErrorPayload(cause));

export const collectOpenAIResponsesStreamStage = createCollectStreamStage('openaiResponses', {
  createCollector: (_head, dump) => createOpenAIResponsesCollector(dump),
  renderStreamError: renderOpenAIResponsesStreamError,
});

// `/responses/compact` is archived by the HTTP host as a unary JSON body,
// so suppress synthetic SSE frame dumps while retaining failure logging.
export const collectOpenAIResponsesCompactStreamStage = defineStep({
  name: 'gateway:openai-responses-compact:collect-stream',
  services: service<GatewayServices>(),
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
    },
    consumes: ['response'],
    provides: {
      'inbound.response': required<InboundProtocolResponse>(),
    },
  },
  execute: async (req, scope) => {
    const { response, ...rest } = await scope.next(req);
    const collected = await collectOperationStreamResponse(scope, response, {
      createCollector: (_head, dump) => createOpenAIResponsesCollector(dump, { recordFrames: false }),
      renderStreamError: renderOpenAIResponsesStreamError,
    });
    const inboundResponse: InboundProtocolResponse = collected.ok
      ? operationOk(
          collected.value.head,
          completeOpenAIResponsesCompaction(collected.value.body, Math.floor(scope.services.startedAt / 1000)),
        )
      : collected;
    return {
      ...rest,
      'inbound.response': inboundResponse,
    };
  },
});
