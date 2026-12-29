import { backendError } from '../backends/shared.ts';
import type { SearchError } from '../ir/error.ts';
import type { SearchPage } from '../ir/result.ts';
import type { WebSearchFetchPageResult } from '../types.ts';

type PageBatch = Extract<WebSearchFetchPageResult, { type: 'ok' }>;
type Page = PageBatch['pages'][number];
type Failure = PageBatch['failures'][number];

export type PageOutcome =
  | { readonly status: 'ok'; readonly page: SearchPage }
  | { readonly status: 'failed'; readonly scope: 'operation' | 'batch' | 'configuration'; readonly error: SearchError }
  | { readonly status: 'skipped'; readonly reason: 'blocked-url' };

const comparablePageUrl = (value: string): string => {
  try {
    const url = new URL(value);
    // Fragments are never sent to the server and providers routinely omit them
    // from the URL they report after fetching.
    url.hash = '';
    return url.href;
  } catch {
    return value;
  }
};

const success = (requestedUrl: string, page: Page): PageOutcome => ({
  status: 'ok',
  page: {
    requestedUrl,
    returnedUrl: page.url,
    ...(page.title === undefined ? {} : { title: page.title }),
    content: page.content,
    truncated: page.truncated,
    fullContentBytes: page.fullContentBytes,
  },
});

const failure = (entry: Failure | undefined): PageOutcome => ({
  status: 'failed',
  scope: 'operation',
  error: entry === undefined
    ? { code: 'missing-page' }
    : backendError(entry),
});

// A fan-out backend can prove the original URL even across multiple redirects.
// Batch APIs sometimes return only final URLs. Match exact URLs before
// fragment aliases, reuse a matched page across fragment variants of the same
// HTTP URL, and never guess which of several simultaneous redirects went where.
export const matchPages = (
  urls: readonly string[],
  result: PageBatch,
): Map<string, PageOutcome> => {
  const outcomes = new Map<string, PageOutcome>();
  const pages = new Set(result.pages);
  const failures = new Set(result.failures);
  const canonicalPage = new Map<string, Page>();
  const canonicalFailure = new Map<string, Failure>();
  for (const page of pages) {
    if (page.requestedUrl === undefined) continue;
    pages.delete(page);
    canonicalPage.set(comparablePageUrl(page.requestedUrl), page);
    outcomes.set(page.requestedUrl, success(page.requestedUrl, page));
  }

  for (const canonical of [false, true]) {
    const key = canonical ? comparablePageUrl : (url: string) => url;
    const pageByUrl = Map.groupBy(pages, page => key(page.url));
    const failureByUrl = Map.groupBy(failures, entry => key(entry.url));
    for (const url of urls) {
      if (outcomes.has(url)) continue;
      const normalized = key(url);
      const failed = failureByUrl.get(normalized)?.shift();
      if (failed !== undefined) {
        outcomes.set(url, failure(failed));
        failures.delete(failed);
        canonicalFailure.set(comparablePageUrl(failed.url), failed);
        continue;
      }
      const page = pageByUrl.get(normalized)?.shift();
      if (page !== undefined) {
        outcomes.set(url, success(url, page));
        pages.delete(page);
        canonicalPage.set(comparablePageUrl(page.url), page);
        continue;
      }
      if (!canonical) continue;
      const sharedFailure = canonicalFailure.get(normalized);
      if (sharedFailure !== undefined) {
        outcomes.set(url, failure(sharedFailure));
        continue;
      }
      const sharedPage = canonicalPage.get(normalized);
      if (sharedPage !== undefined) {
        outcomes.set(url, success(url, sharedPage));
      }
    }
  }

  const remaining = urls.filter(url => !outcomes.has(url));
  if (remaining.length === 1 && pages.size + failures.size === 1) {
    const url = remaining[0]!;
    const page = pages.values().next().value;
    outcomes.set(url, page === undefined ? failure(failures.values().next().value) : success(url, page));
  } else {
    for (const url of remaining) outcomes.set(url, failure(undefined));
  }
  return outcomes;
};
