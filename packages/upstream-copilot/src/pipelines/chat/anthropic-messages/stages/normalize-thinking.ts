import {
  omitThinkingTextFromEvent,
  promoteAnthropicThinkingDisplay,
} from '../lib/payload.ts';
import {
  defineStep,
  ok,
  required,
  transformStream,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import {
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const copilotAnthropicMessagesNormalizeThinkingStage = defineStep({
  name: 'copilot:anthropic-messages:normalize-thinking',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayload>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayload>(),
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
    const { body: withThinking, shouldExposeOmitted } = promoteAnthropicThinkingDisplay(
      req.payload,
      req.model.upstreamModelId,
    );

    const res = await scope.next({
      ...req,
      payload: withThinking,
    });
    if (!shouldExposeOmitted || !res.response.ok) return res;

    const { head, value } = res.response.value;
    const filtered = transformStream(scope, value, reader => (async function* () {
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          const omitted = omitThinkingTextFromEvent(item.value);
          if (omitted === undefined) continue;
          yield ok(omitted);
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...res,
      response: operationOk(head, filtered),
    };
  },
});
