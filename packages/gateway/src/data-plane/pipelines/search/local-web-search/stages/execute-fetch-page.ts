import type { GatewayAuth } from '../../../common/facts.ts';
import type {
  WebSearchBackend,
  WebSearchBackendName,
  WebSearchFetchPageRequest,
  WebSearchFetchPageResult,
} from '../../../common/lib/web-search-types.ts';
import type { LocalWebSearchPageCacheEntry } from '../../../common/services.ts';
import { localWebSearchFetchPageFacts } from '../lib/facts.ts';
import { claimFetchOutcome } from '../lib/operations.ts';
import { recordWebSearchUsage } from '../lib/usage.ts';
import { required } from '@floway-dev/pipeline';

export const executeLocalWebSearchFetchPageStage = localWebSearchFetchPageFacts.defineStage({
  name: 'local-web-search:execute-fetch-page',
  request: {
    needs: {
      auth: required<GatewayAuth>(),
      backend: required<WebSearchBackend>(),
      backendName: required<WebSearchBackendName>(),
      request: required<Omit<WebSearchFetchPageRequest, 'signal'>>(),
    },
  },
  return: {
    provides: {
      result: required<WebSearchFetchPageResult>(),
    },
  },
  execute: async (facts, scope) => {
    const pageCache = scope.services.localWebSearch.pageCache;
    const cachedPages: LocalWebSearchPageCacheEntry[] = [];
    const uncachedUrls: string[] = [];
    const seen = new Set<string>();

    for (const url of facts.request.urls) {
      if (seen.has(url)) continue;
      seen.add(url);
      const cached = pageCache.get(url);
      if (cached !== undefined) {
        cachedPages.push(cached);
      } else {
        uncachedUrls.push(url);
      }
    }

    if (uncachedUrls.length === 0) {
      return {
        result: {
          type: 'ok',
          pages: cachedPages,
          failures: [],
        },
      };
    }

    if (scope.signal.aborted) {
      if (cachedPages.length === 0) {
        return {
          result: {
            type: 'error',
            errorCode: 'unavailable',
            message: 'Request aborted.',
          },
        };
      }
      return {
        result: {
          type: 'ok',
          pages: cachedPages,
          failures: uncachedUrls.map(url => ({
            url,
            errorCode: 'unavailable',
            message: 'Request aborted.',
          })),
        },
      };
    }

    const fetched = await facts.backend.fetchPage({
      urls: uncachedUrls,
      signal: scope.signal,
    });

    if (fetched.type === 'ok' || !scope.signal.aborted) {
      const keyId = facts.auth.apiKey.id;
      const backendName = facts.backendName;
      const fetchedCount = uncachedUrls.length;
      scope.detach(async worker => {
        await recordWebSearchUsage(worker.services.gatewayRepo, {
          backend: backendName,
          keyId,
          action: 'fetch_page',
          requests: fetchedCount,
        });
      });
    }

    if (fetched.type === 'error') {
      if (cachedPages.length === 0) {
        return { result: fetched };
      }
      return {
        result: {
          type: 'ok',
          pages: cachedPages,
          failures: uncachedUrls.map(url => ({
            url,
            errorCode: fetched.errorCode,
            ...(fetched.message !== undefined ? { message: fetched.message } : {}),
          })),
        },
      };
    }

    // Store every fetched page in the shared pageCache under both its returned
    // URL and the matching requested URL so subsequent hits avoid round-trips.
    const claimedPages = new Set<number>();
    const claimedFailures = new Set<number>();
    const unmatchedUrls: string[] = [];

    for (const requestedUrl of uncachedUrls) {
      const failure = claimFetchOutcome(fetched.failures, claimedFailures, requestedUrl);
      if (failure !== undefined) continue;
      const page = claimFetchOutcome(fetched.pages, claimedPages, requestedUrl);
      if (page !== undefined) {
        pageCache.set(requestedUrl, page);
        pageCache.set(page.url, page);
        continue;
      }
      unmatchedUrls.push(requestedUrl);
    }

    const remainingFailures = fetched.failures.filter((_, index) => !claimedFailures.has(index));
    const remainingPages = fetched.pages.filter((_, index) => !claimedPages.has(index));
    if (unmatchedUrls.length === 1 && remainingFailures.length === 0 && remainingPages.length === 1) {
      const solePage = remainingPages[0]!;
      pageCache.set(unmatchedUrls[0]!, solePage);
      pageCache.set(solePage.url, solePage);
    } else {
      for (const page of remainingPages) {
        pageCache.set(page.url, page);
      }
    }

    return {
      result: {
        type: 'ok',
        pages: [...cachedPages, ...fetched.pages],
        failures: fetched.failures,
      },
    };
  },
});
