import { selectKimiCodeModel } from '../../model-selection.ts';
import {
  defineStep,
  required,
  transformStream,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import { isOpenAIChatCompletionsErrorEvent } from '@floway-dev/protocols/openai-chat-completions';
import {
  operationOk,
  type OperationOk,
  type OperationStreamError,
  type ProtocolOperationError,
  type ProtocolOperationResult,
  type ProtocolStreamEvent,
  type UpstreamModel,
} from '@floway-dev/upstream';

const mapStreamResponse = <TEvent, TError>(
  result: Result<OperationOk<Stream<TEvent, OperationStreamError>>, TError>,
  scope: StageScope,
  mapEvent: (event: TEvent) => TEvent,
): Result<OperationOk<Stream<TEvent, OperationStreamError>>, TError> => {
  if (!result.ok) return result;
  const { head, body: stream } = result.value;
  const mapped = transformStream(scope, stream, (event, ctrl) => {
    ctrl.emit(mapEvent(event));
  });
  return operationOk(head, mapped);
};

const createKimiCodeOpenAIMapStreamStage = <Op extends 'openaiChatCompletions' | 'openaiResponses'>(
  name: string,
  stampTier: (event: ProtocolStreamEvent<Op>, tier: string) => ProtocolStreamEvent<Op>,
) =>
  defineStep({
    name,
    request: {
      needs: {
        model: required<UpstreamModel>(),
        payload: required<{ readonly service_tier?: string | null | undefined }>(),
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
      const res = await scope.next(req);
      if (!isFastServiceTier(req.payload.service_tier)) return res;

      const tier = selectKimiCodeModel(req.model, true)?.lane === 'fast' ? FAST_SERVICE_TIER : 'default';
      return {
        ...res,
        response: mapStreamResponse<ProtocolStreamEvent<Op>, ProtocolOperationError<Op>>(
          res.response as Result<OperationOk<Stream<ProtocolStreamEvent<Op>, OperationStreamError>>, ProtocolOperationError<Op>>,
          scope,
          event => stampTier(event, tier),
        ) as ProtocolOperationResult<Op>,
      };
    },
  });

// In observed chat requests Kimi accepts `priority` and omits a response tier
// marker while rejecting `fast`. Expose the selected catalog lane on emitted
// chunks whenever fast mode was requested.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
// https://developers.openai.com/api/docs/guides/priority-processing
export const kimiCodeMapOpenAIChatCompletionsStreamStage = createKimiCodeOpenAIMapStreamStage<'openaiChatCompletions'>(
  'kimi-code:openai-chat-completions:map-stream',
  (event, tier) => (isOpenAIChatCompletionsErrorEvent(event) ? event : { ...event, service_tier: tier }),
);

// Expose the selected catalog lane on Responses events whenever fast mode was
// requested so clients and billing match the dispatched model.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
// https://developers.openai.com/api/docs/guides/priority-processing
export const kimiCodeMapOpenAIResponsesStreamStage = createKimiCodeOpenAIMapStreamStage<'openaiResponses'>(
  'kimi-code:openai-responses:map-stream',
  (event, tier) => ('response' in event ? { ...event, response: { ...event.response, service_tier: tier } } : event),
);

// Messages accepts `speed` and omits a usage speed marker on the wire. Stamp
// known speeds onto `message_start` usage while passing absent or open-string
// speeds through unchanged.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
// https://platform.claude.com/docs/en/build-with-claude/fast-mode
export const kimiCodeMapAnthropicMessagesStreamStage = defineStep({
  name: 'kimi-code:anthropic-messages:map-stream',
  request: {
    needs: {
      payload: required<{ readonly speed?: unknown }>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'anthropicMessages'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'anthropicMessages'>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const speed = req.payload.speed;
    if (speed !== 'fast' && speed !== 'standard') return res;

    return {
      ...res,
      response: mapStreamResponse(
        res.response,
        scope,
        event => (event.type === 'message_start'
          ? { ...event, message: { ...event.message, usage: { ...event.message.usage, speed } } }
          : event),
      ),
    };
  },
});
