import { isCodexClientEffort } from '../../../../constants.ts';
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
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { protocolError, type OperationError } from '@floway-dev/upstream';

// Drops ChatGPT-unsupported OpenAI Responses parameters and injects default
// instructions for Standard models when caller instructions are empty.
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
    const effort = req['payload.unspilled'].reasoning?.effort;
    if (isCodexClientEffort(effort)) {
      return {
        response: protocolError<OpenAIErrorBody>(400, {
          error: {
            type: 'invalid_request_error',
            message: `Reasoning effort '${effort}' is a Codex client preset. Choose a supported API effort.`,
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
