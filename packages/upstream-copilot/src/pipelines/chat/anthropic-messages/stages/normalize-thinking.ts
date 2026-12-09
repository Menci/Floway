import {
  omitThinkingTextFromEvent,
  promoteAnthropicThinkingDisplay,
} from '../lib/payload.ts';
import {
  carryResources,
  ok,
  required,
  transformStream,
  type Step,
} from '@floway-dev/pipeline';
import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export const copilotAnthropicMessagesNormalizeThinkingStage: Step<
  UpstreamRequest<'anthropicMessages'>,
  UpstreamResponse<'anthropicMessages'>,
  UpstreamServices
> = upstreamOpSpaces.anthropicMessages.stage.step({
  name: 'copilot:anthropic-messages:normalize-thinking',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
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
