import { rewriteAnthropicContextWindowError } from '../lib/payload.ts';
import {
  defineStep,
  err,
  required,
} from '@floway-dev/pipeline';
import type { ProtocolOperationResult } from '@floway-dev/upstream';

export const copilotAnthropicMessagesRewriteContextErrorStage = defineStep({
  name: 'copilot:anthropic-messages:rewrite-context-error',
  response: {
    needs: {
      response: required<ProtocolOperationResult<'anthropicMessages'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'anthropicMessages'>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (res.response.ok) return res;

    const rewritten = rewriteAnthropicContextWindowError(res.response.error);
    if (rewritten === null) return res;

    return {
      ...res,
      response: err(rewritten),
    };
  },
});
