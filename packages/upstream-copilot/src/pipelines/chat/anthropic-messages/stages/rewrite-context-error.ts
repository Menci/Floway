import { rewriteAnthropicContextWindowError } from '../lib/payload.ts';
import {
  defineStep,
  err,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export const copilotAnthropicMessagesRewriteContextErrorStage = defineStep({
  name: 'copilot:anthropic-messages:rewrite-context-error',
  response: {
    needs: {
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
    },
    provides: {
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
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
