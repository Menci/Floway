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
// Batch APIs sometimes return only final URLs. Match exact URLs before aliases,
// and never guess which of several simultaneous redirects went where.
export const matchPages = (
  urls: readonly string[],
  result: PageBatch,
  matching: 'one-to-one' | 'by-url',
): Map<string, PageOutcome> => {
  const outcomes = new Map<string, PageOutcome>();
  const pages = new Set(result.pages);
  const failures = new Set(result.failures);
  const byUrl = matching === 'by-url';
  for (const page of pages) {
    if (page.requestedUrl === undefined) continue;
    pages.delete(page);
    outcomes.set(page.requestedUrl, success(page.requestedUrl, page));
  }

  // Lookups by URL may reuse a page across fragment variants. One-to-one
  // matching claims each outcome only once, including per-URL failures.
  for (const canonical of [false, true]) {
    if (pages.size === 0 && failures.size === 0) break;
    const key = canonical ? comparablePageUrl : (url: string) => url;
    const pageByUrl = Map.groupBy(pages, page => key(page.url));
    const failureByUrl = byUrl ? undefined : Map.groupBy(failures, entry => key(entry.url));
    for (const url of urls) {
      if (outcomes.has(url)) continue;
      const normalized = key(url);
      const failed = failureByUrl?.get(normalized)?.shift();
      if (failed !== undefined) {
        outcomes.set(url, failure(failed));
        failures.delete(failed);
        continue;
      }
      const candidates = pageByUrl.get(normalized);
      const page = byUrl ? candidates?.at(-1) : candidates?.shift();
      if (page === undefined) continue;
      outcomes.set(url, success(url, page));
      if (!byUrl) pages.delete(page);
    }
  }

  const remaining = urls.filter(url => !outcomes.has(url));
  if (remaining.length === 1 && (byUrl ? urls.length === 1 && pages.size === 1 : pages.size + failures.size === 1)) {
    const url = remaining[0]!;
    const page = pages.values().next().value;
    outcomes.set(url, page === undefined ? failure(failures.values().next().value) : success(url, page));
  } else {
    for (const url of remaining) outcomes.set(url, failure(byUrl ? result.failures.find(entry => entry.url === url) : undefined));
  }
  return outcomes;
};
