import { chatgptPlanSupportsImages } from '../../../models.ts';
import {
  defineStep,
  required,
  type Err,
} from '@floway-dev/pipeline';
import type { OpenAIErrorBodyEx } from '@floway-dev/protocols/common';
import { protocolError, type OperationError } from '@floway-dev/upstream';

// Mounts strictly below `chatgptAuthenticateRequestStage` on image operations
// so both the initial token lease and any post-401 refreshed or sibling lease
// pass through the Free-plan 403 gate before reaching the data plane.
export const chatgptCheckImagePlanStage = defineStep({
  name: 'chatgpt:check-image-plan',
  request: {
    needs: {
      'chatgpt.planType': required<string>(),
    },
    consumes: ['chatgpt.planType'],
  },
  shortCircuit: {
    response: required<Err<OperationError<OpenAIErrorBodyEx>>>(),
  },
  execute: async (req, scope) => {
    const { 'chatgpt.planType': planType, ...nextReq } = req;
    if (!chatgptPlanSupportsImages(planType)) {
      return {
        response: protocolError<OpenAIErrorBodyEx>(403, {
          error: {
            type: 'image_tools_unavailable',
            message: 'ChatGPT Free accounts do not provide Codex image tools.',
          },
        }),
      };
    }
    return await scope.next(nextReq);
  },
});
