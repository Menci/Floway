import { openaiResponsesInputError } from '../lib/encode-http.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { lowerOpenAIResponsesAgentMessages } from '@floway-dev/translate/lowering';
import {
  hasFlag,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Lowers `agent_message` items to framed user messages in target when
// `openai-responses-agent-message-shim` is enabled.
// https://github.com/openai/codex/blob/0a2eb4696c26ac33204bcd255721ab30220a4774/codex-rs/protocol/src/models.rs#L1036-L1046
export const shimOpenAIResponsesAgentMessageStage = defineStep({
  name: 'gateway:openai-responses:shim-agent-message',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponses'>>(),
  },
  execute: async (req, scope) => {
    if (!hasFlag(req.model, 'openai-responses-agent-message-shim')) {
      return await scope.next(req);
    }
    const lowered = lowerOpenAIResponsesAgentMessages(req.payload.input);
    if (!lowered.ok) {
      return { response: openaiResponsesInputError({ message: lowered.message, param: lowered.param }) };
    }
    if (!lowered.changed) {
      return await scope.next(req);
    }
    return await scope.next({
      ...req,
      payload: { ...req.payload, input: lowered.input },
    });
  },
});
