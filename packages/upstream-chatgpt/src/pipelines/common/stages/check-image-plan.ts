import { chatgptPlanSupportsImages } from '../../../models.ts';
import { chatgptImageUnavailableError } from '../lib/codex-request.ts';
import {
  defineStep,
  required,
  type Err,
  type Result,
} from '@floway-dev/pipeline';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  OperationError,
} from '@floway-dev/upstream';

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
    response: required<Err<OperationError<OpenAIErrorBody>>>(),
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
  },
  execute: async (req, scope) => {
    const { 'chatgpt.planType': planType, ...nextReq } = req;
    if (!chatgptPlanSupportsImages(planType)) {
      return chatgptImageUnavailableError();
    }
    return await scope.next(nextReq);
  },
});
