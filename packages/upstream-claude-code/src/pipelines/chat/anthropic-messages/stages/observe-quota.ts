import { parseClaudeCodeQuotaHeaders } from '../../../../quota.ts';
import { persistClaudeCodeQuotaSnapshot } from '../lib/quota-persist.ts';
import { resolveClaudeCodeUpstreamModelId } from '../lib/shaping.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  upstreamOperationFacts,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const observeQuotaStage = upstreamOperationFacts<'anthropicMessages'>().defineStage({
  name: 'claude-code:observe-quota',
  through: {
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
      },
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    const response = back.http;
    if (response === null) return back;
    const isQuotaBearingStatus = (response.status >= 200 && response.status < 300) || response.status === 429;
    if (!isQuotaBearingStatus) return back;

    const snapshot = parseClaudeCodeQuotaHeaders(response.headers);
    if (Object.keys(snapshot.raw).length === 0) return back;

    const upstreamId = facts.upstream.id;
    const modelId = resolveClaudeCodeUpstreamModelId(facts.model);
    const fetchedAt = Date.now();
    scope.detach(async workerScope => {
      await persistClaudeCodeQuotaSnapshot(workerScope.services.repo, upstreamId, modelId, snapshot, fetchedAt);
    });
    return back;
  },
});
