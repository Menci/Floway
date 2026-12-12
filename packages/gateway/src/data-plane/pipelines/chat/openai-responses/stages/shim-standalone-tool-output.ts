import { openaiResponsesInputError } from '../lib/encode-http.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { lowerOpenAIResponsesStandaloneToolOutputs } from '@floway-dev/translate/lowering';
import {
  hasFlag,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const shimOpenAIResponsesStandaloneToolOutputStage = defineStep({
  name: 'gateway:openai-responses:shim-standalone-tool-output',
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
    if (!hasFlag(req.model, 'openai-responses-standalone-tool-output-shim')) {
      return await scope.next(req);
    }
    const lowered = lowerOpenAIResponsesStandaloneToolOutputs(req.payload.input);
    if (lowered.kind === 'error') {
      return { response: openaiResponsesInputError({ message: lowered.message, param: lowered.param }) };
    }
    if (lowered.kind === 'unchanged') {
      return await scope.next(req);
    }
    return await scope.next({
      ...req,
      payload: { ...req.payload, input: lowered.input },
    });
  },
});
