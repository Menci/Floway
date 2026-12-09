import { rawModelFor } from '../../../../models.ts';
import { dispatchCopilotHttp } from '../../../common/lib/dispatch.ts';
import { checkWhitespaceOverflow } from '../../common/lib/whitespace-overflow.ts';
import {
  attachCacheControlMarkers,
  compressChatCompletionsInlineImages,
  deriveChatCompletionsHeaders,
  splitGeminiToolCallContent,
} from '../lib/payload.ts';
import { err, required, transformStream } from '@floway-dev/pipeline';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsPayloadEx,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  UPSTREAM_CLOSED_REQUEST,
  upstreamOk,
  upstreamOpSpace,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

const WHITESPACE_ABORT_MESSAGE = 'Copilot tool call arguments contained excessive consecutive whitespace, indicating a degenerate response.';

const chatReasoningEffort = (body: OpenAIChatCompletionsPayloadEx): string | undefined =>
  body.reasoning_effort && body.reasoning_effort !== 'none' ? body.reasoning_effort : undefined;

const isWhitespaceExceeded = (
  chunk: OpenAIChatCompletionsStreamEventEx,
  whitespaceByToolCall: Map<string, number>,
): boolean => {
  if (isOpenAIChatCompletionsErrorEvent(chunk)) return false;
  for (const choice of chunk.choices) {
    const toolCalls = choice.delta.tool_calls;
    if (!toolCalls) continue;

    for (const toolCall of toolCalls) {
      const args = toolCall.function?.arguments;
      if (!args) continue;

      const key = `${choice.index}:${toolCall.index}`;
      const current = whitespaceByToolCall.get(key) ?? 0;
      const { count, exceeded } = checkWhitespaceOverflow(args, current);
      whitespaceByToolCall.set(key, count);
      if (exceeded) return true;
    }
  }
  return false;
};

export const copilotOpenAIChatCompletionsDispatchRequestStage = upstreamOpSpace('openaiChatCompletions').stage.step({
  name: 'copilot:openai-chat-completions:dispatch-request',
  request: {
    needs: UPSTREAM_CLOSED_REQUEST,
    provides: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
    },
  },
  response: {
    needs: { response: required },
    provides: { response: required },
  },
  shortCircuit: {
    response: required,
  },
  execute: async (req, scope) => {
    // No accelerated-lane hint on `/chat/completions`: Copilot accepts
    // `service_tier` only to ignore it and report `service_tier: "default"`,
    // which would blind downstream billing if a `-fast` variant were selected.
    const rawModel = rawModelFor(req.model, 'openaiChatCompletions', {
      reasoningEffort: chatReasoningEffort(req.payload),
    });

    const compressed = await compressChatCompletionsInlineImages(
      req.payload,
      req.model.upstreamModelId,
      scope.services.imageProcessor,
    );
    const prepared = attachCacheControlMarkers(
      splitGeminiToolCallContent(compressed, req.model.upstreamModelId),
    );
    const extraHeaders = deriveChatCompletionsHeaders(prepared.messages);

    const res = await dispatchCopilotHttp({
      req,
      path: '/chat/completions',
      body: { kind: 'json', value: { ...prepared, model: rawModel.id, stream: true } },
      wireModelId: rawModel.id,
      extraHeaders,
      next: scope.next,
      scope,
    });

    if (!res.response.ok) return res;

    const { head, value, usageModelKey } = res.response.value;
    const guarded = transformStream(scope, value, reader => (async function* () {
      const whitespaceByToolCall = new Map<string, number>();
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          if (isWhitespaceExceeded(item.value, whitespaceByToolCall)) {
            yield err<UpstreamStreamError>({
              kind: 'incomplete',
              message: WHITESPACE_ABORT_MESSAGE,
            });
            reader.discard();
            return;
          }
          yield item;
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...res,
      response: upstreamOk(head, guarded, usageModelKey),
    };
  },
});
