import { selectKimiCodeModel } from '../../model-selection.ts';
import { mapStreamResponse } from '../lib/stream.ts';
import { defineStep, required, type Result } from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import { isOpenAIChatCompletionsErrorEvent } from '@floway-dev/protocols/openai-chat-completions';
import type {
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

// In observed chat requests Kimi accepts `priority` and omits a response tier
// marker while rejecting `fast`. Expose the selected catalog lane on emitted
// chunks whenever fast mode was requested.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
// https://developers.openai.com/api/docs/guides/priority-processing
export const kimiCodeMapOpenAIChatCompletionsStreamStage = defineStep({
  name: 'kimi-code:openai-chat-completions:map-stream',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<{ readonly service_tier?: string | null | undefined }>(),
    },
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiChatCompletions'>, UpstreamOperationError<'openaiChatCompletions'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'openaiChatCompletions'>, UpstreamOperationError<'openaiChatCompletions'>>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!isFastServiceTier(req.payload.service_tier)) return res;

    const lane = selectKimiCodeModel(req.model, true)?.lane;
    const tier = lane === 'fast' ? FAST_SERVICE_TIER : 'default';
    return {
      ...res,
      response: mapStreamResponse(
        res.response,
        scope,
        event => (isOpenAIChatCompletionsErrorEvent(event) ? event : { ...event, service_tier: tier }),
      ),
    };
  },
});

// Expose the selected catalog lane on Responses events whenever fast mode was
// requested so clients and billing match the dispatched model.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
// https://developers.openai.com/api/docs/guides/priority-processing
export const kimiCodeMapOpenAIResponsesStreamStage = defineStep({
  name: 'kimi-code:openai-responses:map-stream',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<{ readonly service_tier?: string | null | undefined }>(),
    },
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!isFastServiceTier(req.payload.service_tier)) return res;

    const lane = selectKimiCodeModel(req.model, true)?.lane;
    const tier = lane === 'fast' ? FAST_SERVICE_TIER : 'default';
    return {
      ...res,
      response: mapStreamResponse(
        res.response,
        scope,
        event => ('response' in event ? { ...event, response: { ...event.response, service_tier: tier } } : event),
      ),
    };
  },
});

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
      response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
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
