import type { ChatGPTResponsesRequestContext } from '../../../common/lib/codex-request.ts';
import {
  injectChatGPTDefaultInstructions,
  stripChatGPTUnsupportedFields,
} from '../lib/payload.ts';
import {
  defineStep,
  required,
  type Err,
} from '@floway-dev/pipeline';
import { isCodexClientEffort } from '@floway-dev/protocols/codex-models';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { protocolError, type OperationError } from '@floway-dev/upstream';

// Codex resolves local presets in both request settings and configuration
// updates. Leave all other efforts, including future wire values, untouched.
// https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L1-L39
const invalidEffort = (payload: CanonicalOpenAIResponsesPayload) => {
  const effort = payload.reasoning?.effort;
  if (isCodexClientEffort(effort)) return { effort, param: 'reasoning.effort' };
  for (let index = 0; index < payload.input.length; index++) {
    const item = payload.input[index];
    if (item.type !== 'configuration_update') continue;
    const update = item.reasoning?.effort;
    if (isCodexClientEffort(update)) return { effort: update, param: `input[${index}].reasoning.effort` };
  }
  return undefined;
};

// Reject unresolved client presets before dispatch, drop unsupported fields
// and inject default instructions for Standard models.
export const chatgptOpenAIResponsesShapePayloadStage = defineStep({
  name: 'chatgpt:shape-openai-responses-payload',
  request: {
    needs: {
      'payload.unspilled': required<CanonicalOpenAIResponsesPayload>(),
      'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
    },
    provides: {
      'payload.unspilled': required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  shortCircuit: {
    response: required<Err<OperationError<OpenAIErrorBody>>>(),
  },
  execute: async (req, scope) => {
    const invalid = invalidEffort(req['payload.unspilled']);
    if (invalid !== undefined) {
      return {
        response: protocolError<OpenAIErrorBody>(400, {
          error: {
            type: 'invalid_request_error',
            param: invalid.param,
            message: `Reasoning effort '${invalid.effort}' is a Codex client preset. Choose a supported API effort.`,
          },
        }),
      };
    }
    const stripped = stripChatGPTUnsupportedFields(req['payload.unspilled']);
    const shaped = injectChatGPTDefaultInstructions(stripped, req['chatgpt.responsesContext'].responsesLite);
    return await scope.next({
      ...req,
      'payload.unspilled': shaped,
    });
  },
});
