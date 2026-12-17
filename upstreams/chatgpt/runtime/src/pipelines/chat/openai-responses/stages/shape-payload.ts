import type { ChatGPTResponsesRequestContext } from '../../../common/lib/codex-request.ts';
import {
  injectChatGPTDefaultInstructions,
  stripChatGPTUnsupportedFields,
} from '../lib/payload.ts';
import {
  defineStep,
  required,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

// Drops ChatGPT-unsupported OpenAI Responses parameters and injects default
// instructions for Standard models when caller instructions are empty.
export const chatgptOpenAIResponsesShapePayloadStage = defineStep({
  name: 'chatgpt:shape-openai-responses-payload',
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  execute: async (req, scope) => {
    const stripped = stripChatGPTUnsupportedFields(req.payload);
    const shaped = injectChatGPTDefaultInstructions(stripped, req['chatgpt.responsesContext'].responsesLite);
    return await scope.next({
      ...req,
      payload: shaped,
    });
  },
});
