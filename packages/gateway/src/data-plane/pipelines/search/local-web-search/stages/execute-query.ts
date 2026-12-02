import type { GatewayAuth } from '../../../common/facts.ts';
import type {
  WebSearchBackend,
  WebSearchBackendName,
  WebSearchBackendRequest,
  WebSearchBackendResult,
} from '../../../common/lib/web-search-types.ts';
import { localWebSearchQueryFacts } from '../lib/facts.ts';
import { recordWebSearchUsage } from '../lib/usage.ts';
import { required } from '@floway-dev/pipeline';

export const executeLocalWebSearchQueryStage = localWebSearchQueryFacts.defineStage({
  name: 'local-web-search:execute-query',
  request: {
    needs: {
      auth: required<GatewayAuth>(),
      backend: required<WebSearchBackend>(),
      backendName: required<WebSearchBackendName>(),
      request: required<Omit<WebSearchBackendRequest, 'signal'>>(),
    },
  },
  return: {
    provides: {
      result: required<WebSearchBackendResult>(),
    },
  },
  execute: async (facts, scope) => {
    if (scope.signal.aborted) {
      return {
        result: {
          type: 'error',
          errorCode: 'unavailable',
          message: 'Request aborted.',
        },
      };
    }

    const result = await facts.backend.search({
      ...facts.request,
      signal: scope.signal,
    });

    if (result.type === 'ok' || !scope.signal.aborted) {
      const keyId = facts.auth.apiKey.id;
      const backendName = facts.backendName;
      scope.detach(async worker => {
        await recordWebSearchUsage(worker.services.gatewayRepo, {
          backend: backendName,
          keyId,
          action: 'search',
        });
      });
    }

    return { result };
  },
});
