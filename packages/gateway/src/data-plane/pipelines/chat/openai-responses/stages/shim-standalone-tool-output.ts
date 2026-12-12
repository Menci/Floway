import { openaiResponsesInputError } from '../lib/encode-http.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { lowerOpenAIResponsesStandaloneToolOutputs } from '@floway-dev/translate/lowering';
import {
  hasFlag,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

// Lowers `function_call_output` items without `call_id` to `<external_{name}>`
// user messages in target when `openai-responses-standalone-tool-output-shim`
// is enabled.
// https://github.com/openai/codex/blob/8011b92bc82d4cc1b6dc3f35c0cd28768c797c97/codex-rs/context-fragments/src/additional_context.rs#L35-L46
// https://github.com/openai/codex/issues/42088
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
