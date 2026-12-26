import { UnsupportedLocalWebSearchFeatureError, type LocalOperation, type OpenAISearchCommand } from './commands.ts';
import {
  truncatePreservingCodePoints,
  type SearchMatch,
  type SearchOutcome,
  type SearchResultIR,
} from '@floway-dev/gateway-web-search';
import type { OpenAIResponsesWebSearchAction, OpenAIResponsesWebSearchTextResult } from '@floway-dev/protocols/openai-responses';

// Per-snippet char cap on a search result's rendered text. Providers like
// Tavily can return multi-KB snippets per hit; without this cap a single
// noisy query can blow the upstream context window. Independent of the
// provider-enforced 10 KiB cap on open_page bodies.
const MAX_SEARCH_SNIPPET_CHARS = 2_048;

// This exact shape is part of the signed hosted-tool v1 carrier. Only the
// model-visible projection is retained across turns, never the execution IR.
export interface ResponsesWebSearchReplayData {
  readonly action: OpenAIResponsesWebSearchAction;
  readonly results: OpenAIResponsesWebSearchTextResult[];
  readonly outputText?: string;
}

// No native action.type fits the shim-only error classes (unknown
// sub-property, malformed args); encode them via action.type:'search' with
// the diagnostic in queries[0] so wire-typed SDKs still parse the item.
export const schemaDiagnostic = (
  queryLabel: string,
  title: string,
  snippet: string,
): ResponsesWebSearchReplayData => ({
  action: { type: 'search', query: queryLabel, queries: [queryLabel] },
  results: [{ type: 'text_result', url: '', title, snippet }],
});

export const unsupportedFeatureDiagnostic = (
  action: OpenAIResponsesWebSearchAction,
  message: string,
): ResponsesWebSearchReplayData => ({
  action,
  results: [{ type: 'text_result', url: '', title: 'Unsupported search feature', snippet: message }],
  outputText: message,
});

// ── Error / not-supported text ──
// Phrasings closely follow OpenAI's gpt-oss reference simple_browser tool so
// gpt-oss-family models (trained on those exact phrasings) recognize the
// structure; non-OpenAI models read them as plain natural-language output.
//
// References (pinned to commit 285b05d for stable line numbers):
// - gpt-oss simple_browser_tool.py `find` no-match phrase, line 246:
//   https://github.com/openai/gpt-oss/blob/285b05d96dea9ce7da52ecbbe86791f18239c510/gpt_oss/tools/simple_browser/simple_browser_tool.py#L246
// - gpt-oss simple_browser_tool.py `BackendError` fetching phrase, lines 444-445:
//   https://github.com/openai/gpt-oss/blob/285b05d96dea9ce7da52ecbbe86791f18239c510/gpt_oss/tools/simple_browser/simple_browser_tool.py#L444-L445
// - litellm `Search failed: <e>` idiom:
//   https://github.com/BerriAI/litellm/blob/6a797f97b22d74cc5603ddacb16e38bf4a259858/litellm/integrations/websearch_interception/handler.py#L180-L186
const searchFailedText = (backendMessage: string): string =>
  `Search failed: ${backendMessage}`;

const openFailedText = (url: string, backendMessage: string): string =>
  `Error fetching URL \`${url}\`: ${backendMessage}`;

const wrongTypeOperationText = (subProperty: string, actualType: string): string =>
  `Error: the \`${subProperty}\` sub-property must be an array of objects; got ${actualType}.`;

const errorSnippet = (title: string, snippet: string): OpenAIResponsesWebSearchTextResult => ({
  type: 'text_result',
  url: '',
  title,
  snippet,
});

// openai-python `ActionSearch.query` is a single string; some clients send
// only `queries[]`. Accept both: the engine emits both fields on every
// search action so typed SDKs reading either one keep working.
export const actionSearchQueries = (action: Extract<OpenAIResponsesWebSearchAction, { type: 'search' }>): string[] => {
  if (action.queries !== undefined) return action.queries;
  if (action.query !== undefined) return [action.query];
  return [];
};

// Numeric `[N]` references in the snippet body let the model cite specific
// search hits in its final answer. Empty results emit `(no results)` rather
// than a bare header so the model recognizes the call ran successfully but
// returned nothing.
const formatSearchResultsText = (query: string, results: readonly OpenAIResponsesWebSearchTextResult[]): string => {
  const header = `Search results for "${query}":`;
  if (results.length === 0) return `${header}\n\n(no results)`;
  const sections = results.map((r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${r.snippet}`);
  return `${header}\n\n${sections.join('\n\n')}`;
};

const renderOperationOutputText = (action: OpenAIResponsesWebSearchAction, results: OpenAIResponsesWebSearchTextResult[]): string => {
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
    return results[0].snippet;
  }
  case 'find_in_page':
    return results.length > 0 ? results[0].snippet : '';
  }
};

export const renderWebSearchCallOutput = (data: ResponsesWebSearchReplayData): string =>
  data.outputText ?? renderOperationOutputText(data.action, data.results);

const formatMatches = (pattern: string, url: string, matches: readonly SearchMatch[]): string => {
  if (matches.length === 0) return `No matching \`${pattern}\` found on ${url}.`;
  const noun = matches.length === 1 ? 'match' : 'matches';
  const lines: string[] = [`${matches.length} ${noun} for pattern: \`${pattern}\``, ''];
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    lines.push(`Match ${i + 1}:`);
    lines.push(`"...${m.before}[${m.matched}]${m.after}..."`);
    lines.push('');
  }
  return lines.join('\n').trimEnd();
};

const truncateString = (s: string, maxChars: number): string =>
  s.length <= maxChars ? s : `${truncatePreservingCodePoints(s, maxChars)}…`;

const queryResults = (outcome: SearchOutcome<LocalOperation>): OpenAIResponsesWebSearchTextResult[] => {
  if (outcome.status === 'skipped') return [];
  if (outcome.status === 'failed') {
    return [errorSnippet('Search error', searchFailedText(outcome.error.message ?? outcome.error.code))];
  }
  if (outcome.value.kind !== 'search') throw new Error('Expected a web search outcome');
  return outcome.value.hits.map(hit => ({
    type: 'text_result',
    url: hit.url,
    title: hit.title,
    snippet: truncateString(hit.content.map(block => block.text).join('\n'), MAX_SEARCH_SNIPPET_CHARS),
  }));
};

const pageResult = (
  op: Extract<OpenAISearchCommand, { kind: 'open' | 'find' }>,
  outcome: SearchOutcome<LocalOperation>,
): OpenAIResponsesWebSearchTextResult => {
  const { url } = op;
  if (outcome.status !== 'ok') {
    const detail = outcome.status === 'skipped' ? 'Blocked by tool filters'
      : outcome.error.code === 'missing-page' ? 'No page returned'
        : outcome.error.message ?? outcome.error.code;
    return errorSnippet(op.kind === 'open' ? 'Open page error' : 'Find error', openFailedText(url, detail));
  }
  if (op.kind === 'open' && outcome.value.kind === 'open') {
    const { page } = outcome.value;
    const snippet = page.content + (page.truncated
      ? `\n\n[Content truncated; full page is ${page.fullContentBytes} bytes. Use the \`find\` sub-property with a pattern to locate specific content.]`
      : '');
    return { type: 'text_result', url, title: page.title ?? '', snippet };
  }
  if (op.kind === 'find' && outcome.value.kind === 'find') {
    const { matches } = outcome.value.result;
    return {
      type: 'text_result',
      url,
      title: matches.length === 0 ? 'No match' : 'Matches',
      snippet: formatMatches(op.pattern, url, matches),
    };
  }
  throw new Error(`Unexpected ${outcome.value.kind} outcome for ${op.kind}`);
};

const requireOutcome = (result: SearchResultIR<LocalOperation>, index: number, id: number): SearchOutcome<LocalOperation> => {
  const outcome = result.outcomes[index];
  if (outcome?.operationId !== id) throw new Error(`Expected search operation ${id} at index ${index}`);
  return outcome;
};

// Alpha accepts heterogeneous batches. Diagnostics keep their position but
// do not advance the cursor into the ordered list of executed operations.
export const renderAlphaSearchOutput = (commands: readonly OpenAISearchCommand[], result: SearchResultIR<LocalOperation>): string => {
  let index = 0;
  return commands.map(command => {
    switch (command.kind) {
    case 'unsupported': throw new UnsupportedLocalWebSearchFeatureError(`commands.${command.subProperty}`);
    case 'wrong-type': return wrongTypeOperationText(command.subProperty, command.actualType);
    case 'invalid': {
      const op = command.attempted;
      if (op.kind === 'find') return command.message;
      return formatSearchResultsText(op.kind === 'search' ? op.query : op.url, [errorSnippet(command.title, command.message)]);
    }
    case 'search': return formatSearchResultsText(command.query, queryResults(requireOutcome(result, index++, command.id)));
    case 'open':
    case 'find': return pageResult(command, requireOutcome(result, index++, command.id)).snippet;
    }
  }).join('\n\n');
};

// One hosted call owns a single public item. Merge its query groups only
// here, after every query has an independently attributable outcome.
export const projectResponsesSearch = (
  commands: readonly OpenAISearchCommand[],
  result: SearchResultIR<LocalOperation>,
  includeSources: boolean,
): ResponsesWebSearchReplayData => {
  const first = commands[0]!;
  switch (first.kind) {
  case 'unsupported': throw new UnsupportedLocalWebSearchFeatureError(`commands.${first.subProperty}`);
  case 'wrong-type': return schemaDiagnostic(
    `wrong-type sub-property: ${first.subProperty}`, 'Malformed sub-property', wrongTypeOperationText(first.subProperty, first.actualType),
  );
  case 'invalid': {
    const op = first.attempted;
    if (op.kind === 'find') {
      return {
        action: { type: 'find_in_page', url: op.url, pattern: op.pattern },
        results: [errorSnippet(first.title, first.message)],
      };
    }
    return schemaDiagnostic(op.kind === 'search' ? op.query : op.url, first.title, first.message);
  }
  case 'open':
  case 'find':
    return {
      action: first.kind === 'open'
        ? { type: 'open_page', url: first.url }
        : { type: 'find_in_page', url: first.url, pattern: first.pattern },
      results: [pageResult(first, requireOutcome(result, 0, first.id))],
    };
  case 'search': {
    const queries: string[] = [];
    const results: OpenAIResponsesWebSearchTextResult[] = [];
    const sources: { type: 'url'; url: string }[] = [];
    let showSources = includeSources && commands.length > 1;
    for (const [index, command] of commands.entries()) {
      if (command.kind !== 'search') throw new Error('Mixed hosted web search call');
      queries.push(command.query);
      const outcome = requireOutcome(result, index, command.id);
      if (outcome.status === 'failed' && outcome.scope === 'configuration') {
        showSources = false;
        if (index > 0) continue;
      }
      const entries = queryResults(outcome);
      results.push(...entries);
      if (includeSources && outcome.status === 'ok') {
        showSources = true;
        for (const entry of entries) sources.push({ type: 'url', url: entry.url });
      }
    }
    return {
      action: { type: 'search', query: queries.join(' | '), queries, ...(showSources ? { sources } : {}) },
      results,
    };
  }
  }
};
