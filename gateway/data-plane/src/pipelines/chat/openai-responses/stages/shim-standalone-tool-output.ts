import { openaiResponsesInputError } from '../lib/errors.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, required, type Err } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { lowerOpenAIResponsesStandaloneToolOutputs } from '@floway-dev/translate/lowering';
import type { ProtocolOperationError, UpstreamModel } from '@floway-dev/upstream';

export const shimOpenAIResponsesStandaloneToolOutputStage = defineStep({
  name: 'gateway:openai-responses:shim-standalone-tool-output',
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
    if (req.model.options.openaiResponsesStandaloneToolOutput !== 'shim') {
      return await scope.next(req);
    }
    const lowered = lowerOpenAIResponsesStandaloneToolOutputs(req.payload);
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
