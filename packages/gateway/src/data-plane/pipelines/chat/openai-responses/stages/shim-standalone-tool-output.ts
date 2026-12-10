import { openaiResponsesInputError } from '../lib/encode-http.ts';
import { lowerStandaloneToolOutputContent } from '../lib/items.ts';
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

// Lowers `function_call_output` items without `call_id` to `<external_{name}>`
// user messages when the target is not OpenAI Responses or when
// `openai-responses-standalone-tool-output-shim` is enabled.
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
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesTarget.pick(req.model.endpoints);
    if (targetApi === 'openaiResponses' && !hasFlag(req.model, 'openai-responses-standalone-tool-output-shim')) {
      return await scope.next(req);
    }
    if (!req.payload.input.some(item => item.type === 'function_call_output' && item.call_id == null)) {
      return await scope.next(req);
    }

    const loweredInput: CanonicalOpenAIResponsesInputItem[] = [];
    for (const [index, item] of req.payload.input.entries()) {
      if (item.type !== 'function_call_output' || item.call_id != null) {
        loweredInput.push(item);
        continue;
      }
      const lowered = lowerStandaloneToolOutputContent(item, index);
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
