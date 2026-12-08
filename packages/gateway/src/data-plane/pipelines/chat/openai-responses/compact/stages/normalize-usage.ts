import { gatewayCoreSpaces } from '../../../../common/space.ts';
import { rewriteOpenAIResponsesCompactionUsage } from '../../lib/usage.ts';
import { ok, required } from '@floway-dev/pipeline';
import { hasFlag } from '@floway-dev/upstream';

export const normalizeCompactUsageStage = gatewayCoreSpaces.openaiResponsesCompact.stage.step({
  name: 'gateway:openai-responses-compact:normalize-usage',
  request: {
    needs: {
      candidate: required,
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

    const declaredExclusive = hasFlag(req.candidate.model, 'usage-exclusive-cached-tokens');
    const identity = `${req.candidate.upstream.id}/${req.candidate.model.id}`;
    const normalized = rewriteOpenAIResponsesCompactionUsage(
      res.response.value,
      declaredExclusive,
      identity,
    );
    if (normalized === res.response.value) return res;
    return {
      ...res,
      response: ok(normalized),
    };
  },
});
