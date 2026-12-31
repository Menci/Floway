import { openaiResponsesInputError } from '../lib/errors.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, required, type Err } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  lowerOpenAIResponsesAgentMessages,
  lowerOpenAIResponsesStandaloneToolOutputs,
} from '@floway-dev/translate/lowering';
import type { ProtocolOperationError, UpstreamModel } from '@floway-dev/upstream';

const createInputShim = (
  name: string,
  option: 'openaiResponsesAgentMessages' | 'openaiResponsesStandaloneToolOutput',
  lower: typeof lowerOpenAIResponsesAgentMessages,
) => defineStep({
  name,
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
    response: required<Err<ProtocolOperationError<'openaiResponses'>>>(),
  },
  execute: async (req, scope) => {
    if (req.model.options[option] !== 'shim') return await scope.next(req);
    const lowered = lower(req.payload);
    if (lowered.kind === 'error') return { response: openaiResponsesInputError(lowered) };
    return await scope.next(lowered.kind === 'unchanged' ? req : { ...req, payload: lowered.payload });
  },
});

export const shimOpenAIResponsesAgentMessageStage = createInputShim(
  'gateway:openai-responses:shim-agent-message',
  'openaiResponsesAgentMessages',
  lowerOpenAIResponsesAgentMessages,
);

export const shimOpenAIResponsesStandaloneToolOutputStage = createInputShim(
  'gateway:openai-responses:shim-standalone-tool-output',
  'openaiResponsesStandaloneToolOutput',
  lowerOpenAIResponsesStandaloneToolOutputs,
);
