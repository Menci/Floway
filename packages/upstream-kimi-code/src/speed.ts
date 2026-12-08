import { selectKimiCodeModel } from './model-selection.ts';
import {
  ok,
  required,
  transformStream,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import { isOpenAIChatCompletionsErrorEvent } from '@floway-dev/protocols/openai-chat-completions';
import {
  upstreamOpSpaces,
  type UpstreamServices,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

const mapStreamEvents = <TEvent>(
  scope: StageScope<UpstreamServices>,
  stream: Stream<TEvent, UpstreamStreamError>,
  map: (event: TEvent) => TEvent,
): Stream<TEvent, UpstreamStreamError> =>
  transformStream(scope, stream, reader => (async function* () {
    try {
      for await (const item of reader) {
        if (!item.ok) {
          yield item;
          return;
        }
        yield ok(map(item.value));
      }
    } finally {
      reader.discard();
    }
  })());

// In observed chat requests Kimi accepted priority without a response tier marker
// and rejected fast. Messages accepted fast without a usage speed marker. Expose
// the catalog lane selected by Floway when the upstream omits its marker.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
// https://developers.openai.com/api/docs/guides/priority-processing
// https://platform.claude.com/docs/en/build-with-claude/fast-mode
export const kimiCodeChatSpeedStage = upstreamOpSpaces.openaiChatCompletions.stage.step({
  name: 'kimi-code:openaiChatCompletions:speed',
  request: {
    needs: { model: required, payload: required },
  },
  response: {
    needs: { response: required },
    provides: { response: required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok || !isFastServiceTier(req.payload.service_tier)) return res;
    const selection = selectKimiCodeModel(req.model, true);
    const tier = selection?.lane === 'fast' ? FAST_SERVICE_TIER : 'default';
    return {
      ...res,
      response: ok(mapStreamEvents(
        scope,
        res.response.value,
        event => (isOpenAIChatCompletionsErrorEvent(event) ? event : { ...event, service_tier: tier }),
      )),
    };
  },
});

export const kimiCodeResponsesSpeedStage = upstreamOpSpaces.openaiResponses.stage.step({
  name: 'kimi-code:openaiResponses:speed',
  request: {
    needs: { model: required, payload: required },
  },
  response: {
    needs: { response: required },
    provides: { response: required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok || !isFastServiceTier(req.payload.service_tier)) return res;
    const selection = selectKimiCodeModel(req.model, true);
    const tier = selection?.lane === 'fast' ? FAST_SERVICE_TIER : 'default';
    return {
      ...res,
      response: ok(mapStreamEvents(
        scope,
        res.response.value,
        event => ('response' in event ? { ...event, response: { ...event.response, service_tier: tier } } : event),
      )),
    };
  },
});

export const kimiCodeMessagesSpeedStage = upstreamOpSpaces.anthropicMessages.stage.step({
  name: 'kimi-code:anthropicMessages:speed',
  request: {
    needs: { payload: required },
  },
  response: {
    needs: { response: required },
    provides: { response: required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const speed = req.payload.body.speed;
    if (!res.response.ok || (speed !== 'fast' && speed !== 'standard')) return res;
    return {
      ...res,
      response: ok(mapStreamEvents(
        scope,
        res.response.value,
        event => (event.type === 'message_start'
          ? { ...event, message: { ...event.message, usage: { ...event.message.usage, speed } } }
          : event),
      )),
    };
  },
});

export const kimiCodeMessagesWireBody = <T extends { readonly speed?: unknown }>(body: T): Omit<T, 'speed'> | T => {
  if (body.speed !== 'fast' && body.speed !== 'standard') return body;
  const { speed: _speed, ...wireBody } = body;
  return wireBody;
};
