import { rewriteOpenAIResponsesInboundUsageEvent } from '../lib/usage.ts';
import {
  defineStep,
  required,
  transformStream,
} from '@floway-dev/pipeline';
import {
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const normalizeOpenAIResponsesUsageStage = defineStep({
  name: 'gateway:openai-responses:normalize-usage',
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const declaredExclusive = req.model.options.usageCachedTokensAccounting === 'exclusive';
    const reasoningAccounting = req.model.options.usageReasoningTokensAccounting;
    const identity = `${req.upstream.id}/${req.model.id}`;
    const { head, body: stream } = res.response.value;

    const options = { declaredExclusive, reasoningAccounting, identity };
    const wrappedStream = transformStream(scope, stream, (event, ctrl) => {
      ctrl.emit(rewriteOpenAIResponsesInboundUsageEvent(event, options));
    });

    return {
      ...res,
      response: operationOk(head, wrappedStream),
    };
  },
});
