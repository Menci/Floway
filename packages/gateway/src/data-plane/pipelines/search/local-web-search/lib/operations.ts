import { normalizeDomainList } from './domain-normalize.ts';
import { truncatePreservingCodePoints } from './truncate.ts';
import type {
  ConfiguredWebSearchBackend,
  WebSearchBackend,
  WebSearchBackendName,
  WebSearchBackendRequest,
  WebSearchBackendResult,
  WebSearchFetchPageRequest,
  WebSearchFetchPageResult,
} from '../../../common/lib/web-search-types.ts';
import type { LocalWebSearchPageCacheEntry } from '../../../common/services.ts';
import { finiteJsonNumberValue } from '@floway-dev/protocols/common';
import type {
  OpenAIResponsesWebSearchAction,
  OpenAIResponsesWebSearchTextResult,
} from '@floway-dev/protocols/openai-responses';

// Search-context-size -> result-count mapping matching openai-python's default `medium`:
// https://github.com/openai/openai-python/blob/f16fbbd2bd25dc1ff150b5f78dbd15ff6bab6d91/src/openai/types/responses/web_search_tool.py#L65-L70
export const CONTEXT_SIZE_TO_MAX_RESULTS: Readonly<Record<'low' | 'medium' | 'high', number>> = {
  low: 10,
  medium: 20,
  high: 40,
};

export const DEFAULT_SEARCH_CONTEXT_SIZE: keyof typeof CONTEXT_SIZE_TO_MAX_RESULTS = 'medium';

const SEARCH_CONTEXT_SIZES = new Set<keyof typeof CONTEXT_SIZE_TO_MAX_RESULTS>(['low', 'medium', 'high']);

export const isSearchContextSize = (value: unknown): value is keyof typeof CONTEXT_SIZE_TO_MAX_RESULTS =>
  typeof value === 'string' && SEARCH_CONTEXT_SIZES.has(value as keyof typeof CONTEXT_SIZE_TO_MAX_RESULTS);

export const maxResultsForContextSize = (size: keyof typeof CONTEXT_SIZE_TO_MAX_RESULTS | undefined): number =>
  CONTEXT_SIZE_TO_MAX_RESULTS[size ?? DEFAULT_SEARCH_CONTEXT_SIZE];

// Codex `response_length` result-count cap:
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/ext/web-search/web_run_description.md#L25-L27
export const SEARCH_RESPONSE_LENGTHS = ['short', 'medium', 'long'] as const;
export type SearchResponseLength = typeof SEARCH_RESPONSE_LENGTHS[number];

export const isSearchResponseLength = (value: unknown): value is SearchResponseLength =>
  typeof value === 'string' && (SEARCH_RESPONSE_LENGTHS as readonly string[]).includes(value);

export const maxResultsForResponseLength = (length: SearchResponseLength): number => {
  switch (length) {
  case 'short': return CONTEXT_SIZE_TO_MAX_RESULTS.low;
  case 'medium': return CONTEXT_SIZE_TO_MAX_RESULTS.medium;
  case 'long': return CONTEXT_SIZE_TO_MAX_RESULTS.high;
  }
};

const MAX_SEARCH_SNIPPET_CHARS = 2_048;

export interface WebSearchFilters {
  allowedDomains?: readonly string[];
  blockedDomains?: readonly string[];
  userLocation?: {
    readonly city?: string;
    readonly region?: string;
    readonly country?: string;
    readonly timezone?: string;
  };
  maxResults?: number;
}

export type WebSearchOperationErrorKind = 'invalid-ref' | 'missing-arg';

export type WebSearchOperation =
  | {
    readonly kind: 'search';
    readonly arrayIndex: number;
    readonly query: string;
    readonly domains?: readonly string[];
    readonly recencyDays?: number;
    readonly error?: string;
    readonly errorKind?: WebSearchOperationErrorKind;
  }
  | {
    readonly kind: 'open';
    readonly arrayIndex: number;
    readonly error?: string;
    readonly errorKind?: WebSearchOperationErrorKind;
    readonly url: string;
  }
  | {
    readonly kind: 'find';
    readonly arrayIndex: number;
    readonly error?: string;
    readonly errorKind?: WebSearchOperationErrorKind;
    readonly url: string;
    readonly pattern: string;
  }
  | {
    readonly kind: 'unsupported';
    readonly subProperty: string;
    readonly arrayIndex: number;
  }
  | {
    readonly kind: 'wrong-type';
    readonly subProperty: 'search_query' | 'open' | 'find';
    readonly actualType: string;
  };

export type ParsedWebSearchOperations =
  | { readonly kind: 'ops'; readonly ops: readonly WebSearchOperation[] }
  | { readonly kind: 'malformed' };

const isUrl = (value: string): boolean => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.hostname === '') return false;
  return true;
};

const refIdError = (refId: string): string =>
  `Error: ref_id must be a fully-qualified URL in the gateway shim (got '${refId}'). The gateway shim does not preserve prior-call ids across turns.`;

const missingArgError = (field: string): string =>
  `Error: missing required argument "${field}".`;

const SUPPORTED_KEYS: ReadonlySet<string> = new Set(['search_query', 'open', 'find']);

const LOCAL_SUPPORTED_COMMAND_FIELDS: Readonly<Record<'search_query' | 'open' | 'find', ReadonlySet<string>>> = {
  search_query: new Set(['q', 'recency', 'domains']),
  open: new Set(['ref_id']),
  find: new Set(['ref_id', 'pattern']),
};

export const UNSUPPORTED_LOCAL_WEB_SEARCH_FEATURE_ERROR_NAME = 'UnsupportedLocalWebSearchFeatureError';

export class UnsupportedLocalWebSearchFeatureError extends Error {
  constructor(path: string) {
    super(`The configured web search backend does not implement OpenAI search feature \`${path}\`.`);
    this.name = UNSUPPORTED_LOCAL_WEB_SEARCH_FEATURE_ERROR_NAME;
  }
}

const assertObjectHasOnly = (
  value: unknown,
  allowed: ReadonlySet<string>,
  path: string,
): void => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  for (const [key, field] of Object.entries(value)) {
    if (field === null) continue;
    if (!allowed.has(key)) throw new UnsupportedLocalWebSearchFeatureError(`${path}.${key}`);
  }
};

const SUPPORTED_SCALAR_COMMANDS: ReadonlySet<string> = new Set(['response_length']);

// OpenAI Codex source of truth for SearchCommands:
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L31-L213
export const assertLocalWebSearchSupport = (commands: Record<string, unknown>): void => {
  for (const [key, value] of Object.entries(commands)) {
    if (value === null) continue;
    if (SUPPORTED_SCALAR_COMMANDS.has(key)) {
      if (!isSearchResponseLength(value)) throw new UnsupportedLocalWebSearchFeatureError(`commands.${key}`);
      continue;
    }
    if (!SUPPORTED_KEYS.has(key)) throw new UnsupportedLocalWebSearchFeatureError(`commands.${key}`);
    if (!Array.isArray(value)) continue;
    const allowed = LOCAL_SUPPORTED_COMMAND_FIELDS[key as keyof typeof LOCAL_SUPPORTED_COMMAND_FIELDS];
    for (let index = 0; index < value.length; index++) {
      assertObjectHasOnly(value[index], allowed, `commands.${key}[${index}]`);
    }
  }
};

const stringField = (entry: unknown, key: string): string => {
  if (entry === null || typeof entry !== 'object') return '';
  const value = (entry as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
};

const describeJsonType = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

export const parseWebSearchOperations = (args: Record<string, unknown> | null): ParsedWebSearchOperations => {
  if (args === null) return { kind: 'malformed' };
  const ops: WebSearchOperation[] = [];

  const searchQuery = args.search_query;
  if (searchQuery !== undefined) {
    if (!Array.isArray(searchQuery)) {
      ops.push({ kind: 'wrong-type', subProperty: 'search_query', actualType: describeJsonType(searchQuery) });
    } else {
      for (let i = 0; i < searchQuery.length; i++) {
        const entry = searchQuery[i];
        const q = stringField(entry, 'q');
        if (q === '') {
          ops.push({ kind: 'search', arrayIndex: i, query: '', error: missingArgError('q'), errorKind: 'missing-arg' });
          continue;
        }
        const domainsValue = entry !== null && typeof entry === 'object'
          ? (entry as Record<string, unknown>).domains
          : undefined;
        const domains = Array.isArray(domainsValue)
          ? domainsValue.filter((domain): domain is string => typeof domain === 'string')
          : undefined;
        const recencyValue = entry !== null && typeof entry === 'object'
          ? (entry as Record<string, unknown>).recency
          : undefined;
        const recencyNumeric = finiteJsonNumberValue(recencyValue);
        const recencyDays = recencyNumeric !== undefined && Number.isInteger(recencyNumeric) && recencyNumeric >= 0
          ? recencyNumeric
          : undefined;
        ops.push({
          kind: 'search',
          arrayIndex: i,
          query: q,
          ...(domains !== undefined && domains.length > 0 ? { domains } : {}),
          ...(recencyDays !== undefined ? { recencyDays } : {}),
        });
      }
    }
  }

  const open = args.open;
  if (open !== undefined) {
    if (!Array.isArray(open)) {
      ops.push({ kind: 'wrong-type', subProperty: 'open', actualType: describeJsonType(open) });
    } else {
      for (let i = 0; i < open.length; i++) {
        const refId = stringField(open[i], 'ref_id');
        if (refId === '') {
          ops.push({ kind: 'open', arrayIndex: i, url: '', error: missingArgError('ref_id'), errorKind: 'missing-arg' });
          continue;
        }
        if (!isUrl(refId)) {
          ops.push({ kind: 'open', arrayIndex: i, url: refId, error: refIdError(refId), errorKind: 'invalid-ref' });
          continue;
        }
        ops.push({ kind: 'open', arrayIndex: i, url: refId });
      }
    }
  }

  const find = args.find;
  if (find !== undefined) {
    if (!Array.isArray(find)) {
      ops.push({ kind: 'wrong-type', subProperty: 'find', actualType: describeJsonType(find) });
    } else {
      for (let i = 0; i < find.length; i++) {
        const refId = stringField(find[i], 'ref_id');
        const pattern = stringField(find[i], 'pattern');
        if (refId === '') {
          ops.push({ kind: 'find', arrayIndex: i, url: '', pattern, error: missingArgError('ref_id'), errorKind: 'missing-arg' });
          continue;
        }
        if (!isUrl(refId)) {
          ops.push({ kind: 'find', arrayIndex: i, url: refId, pattern, error: refIdError(refId), errorKind: 'invalid-ref' });
          continue;
        }
        if (pattern === '') {
          ops.push({ kind: 'find', arrayIndex: i, url: refId, pattern: '', error: missingArgError('pattern'), errorKind: 'missing-arg' });
          continue;
        }
        ops.push({ kind: 'find', arrayIndex: i, url: refId, pattern });
      }
    }
  }

  for (const key of Object.keys(args)) {
    if (SUPPORTED_KEYS.has(key) || SUPPORTED_SCALAR_COMMANDS.has(key)) continue;
    const value = args[key];
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        ops.push({ kind: 'unsupported', subProperty: key, arrayIndex: i });
      }
    } else {
      ops.push({ kind: 'unsupported', subProperty: key, arrayIndex: 0 });
    }
  }

  return { kind: 'ops', ops };
};

export interface LocalWebSearchSearchDispatchArgs {
  readonly backend: WebSearchBackend;
  readonly backendName: WebSearchBackendName;
  readonly request: Omit<WebSearchBackendRequest, 'signal'>;
}

export interface LocalWebSearchFetchPageDispatchArgs {
  readonly backend: WebSearchBackend;
  readonly backendName: WebSearchBackendName;
  readonly request: Omit<WebSearchFetchPageRequest, 'signal'>;
}

export interface WebSearchExecutionSession {
  readonly responseLength?: SearchResponseLength;
  readonly getBackend: () => Promise<ConfiguredWebSearchBackend>;
  readonly executeSearch: (args: LocalWebSearchSearchDispatchArgs) => Promise<WebSearchBackendResult>;
  readonly executeFetchPage: (args: LocalWebSearchFetchPageDispatchArgs) => Promise<WebSearchFetchPageResult>;
  readonly filters: WebSearchFilters;
  readonly pageCache: Map<string, LocalWebSearchPageCacheEntry>;
  readonly includeSearchActionSources: boolean;
  readonly signal?: AbortSignal | undefined;
}

export interface WebSearchCallIR {
  readonly action: OpenAIResponsesWebSearchAction;
  readonly results: OpenAIResponsesWebSearchTextResult[];
  readonly outputText?: string;
}

const searchIrFromQueries = (
  queries: string[],
  results: OpenAIResponsesWebSearchTextResult[],
  sources?: { type: 'url'; url: string }[],
): WebSearchCallIR => ({
  action: {
    type: 'search',
    query: queries.join(' | '),
    queries,
    ...(sources !== undefined ? { sources } : {}),
  },
  results,
});

const searchIr = (
  query: string,
  results: OpenAIResponsesWebSearchTextResult[],
  sources?: { type: 'url'; url: string }[],
): WebSearchCallIR => searchIrFromQueries([query], results, sources);

const openPageIr = (
  url: string | undefined,
  results: OpenAIResponsesWebSearchTextResult[],
): WebSearchCallIR => ({
  action: url !== undefined && url.length > 0
    ? { type: 'open_page', url }
    : { type: 'open_page' },
  results,
});

const findInPageIr = (
  url: string,
  pattern: string,
  results: OpenAIResponsesWebSearchTextResult[],
): WebSearchCallIR => ({
  action: { type: 'find_in_page', url, pattern },
  results,
});

export const schemaErrorIr = (
  queryLabel: string,
  title: string,
  snippet: string,
): WebSearchCallIR => ({
  action: { type: 'search', query: queryLabel, queries: [queryLabel] },
  results: [{ type: 'text_result', url: '', title, snippet }],
});

export const unsupportedLocalWebSearchFeatureIr = (
  action: OpenAIResponsesWebSearchAction,
  message: string,
): WebSearchCallIR => ({
  action,
  results: [{ type: 'text_result', url: '', title: 'Unsupported search feature', snippet: message }],
  outputText: message,
});

// Phrasings align with OpenAI's gpt-oss simple_browser tool:
// https://github.com/openai/gpt-oss/blob/285b05d96dea9ce7da52ecbbe86791f18239c510/gpt_oss/tools/simple_browser/simple_browser_tool.py#L246
// https://github.com/openai/gpt-oss/blob/285b05d96dea9ce7da52ecbbe86791f18239c510/gpt_oss/tools/simple_browser/simple_browser_tool.py#L444-L445
// https://github.com/BerriAI/litellm/blob/6a797f97b22d74cc5603ddacb16e38bf4a259858/litellm/integrations/websearch_interception/handler.py#L180-L186
const searchFailedText = (backendMessage: string): string =>
  `Search failed: ${backendMessage}`;

const openFailedText = (url: string, backendMessage: string): string =>
  `Error fetching URL \`${url}\`: ${backendMessage}`;

const unsupportedOperationError = (subProperty: string): UnsupportedLocalWebSearchFeatureError =>
  new UnsupportedLocalWebSearchFeatureError(`commands.${subProperty}`);

const wrongTypeOperationText = (subProperty: string, actualType: string): string =>
  `Error: the \`${subProperty}\` sub-property must be an array of objects; got ${actualType}.`;

const errorSnippet = (title: string, snippet: string): OpenAIResponsesWebSearchTextResult => ({
  type: 'text_result',
  url: '',
  title,
  snippet,
});

export const actionSearchQueries = (action: Extract<OpenAIResponsesWebSearchAction, { type: 'search' }>): string[] => {
  if (action.queries !== undefined) return action.queries;
  if (action.query !== undefined) return [action.query];
  return [];
};

const formatSearchResultsText = (query: string, results: readonly OpenAIResponsesWebSearchTextResult[]): string => {
  const header = `Search results for "${query}":`;
  if (results.length === 0) return `${header}\n\n(no results)`;
  const sections = results.map((result, index) => `[${index + 1}] ${result.title}\n${result.url}\n${result.snippet}`);
  return `${header}\n\n${sections.join('\n\n')}`;
};

const renderOperationOutputText = (
  action: OpenAIResponsesWebSearchAction,
  results: readonly OpenAIResponsesWebSearchTextResult[],
): string => {
  switch (action.type) {
  case 'search': {
    const queryLabel = actionSearchQueries(action).join(' | ');
    return formatSearchResultsText(queryLabel, results);
  }
  case 'open_page': {
    if (results.length === 0) {
      const url = action.url ?? '(no url)';
      return `Open ${url}: (no body returned)`;
    }
    return results[0]!.snippet;
  }
  case 'find_in_page':
    return results.length > 0 ? results[0]!.snippet : '';
  }
};

export const renderWebSearchCallOutput = (ir: WebSearchCallIR): string =>
  ir.outputText ?? renderOperationOutputText(ir.action, ir.results);

const matchesAnyDomain = (hostname: string, domains: readonly string[]): boolean => {
  for (const domain of domains) {
    if (hostname === domain || hostname.endsWith(`.${domain}`)) return true;
  }
  return false;
};

export const isUrlAllowed = (url: string, filter: WebSearchFilters): boolean => {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return false;
  }
  const blocked = normalizeDomainList(filter.blockedDomains);
  if (blocked.length > 0 && matchesAnyDomain(hostname, blocked)) {
    return false;
  }
  const allowed = normalizeDomainList(filter.allowedDomains);
  if (allowed.length > 0 && !matchesAnyDomain(hostname, allowed)) {
    return false;
  }
  return true;
};

interface FindMatch {
  readonly before: string;
  readonly matched: string;
  readonly after: string;
}

export const findMatches = (
  text: string,
  pattern: string,
  opts: { readonly maxMatches: number; readonly contextChars: number },
): FindMatch[] => {
  if (pattern.length === 0) return [];
  const lowerText = text.toLowerCase();
  const lowerPat = pattern.toLowerCase();
  const matches: FindMatch[] = [];
  let from = 0;
  while (matches.length < opts.maxMatches) {
    const idx = lowerText.indexOf(lowerPat, from);
    if (idx < 0) break;
    const beforeStart = Math.max(0, idx - opts.contextChars);
    const afterEnd = Math.min(text.length, idx + lowerPat.length + opts.contextChars);
    matches.push({
      before: text.slice(beforeStart, idx),
      matched: text.slice(idx, idx + lowerPat.length),
      after: text.slice(idx + lowerPat.length, afterEnd),
    });
    from = idx + lowerPat.length;
  }
  return matches;
};

export const formatMatches = (pattern: string, url: string, matches: readonly FindMatch[]): string => {
  if (matches.length === 0) return `No matching \`${pattern}\` found on ${url}.`;
  const noun = matches.length === 1 ? 'match' : 'matches';
  const lines: string[] = [`${matches.length} ${noun} for pattern: \`${pattern}\``, ''];
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i]!;
    lines.push(`Match ${i + 1}:`);
    lines.push(`"...${match.before}[${match.matched}]${match.after}..."`);
    lines.push('');
  }
  return lines.join('\n').trimEnd();
};

const truncateString = (value: string, maxChars: number): string =>
  value.length <= maxChars ? value : `${truncatePreservingCodePoints(value, maxChars)}…`;

const resolveActiveBackend = async (
  session: WebSearchExecutionSession,
): Promise<{ readonly backend: WebSearchBackend; readonly backendName: WebSearchBackendName } | { readonly unavailable: string }> => {
  const configured = await session.getBackend();
  if (configured.type === 'enabled') {
    return { backend: configured.impl, backendName: configured.backend };
  }
  if (configured.type === 'disabled') {
    return { unavailable: 'Web search backend is not configured on this gateway.' };
  }
  return { unavailable: `Web search backend ${configured.backend} is missing its credential on this gateway.` };
};

interface SearchQueryOutcome {
  readonly results: OpenAIResponsesWebSearchTextResult[];
  readonly sources?: { type: 'url'; url: string }[];
}

const intersectAllowedDomains = (
  filters: readonly string[] | undefined,
  queryDomains: readonly string[] | undefined,
): string[] | undefined => {
  if (queryDomains === undefined) return filters === undefined ? undefined : [...filters];
  if (filters === undefined) return [...queryDomains];
  const allowed = new Set(filters);
  return queryDomains.filter(domain => allowed.has(domain));
};

const runOneSearchQuery = async (
  op: Extract<WebSearchOperation, { kind: 'search' }>,
  session: WebSearchExecutionSession,
  active: { readonly backend: WebSearchBackend; readonly backendName: WebSearchBackendName },
): Promise<SearchQueryOutcome> => {
  const allowedDomains = intersectAllowedDomains(session.filters.allowedDomains, op.domains);
  if (allowedDomains?.length === 0) {
    return { results: [] };
  }
  if (session.signal?.aborted) {
    return { results: [] };
  }

  const maxResults = session.responseLength !== undefined
    ? maxResultsForResponseLength(session.responseLength)
    : session.filters.maxResults;
  const searchRequest: Omit<WebSearchBackendRequest, 'signal'> = {
    query: op.query,
    ...(maxResults !== undefined ? { maxResults } : {}),
    ...(allowedDomains !== undefined ? { allowedDomains } : {}),
    ...(session.filters.blockedDomains !== undefined ? { blockedDomains: session.filters.blockedDomains } : {}),
    ...(session.filters.userLocation !== undefined ? { userLocation: session.filters.userLocation } : {}),
    ...(op.recencyDays !== undefined ? { recencyDays: op.recencyDays } : {}),
  };

  const result = await session.executeSearch({
    backend: active.backend,
    backendName: active.backendName,
    request: searchRequest,
  });

  if (result.type === 'error') {
    if (session.signal?.aborted) {
      return { results: [] };
    }
    const msg = result.message ?? result.errorCode;
    return { results: [errorSnippet('Search error', searchFailedText(msg))] };
  }

  const results: OpenAIResponsesWebSearchTextResult[] = result.results.map(entry => ({
    type: 'text_result' as const,
    url: entry.source,
    title: entry.title,
    snippet: truncateString(entry.content.map(content => content.text).join('\n'), MAX_SEARCH_SNIPPET_CHARS),
  }));
  const sources = session.includeSearchActionSources
    ? result.results.map(entry => ({ type: 'url' as const, url: entry.source }))
    : undefined;
  return sources !== undefined ? { results, sources } : { results };
};

const runBackendSearch = async (
  op: Extract<WebSearchOperation, { kind: 'search' }>,
  session: WebSearchExecutionSession,
): Promise<WebSearchCallIR> => {
  if (op.error !== undefined) {
    const title = op.errorKind === 'missing-arg' ? 'Missing argument' : 'Invalid ref_id';
    return searchIr(op.query, [errorSnippet(title, op.error)]);
  }
  const active = await resolveActiveBackend(session);
  if ('unavailable' in active) {
    return searchIr(op.query, [errorSnippet('Search error', searchFailedText(active.unavailable))]);
  }
  const { results, sources } = await runOneSearchQuery(op, session, active);
  return searchIr(op.query, results, sources);
};

export const runBackendSearchMulti = async (
  ops: readonly Extract<WebSearchOperation, { kind: 'search' }>[],
  session: WebSearchExecutionSession,
): Promise<WebSearchCallIR> => {
  const queries = ops.map(op => op.query);
  const active = await resolveActiveBackend(session);
  if ('unavailable' in active) {
    return searchIrFromQueries(queries, [errorSnippet('Search error', searchFailedText(active.unavailable))]);
  }
  const perQuery = await Promise.all(ops.map(op => runOneSearchQuery(op, session, active)));
  const mergedResults = perQuery.flatMap(result => result.results);
  const mergedSources = session.includeSearchActionSources
    ? perQuery.flatMap(result => result.sources ?? [])
    : undefined;
  return searchIrFromQueries(queries, mergedResults, mergedSources);
};

type FetchAndCacheResult =
  | { readonly ok: true; readonly cached: LocalWebSearchPageCacheEntry }
  | { readonly ok: false; readonly output: string };

export type WebSearchPageFetchMap = Map<string, FetchAndCacheResult>;

export const comparablePageUrl = (value: string): string => {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.href;
  } catch {
    return value;
  }
};

export const claimFetchOutcome = <Outcome extends { readonly url: string }>(
  outcomes: readonly Outcome[],
  claimed: Set<number>,
  requestedUrl: string,
): Outcome | undefined => {
  let index = outcomes.findIndex((outcome, outcomeIndex) => !claimed.has(outcomeIndex) && outcome.url === requestedUrl);
  if (index === -1) {
    const comparable = comparablePageUrl(requestedUrl);
    index = outcomes.findIndex((outcome, outcomeIndex) =>
      !claimed.has(outcomeIndex) && comparablePageUrl(outcome.url) === comparable);
  }
  if (index === -1) return undefined;
  claimed.add(index);
  return outcomes[index];
};

const runBatchFetch = async (
  needFetch: readonly string[],
  session: WebSearchExecutionSession,
): Promise<WebSearchPageFetchMap> => {
  const perUrl: WebSearchPageFetchMap = new Map();
  const active = await resolveActiveBackend(session);
  if ('unavailable' in active) {
    for (const url of needFetch) {
      perUrl.set(url, { ok: false, output: openFailedText(url, active.unavailable) });
    }
    return perUrl;
  }

  if (session.signal?.aborted) {
    for (const url of needFetch) {
      perUrl.set(url, { ok: false, output: openFailedText(url, 'Request aborted.') });
    }
    return perUrl;
  }

  const result = await session.executeFetchPage({
    backend: active.backend,
    backendName: active.backendName,
    request: { urls: needFetch },
  });

  if (result.type === 'error') {
    const msg = session.signal?.aborted ? 'Request aborted.' : (result.message ?? result.errorCode);
    for (const url of needFetch) {
      perUrl.set(url, { ok: false, output: openFailedText(url, msg) });
    }
    return perUrl;
  }

  type UpstreamOutcome =
    | { readonly type: 'failure'; readonly value: typeof result.failures[number] }
    | { readonly type: 'page'; readonly value: typeof result.pages[number] };
  const outcomes = new Map<string, UpstreamOutcome>();
  const unmatchedUrls: string[] = [];
  const claimedFailures = new Set<number>();
  const claimedPages = new Set<number>();

  for (const url of needFetch) {
    const failure = claimFetchOutcome(result.failures, claimedFailures, url);
    if (failure !== undefined) {
      outcomes.set(url, { type: 'failure', value: failure });
      continue;
    }
    const page = claimFetchOutcome(result.pages, claimedPages, url);
    if (page !== undefined) {
      outcomes.set(url, { type: 'page', value: page });
      continue;
    }
    unmatchedUrls.push(url);
  }

  const remainingFailures = result.failures.filter((_, index) => !claimedFailures.has(index));
  const remainingPages = result.pages.filter((_, index) => !claimedPages.has(index));
  if (unmatchedUrls.length === 1 && remainingFailures.length + remainingPages.length === 1) {
    const url = unmatchedUrls.pop()!;
    if (remainingFailures.length === 1) outcomes.set(url, { type: 'failure', value: remainingFailures[0]! });
    else outcomes.set(url, { type: 'page', value: remainingPages[0]! });
  }

  for (const url of needFetch) {
    const outcome = outcomes.get(url);
    if (outcome?.type === 'failure') {
      const failure = outcome.value;
      perUrl.set(url, { ok: false, output: openFailedText(url, failure.message ?? failure.errorCode) });
      continue;
    }
    if (outcome?.type !== 'page') {
      perUrl.set(url, { ok: false, output: openFailedText(url, 'No page returned') });
      continue;
    }
    const page = outcome.value;
    const entry: LocalWebSearchPageCacheEntry = {
      url: page.url,
      content: page.content,
      truncated: page.truncated,
      fullContentBytes: page.fullContentBytes,
      ...(page.title === undefined ? {} : { title: page.title }),
    };
    session.pageCache.set(url, entry);
    perUrl.set(url, { ok: true, cached: entry });
  }
  return perUrl;
};

const fetchAndCacheManyPages = async (
  urls: readonly string[],
  session: WebSearchExecutionSession,
): Promise<WebSearchPageFetchMap> => {
  const results: WebSearchPageFetchMap = new Map();
  const needFetch: string[] = [];
  const seen = new Set<string>();

  for (const url of urls) {
    if (seen.has(url)) continue;
    seen.add(url);
    const cached = session.pageCache.get(url);
    if (cached !== undefined) {
      results.set(url, { ok: true, cached });
      continue;
    }
    needFetch.push(url);
  }

  if (needFetch.length > 0) {
    const perUrl = await runBatchFetch(needFetch, session);
    for (const url of needFetch) {
      results.set(url, perUrl.get(url)!);
    }
  }
  return results;
};

export const startBatchFetch = async (
  parsed: ParsedWebSearchOperations,
  session: WebSearchExecutionSession,
): Promise<WebSearchPageFetchMap> => {
  if (parsed.kind !== 'ops') return new Map();
  const batchUrls: string[] = [];
  const blockedUrls: string[] = [];
  const seen = new Set<string>();
  for (const op of parsed.ops) {
    if (op.kind !== 'open' && op.kind !== 'find') continue;
    if (op.error !== undefined) continue;
    const url = op.url;
    if (url === '') continue;
    if (seen.has(url)) continue;
    seen.add(url);
    if (!isUrlAllowed(url, session.filters)) {
      blockedUrls.push(url);
      continue;
    }
    batchUrls.push(url);
  }
  const fetched = await fetchAndCacheManyPages(batchUrls, session);
  for (const url of blockedUrls) {
    fetched.set(url, { ok: false, output: openFailedText(url, 'Blocked by tool filters') });
  }
  return fetched;
};

const openPageSuccessIr = (url: string, cached: LocalWebSearchPageCacheEntry): WebSearchCallIR => {
  const body = cached.content
    + (cached.truncated
      ? `\n\n[Content truncated; full page is ${cached.fullContentBytes} bytes. Use the \`find\` sub-property with a pattern to locate specific content.]`
      : '');
  return openPageIr(url, [{
    type: 'text_result',
    url,
    title: cached.title ?? '',
    snippet: body,
  }]);
};

const runBackendOpenPage = async (
  op: Extract<WebSearchOperation, { kind: 'open' }>,
  batch: WebSearchPageFetchMap,
): Promise<WebSearchCallIR> => {
  const url = op.url;
  if (op.error !== undefined) {
    const title = op.errorKind === 'missing-arg' ? 'Missing argument' : 'Invalid ref_id';
    return searchIr(op.url, [errorSnippet(title, op.error)]);
  }
  const fetched = batch.get(url)!;
  if (!fetched.ok) {
    return openPageIr(url, [errorSnippet('Open page error', fetched.output)]);
  }
  return openPageSuccessIr(url, fetched.cached);
};

const runBackendFind = async (
  op: Extract<WebSearchOperation, { kind: 'find' }>,
  batch: WebSearchPageFetchMap,
): Promise<WebSearchCallIR> => {
  const { url, pattern } = op;
  if (op.error !== undefined) {
    const title = op.errorKind === 'missing-arg' ? 'Missing argument' : 'Invalid ref_id';
    return findInPageIr(url, pattern, [errorSnippet(title, op.error)]);
  }
  const fetched = batch.get(url)!;
  if (!fetched.ok) {
    return findInPageIr(url, pattern, [errorSnippet('Find error', fetched.output)]);
  }
  const matches = findMatches(fetched.cached.content, pattern, {
    maxMatches: 10,
    contextChars: 200,
  });
  const title = matches.length === 0 ? 'No match' : 'Matches';
  return findInPageIr(url, pattern, [{
    type: 'text_result',
    url,
    title,
    snippet: formatMatches(pattern, url, matches),
  }]);
};

export const executeOperationToIr = async (
  op: WebSearchOperation,
  session: WebSearchExecutionSession,
  batch: WebSearchPageFetchMap,
): Promise<WebSearchCallIR> => {
  switch (op.kind) {
  case 'search':
    return await runBackendSearch(op, session);
  case 'open':
    return await runBackendOpenPage(op, batch);
  case 'find':
    return await runBackendFind(op, batch);
  case 'unsupported':
    throw unsupportedOperationError(op.subProperty);
  case 'wrong-type':
    return schemaErrorIr(
      `wrong-type sub-property: ${op.subProperty}`,
      'Malformed sub-property',
      wrongTypeOperationText(op.subProperty, op.actualType),
    );
  }
};

export const executeOperationToText = async (
  op: WebSearchOperation,
  session: WebSearchExecutionSession,
  batch: WebSearchPageFetchMap,
): Promise<string> => {
  switch (op.kind) {
  case 'unsupported':
    throw unsupportedOperationError(op.subProperty);
  case 'wrong-type':
    return wrongTypeOperationText(op.subProperty, op.actualType);
  default: {
    const ir = await executeOperationToIr(op, session, batch);
    return renderWebSearchCallOutput(ir);
  }
  }
};
