import {
  omitThinkingTextFromEvent,
  promoteAnthropicThinkingDisplay,
} from '../lib/payload.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineStep,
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
      payload: required<AnthropicMessagesPayload<TextValue>>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayload<TextValue>>(),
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

    const { head, body } = res.response.value;
    const filtered = transformStream(scope, body, (event, ctrl) => {
      const omitted = omitThinkingTextFromEvent(event);
      if (omitted !== undefined) ctrl.emit(omitted);
    });

    return {
      ...res,
      response: operationOk(head, filtered),
    };
  },
});
