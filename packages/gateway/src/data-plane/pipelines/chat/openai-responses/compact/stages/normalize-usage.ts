import { gatewayCoreSpaces } from '../../../../common/space.ts';
import { rewriteOpenAIResponsesCompactionUsage } from '../../lib/usage.ts';
import { required } from '@floway-dev/pipeline';
import { hasFlag, upstreamOk } from '@floway-dev/upstream';

export const normalizeCompactUsageStage = gatewayCoreSpaces.openaiResponsesCompact.stage.step({
  name: 'gateway:openai-responses-compact:normalize-usage',
  request: {
    needs: {
      upstream: required,
      model: required,
    },
  },
  response: {
    needs: {
      response: required,
    },
    provides: {
      response: required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const declaredExclusive = hasFlag(req.model, 'usage-exclusive-cached-tokens');
    const identity = `${req.upstream.id}/${req.model.id}`;
    const { head, value, usageModelKey } = res.response.value;
    const normalized = rewriteOpenAIResponsesCompactionUsage(
      value,
      declaredExclusive,
      identity,
    );
    if (normalized === value) return res;
    return {
      ...res,
      response: upstreamOk(head, normalized, usageModelKey),
    };
  },
});
