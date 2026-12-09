import {
  omitThinkingTextFromEvent,
  promoteAnthropicThinkingDisplay,
} from '../lib/payload.ts';
import {
  carryResources,
  defineStep,
  ok,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type {
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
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
      response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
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

    const filtered = transformStream(scope, res.response.value, reader => (async function* () {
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
      response: carryResources(ok(filtered), filtered),
    };
  },
});
