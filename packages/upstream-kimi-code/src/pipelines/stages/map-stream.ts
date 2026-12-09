import { selectKimiCodeModel } from '../../model-selection.ts';
import { mapStreamResponse } from '../lib/stream.ts';
import { required, type Step } from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import { isOpenAIChatCompletionsErrorEvent } from '@floway-dev/protocols/openai-chat-completions';
import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

// In observed chat requests Kimi accepts `priority` and omits a response tier
// marker while rejecting `fast`. Expose the selected catalog lane on emitted
// chunks whenever fast mode was requested.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
// https://developers.openai.com/api/docs/guides/priority-processing
export const kimiCodeMapOpenAIChatCompletionsStreamStage: Step<
  UpstreamRequest<'openaiChatCompletions'>,
  UpstreamResponse<'openaiChatCompletions'>,
  UpstreamServices
> = upstreamOpSpaces.openaiChatCompletions.stage.step({
  name: 'kimi-code:openai-chat-completions:map-stream',
  request: {
    needs: {
      model: required,
      payload: required,
    },
  },
  response: {
    needs: {
      response: required,
    },
    provides: {
      response: required,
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
export const kimiCodeMapOpenAIResponsesStreamStage: Step<
  UpstreamRequest<'openaiResponses'>,
  UpstreamResponse<'openaiResponses'>,
  UpstreamServices
> = upstreamOpSpaces.openaiResponses.stage.step({
  name: 'kimi-code:openai-responses:map-stream',
  request: {
    needs: {
      model: required,
      payload: required,
    },
  },
  response: {
    needs: {
      response: required,
    },
    provides: {
      response: required,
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
export const kimiCodeMapAnthropicMessagesStreamStage: Step<
  UpstreamRequest<'anthropicMessages'>,
  UpstreamResponse<'anthropicMessages'>,
  UpstreamServices
> = upstreamOpSpaces.anthropicMessages.stage.step({
  name: 'kimi-code:anthropic-messages:map-stream',
  request: {
    needs: {
      payload: required,
    },
  },
  response: {
    needs: {
      response: required,
    },
    provides: {
      response: required,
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
