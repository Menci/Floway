import { rewriteAnthropicContextWindowError } from '../lib/payload.ts';
import {
  err,
  required,
  type Step,
} from '@floway-dev/pipeline';
import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export const copilotAnthropicMessagesRewriteContextErrorStage: Step<
  UpstreamRequest<'anthropicMessages'>,
  UpstreamResponse<'anthropicMessages'>,
  UpstreamServices
> = upstreamOpSpaces.anthropicMessages.stage.step({
  name: 'copilot:anthropic-messages:rewrite-context-error',
  response: {
    needs: {
      'outbound.http.head': required,
      response: required,
    },
    provides: {
      'outbound.http.head': required,
      response: required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (res.response.ok) return res;

    const rewritten = rewriteAnthropicContextWindowError(
      res['outbound.http.head'],
      res.response.error,
    );
    if (rewritten === null) return res;

    return {
      ...res,
      'outbound.http.head': rewritten.head,
      response: err(rewritten.error),
    };
  },
});
