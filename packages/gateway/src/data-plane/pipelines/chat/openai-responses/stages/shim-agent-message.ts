import { openaiResponsesInputError } from '../lib/encode-http.ts';
import { lowerAgentMessageContent } from '../lib/items.ts';
import { openaiResponsesTarget } from '../lib/shape.ts';
import { defineStep, required, type Result } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import {
  hasFlag,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamModel,
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
} from '@floway-dev/upstream';

// Lowers `agent_message` items to framed user messages when the target is not
// OpenAI Responses (translators do not support it) or when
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
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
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
        return openaiResponsesInputError({ message: lowered.message, param: lowered.param });
      }
      loweredInput.push({ type: 'message', role: 'user', content: lowered.content });
    }

    return await scope.next({
      ...req,
      payload: { ...req.payload, input: loweredInput },
    });
  },
});
