import { openaiResponsesInputError } from '../lib/errors.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { lowerOpenAIResponsesAgentMessages } from '@floway-dev/translate/lowering';
import {
  PROTOCOL_OPS,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

const createShimOpenAIResponsesAgentMessageStage = <
  Op extends 'openaiResponses' | 'openaiResponsesInputTokens',
>(op: Op) => defineStep({
  name: `gateway:${PROTOCOL_OPS[op].slug}:shim-agent-message`,
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<Op>>(),
  },
  execute: async (req, scope) => {
    if (req.model.options.openaiResponsesAgentMessages !== 'shim') {
      return await scope.next(req);
    }
    const lowered = lowerOpenAIResponsesAgentMessages(req.payload);
    if (lowered.kind === 'error') {
      return { response: openaiResponsesInputError({ message: lowered.message, param: lowered.param }) };
    }
    if (lowered.kind === 'unchanged') {
      return await scope.next(req);
    }
    return await scope.next({
      ...req,
      payload: lowered.payload,
    });
  },
});

export const shimOpenAIResponsesAgentMessageStage =
  createShimOpenAIResponsesAgentMessageStage('openaiResponses');

export const shimOpenAIResponsesInputTokensAgentMessageStage =
  createShimOpenAIResponsesAgentMessageStage('openaiResponsesInputTokens');
