import type {
  WebSearchBackendRequest,
  WebSearchBackendResult,
} from '../../../common/lib/web-search-types.ts';
import { unavailableWebSearchBackendMessage } from '../../common/lib/backend.ts';
import { recordWebSearchUsage } from '../../common/lib/usage.ts';
import { localWebSearchQueryFacts } from '../lib/facts.ts';
import { required } from '@floway-dev/pipeline';

export const executeLocalWebSearchQueryStage = localWebSearchQueryFacts.defineStage({
  name: 'execute:local-web-search-query',
  request: {
    needs: {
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

    const configured = await scope.services.localWebSearch.resolveBackend(scope.services.gatewayRepo);
    if (configured.type !== 'enabled') {
      return {
        result: {
          type: 'error',
          errorCode: 'unavailable',
          message: unavailableWebSearchBackendMessage(configured),
        },
      };
    }

    const result = await configured.impl.search({
      ...facts.request,
      signal: scope.signal,
    });

    if (result.type === 'ok' || !scope.signal.aborted) {
      const keyId = scope.services.auth.apiKey.id;
      const backend = configured.backend;
      scope.detach(async worker => {
        await recordWebSearchUsage(worker.services.gatewayRepo, {
          backend,
          keyId,
          action: 'search',
        });
      });
    }

    return { result };
  },
});
