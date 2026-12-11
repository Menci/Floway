import { rewriteOpenAIResponsesCompactionUsage } from '../../lib/usage.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import {
  hasFlag,
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const normalizeOpenAIResponsesCompactUsageStage = defineStep({
  name: 'gateway:openai-responses-compact:normalize-usage',
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiResponsesCompact'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponsesCompact'>>() },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const declaredExclusive = hasFlag(req.model, 'usage-exclusive-cached-tokens');
    const identity = `${req.upstream.id}/${req.model.id}`;
    const { head, body } = res.response.value;
    const normalized = rewriteOpenAIResponsesCompactionUsage(
      body,
      declaredExclusive,
      identity,
    );
    if (normalized === body) return res;
    return {
      ...res,
      response: operationOk(head, normalized),
    };
  },
});
