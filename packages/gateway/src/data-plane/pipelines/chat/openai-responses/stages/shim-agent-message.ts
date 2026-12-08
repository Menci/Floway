import { gatewayCoreSpaces } from '../../../common/space.ts';
import { lowerAgentMessageContent } from '../lib/items.ts';
import { openaiResponsesInputProtocolError, openaiResponsesTarget } from '../space.ts';
import { err, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesInputItem } from '@floway-dev/protocols/openai-responses';
import { hasFlag } from '@floway-dev/upstream';

// Lowers `agent_message` items to framed user messages when the target is not
// OpenAI Responses (translators do not support it) or when
// `openai-responses-agent-message-shim` is enabled.
// https://github.com/openai/codex/blob/0a2eb4696c26ac33204bcd255721ab30220a4774/codex-rs/protocol/src/models.rs#L1036-L1046
export const agentMessageShimStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:shim-agent-message',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    response: required,
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesTarget.pick(req.model.endpoints);
    if (targetApi === 'openaiResponses' && !hasFlag(req.model, 'openai-responses-agent-message-shim')) {
      return await scope.next(req);
    }
    if (!req.payload.input.some(item => item.type === 'agent_message')) {
      return await scope.next(req);
    }

    const loweredInput: CanonicalOpenAIResponsesInputItem[] = [];
    for (const item of req.payload.input) {
      if (item.type !== 'agent_message') {
        loweredInput.push(item);
        continue;
      }
      const lowered = lowerAgentMessageContent(item);
      if (!lowered.ok) {
        return {
          'http.head': null,
          response: err(openaiResponsesInputProtocolError({ message: lowered.message, param: lowered.param })),
        };
      }
      loweredInput.push({ type: 'message', role: 'user', content: lowered.content });
    }

    return await scope.next({
      ...req,
      payload: { ...req.payload, input: loweredInput },
    });
  },
});
