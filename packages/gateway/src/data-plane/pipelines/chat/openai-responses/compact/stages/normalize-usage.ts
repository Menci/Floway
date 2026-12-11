import { gatewayCoreResponseSlots } from '../../../../common/index.ts';
import { rewriteOpenAIResponsesCompactionUsage } from '../../lib/usage.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import {
  hasFlag,
  operationOk,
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
    needs: gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
    provides: gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const declaredExclusive = hasFlag(req.model, 'usage-exclusive-cached-tokens');
    const identity = `${req.upstream.id}/${req.model.id}`;
    const { head, value } = res.response.value;
    const normalized = rewriteOpenAIResponsesCompactionUsage(
      value,
      declaredExclusive,
      identity,
    );
    if (normalized === value) return res;
    return {
      ...res,
      response: operationOk(head, normalized),
    };
  },
});
