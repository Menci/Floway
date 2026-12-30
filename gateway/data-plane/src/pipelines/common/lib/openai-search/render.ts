import { truncatePreservingCodePoints } from '../text.ts';
import { isSearchUrl, type OpenAISearchOperation } from './commands.ts';
import {
  comparablePageUrl,
  type SearchImage,
  type SearchMatch,
  type SearchOutcome,
  type SearchResultIR,
} from '@floway-dev/gateway-web-search';

// Per-snippet char cap on a search result's rendered text. Providers like
// Tavily can return multi-KB snippets per hit; without this cap a single
// noisy query can blow the upstream context window. Independent of the
// per-page UTF-8 byte cap applied by `@floway-dev/gateway-web-search` to
// `open` page bodies.
const MAX_SEARCH_SNIPPET_CHARS = 2_048;

export interface OpenAISearchRenderedEntry {
  readonly url: string;
  readonly title: string;
  readonly snippet: string;
}

// Phrasings closely follow OpenAI's gpt-oss reference simple_browser tool so
// gpt-oss-family models (trained on those exact phrasings) recognize the
// structure; non-OpenAI models read them as plain natural-language output.
//
// References:
// - gpt-oss simple_browser_tool.py `BackendError` fetching phrase:
//   https://github.com/openai/gpt-oss/blob/285b05d96dea9ce7da52ecbbe86791f18239c510/gpt_oss/tools/simple_browser/simple_browser_tool.py#L444-L445
// - litellm `Search failed: <e>` idiom:
//   https://github.com/BerriAI/litellm/blob/6a797f97b22d74cc5603ddacb16e38bf4a259858/litellm/integrations/websearch_interception/handler.py#L180-L186
const searchFailedText = (backendMessage: string): string =>
  `Search failed: ${backendMessage}`;

const openFailedText = (url: string, backendMessage: string): string =>
  `Error fetching URL \`${url}\`: ${backendMessage}`;

const errorEntry = (title: string, snippet: string): OpenAISearchRenderedEntry => ({
  url: '',
  title,
  snippet,
});

// Numeric `[N]` references in the snippet body let the model cite specific
// search hits in its final answer. Empty results emit `(no results)` rather
// than a bare header so the model recognizes the call ran successfully but
// returned nothing.
export const formatSearchResultsText = (query: string, results: readonly OpenAISearchRenderedEntry[]): string => {
  const header = `Search results for "${query}":`;
  if (results.length === 0) return `${header}\n\n(no results)`;
  const sections = results.map((r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${r.snippet}`);
  return `${header}\n\n${sections.join('\n\n')}`;
};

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

// A direct image URL is useful to the model even when the index has no
// publishing page. Never manufacture that page from the asset or its domain.
// https://developers.openai.com/api/docs/guides/tools-web-search/#image-search-results
export const renderImageSearchOutcome = (
  query: string,
  outcome: SearchOutcome<OpenAISearchOperation>,
  caption: boolean,
): { outputText: string; images: SearchImage[] } => {
  const header = `Image search results for "${query}":\n\n`;
  const images: SearchImage[] = [];
  if (outcome.status === 'failed') {
    return { outputText: header + searchFailedText(outcome.error.message ?? outcome.error.code), images };
  }
  if (outcome.status === 'ok') {
    if (outcome.value.kind !== 'image-search') throw new Error('Expected an image search outcome');
    for (const { imageUrl, sourceUrl, description } of outcome.value.images) {
      if (!isSearchUrl(imageUrl)) continue;
      const hasPage = sourceUrl && isSearchUrl(sourceUrl) && comparablePageUrl(sourceUrl) !== comparablePageUrl(imageUrl);
      images.push({
        imageUrl,
        ...(hasPage ? { sourceUrl } : {}),
        ...(caption && description ? { description: truncateString(description, MAX_SEARCH_SNIPPET_CHARS) } : {}),
      });
    }
  }
  const sections = images.map(({ imageUrl, sourceUrl, description }, index) => {
    const lines = [`[${index + 1}] Image: ${imageUrl}`];
    if (sourceUrl) lines.push(`Source: ${sourceUrl}`);
    if (description) lines.push(`Caption: ${description}`);
    return lines.join('\n');
  });
  return { outputText: header + (images.length === 0 ? '(no results)' : sections.join('\n\n')), images };
};

export const renderSearchOutcomeEntries = (outcome: SearchOutcome<OpenAISearchOperation>): OpenAISearchRenderedEntry[] => {
  if (outcome.status === 'skipped') return [];
  if (outcome.status === 'failed') {
    return [errorEntry('Search error', searchFailedText(outcome.error.message ?? outcome.error.code))];
  }
  if (outcome.value.kind !== 'search') throw new Error('Expected a web search outcome');
  return outcome.value.hits.map(hit => ({
    url: hit.url,
    title: hit.title,
    snippet: truncateString(hit.content.map(block => block.text).join('\n'), MAX_SEARCH_SNIPPET_CHARS),
  }));
};

export const renderPageOutcomeEntry = (
  op: Extract<OpenAISearchOperation, { kind: 'open' | 'find' }>,
  outcome: SearchOutcome<OpenAISearchOperation>,
): OpenAISearchRenderedEntry => {
  const { url } = op;
  if (outcome.status !== 'ok') {
    const detail = outcome.status === 'skipped' ? 'Blocked by tool filters'
      : outcome.error.code === 'missing_page' ? 'No page returned'
        : outcome.error.message ?? outcome.error.code;
    return errorEntry(op.kind === 'open' ? 'Open page error' : 'Find error', openFailedText(url, detail));
  }
  if (op.kind === 'open' && outcome.value.kind === 'open') {
    const { page } = outcome.value;
    const snippet = page.content + (page.truncated
      ? `\n\n[Content truncated; full page is ${page.fullContentBytes} bytes. Use the \`find\` sub-property with a pattern to locate specific content.]`
      : '');
    return { url, title: page.title ?? '', snippet };
  }
  if (op.kind === 'find' && outcome.value.kind === 'find') {
    const { matches } = outcome.value;
    return {
      url,
      title: matches.length === 0 ? 'No match' : 'Matches',
      snippet: formatMatches(op.pattern, url, matches),
    };
  }
  throw new Error(`Unexpected ${outcome.value.kind} outcome for ${op.kind}`);
};

export const requireSearchOutcome = (
  result: SearchResultIR<OpenAISearchOperation>,
  index: number,
  id: number,
): SearchOutcome<OpenAISearchOperation> => {
  const outcome = result.outcomes[index];
  if (outcome?.operationId !== id) throw new Error(`Expected search operation ${id} at index ${index}`);
  return outcome;
};
