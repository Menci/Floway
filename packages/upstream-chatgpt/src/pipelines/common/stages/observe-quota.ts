import {
  hasChatGPTQuotaReading,
  parseChatGPTQuotaHeaders,
  putChatGPTQuota,
} from '../../../quota.ts';
import { chatgptConfigAccountIdentity } from '../lib/account.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  upstreamOperationFacts,
  type UpstreamOperation,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface ChatGPTObserveQuotaStageOptions {
  readonly name?: string;
  readonly quotaPolicy: 'always' | 'when-present';
}

export const createObserveQuotaStage = <Op extends UpstreamOperation>(
  options: ChatGPTObserveQuotaStageOptions,
) => upstreamOperationFacts<Op>().defineStage({
  name: options.name ?? 'chatgpt:observe-quota',
  through: {
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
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

    const isSuccess = response.status >= 200 && response.status < 300;
    const isRateLimited = response.status === 429;
    if (!isSuccess && !isRateLimited) return back;

    const snapshot = parseChatGPTQuotaHeaders(response.headers, { now: new Date(), isRateLimited });
    if (options.quotaPolicy === 'when-present' && !hasChatGPTQuotaReading(snapshot)) return back;

    const upstreamId = facts.upstream.id;
    const accountId = chatgptConfigAccountIdentity(facts.upstream).chatgptAccountId;
    scope.detach(async workerScope => {
      await putChatGPTQuota(workerScope.services.repo, upstreamId, accountId, snapshot);
    });
    return back;
  },
});
