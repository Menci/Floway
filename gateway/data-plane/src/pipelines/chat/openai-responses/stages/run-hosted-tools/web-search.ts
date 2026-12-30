import { isEqual } from 'es-toolkit';

import { truncatePreservingCodePoints } from '../../../../common/index.ts';
import {
  isOpenAISearchOperation,
  parseOpenAISearchCommands,
  type OpenAISearchCommand,
  type OpenAISearchOperation,
  type ParsedOpenAISearchCommands,
} from '../../../../common/lib/openai-search/commands.ts';
import {
  formatSearchResultsText,
  renderImageSearchOutcome,
  renderPageOutcomeEntry,
  renderSearchOutcomeEntries,
  requireSearchOutcome,
  type OpenAISearchRenderedEntry,
} from '../../../../common/lib/openai-search/render.ts';
import {
  DEFAULT_SEARCH_CONTEXT_SIZE,
  openAISearchRequestOptions,
} from '../../../../common/lib/openai-search/settings.ts';
import { getCompiledDataPlane } from '../../../../compiled.ts';
import type {
  HostedToolDispatcher,
  HostedToolHistoryExpansion,
  HostedToolOutputItem,
  HostedToolProducerContext,
  HostedToolRegistration,
} from './index.ts';
import { shortId } from '@floway-dev/gateway-runtime';
import {
  normalizeDomainEntry,
  validateWebSearchQuery,
  type SearchRequestIR,
  type SearchResultIR,
  type SearchSession,
} from '@floway-dev/gateway-web-search';
import { isJsonObject, readSafeJsonInteger, type TextValue } from '@floway-dev/json-shared';
import { type OpenAIErrorBodyEx } from '@floway-dev/protocols/common';
import {
  isOpenAIAlphaSearchContextSize,
  OPENAI_ALPHA_SEARCH_CONTEXT_SIZES,
  type OpenAIAlphaSearchContextSize,
} from '@floway-dev/protocols/openai-alpha-search';
import {
  collectOpenAIResponsesToolEntries,
  createRandomOpenAIResponsesItemId,
  WEB_SEARCH_HOSTED_TYPE_NAMES,
  type CanonicalOpenAIResponsesInputItem,
  type OpenAIResponsesFunctionTool,
  type OpenAIResponsesInputWebSearchCall,
  type OpenAIResponsesOutputWebSearchCall,
  type OpenAIResponsesTool,
  type OpenAIResponsesWebSearchAction,
  type OpenAIResponsesWebSearchResult,
  type OpenAIResponsesWebSearchTextResult,
  type OpenAIResponsesWebSearchTool,
} from '@floway-dev/protocols/openai-responses';
import { formatBufferedBodySnippet, type OperationError } from '@floway-dev/upstream';

// https://github.com/openai/openai-python/blob/e75766769547601a25ed83b666c4d0fd046881f0/src/openai/types/responses/web_search_tool.py
// https://github.com/openai/openai-python/blob/e75766769547601a25ed83b666c4d0fd046881f0/src/openai/types/responses/web_search_preview_tool.py
const WEB_SEARCH_HOSTED_TYPES: ReadonlySet<string> = new Set<string>(WEB_SEARCH_HOSTED_TYPE_NAMES);

const SHIM_TOOL_NAME = 'web_search';

const formatUserLocation = (loc: NonNullable<OpenAIResponsesWebSearchTool['user_location']>): string => {
  const parts: string[] = [];
  if (loc.city) parts.push(loc.city);
  if (loc.region && loc.region !== loc.city) parts.push(loc.region);
  if (loc.country) parts.push(loc.country);
  const joined = parts.join(', ');
  if (!loc.timezone) return joined;
  return joined.length === 0 ? `(timezone: ${loc.timezone})` : `${joined} (timezone: ${loc.timezone})`;
};

// https://developers.openai.com/api/docs/guides/tools-web-search/#image-search-results
const searchContentTypes = (tool: Pick<OpenAIResponsesWebSearchTool, 'search_content_types'>) => tool.search_content_types ?? ['text'];

// Codex uses the same query schema for web and image searches.
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L31-L78
const queryArray = (description: string, queryDescription: string) => ({
  type: 'array',
  description,
  items: {
    type: 'object',
    properties: {
      q: { type: 'string', description: queryDescription },
      recency: { type: 'integer', minimum: 0, description: 'Limit results to this many recent days.' },
      domains: { type: 'array', items: { type: 'string' }, description: 'Limit results to these domains.' },
    },
    required: ['q'],
    additionalProperties: false,
  },
});

// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L31-L213
const buildShimFunctionTool = (
  canonical: OpenAIResponsesWebSearchTool,
  name: string,
): OpenAIResponsesFunctionTool => {
  const userLocation = canonical.user_location;
  const types = searchContentTypes(canonical);
  const text = types.includes('text');
  const image = types.includes('image');
  const modes = text && image ? 'text and image search' : image ? 'image search' : 'text search';
  const baseDescription
    = `Accesses OpenAI web search through ${modes}, page navigation, screenshots, finance, weather, sports, and time operations. `
    + 'Multiple sub-property arrays may be populated in one call to dispatch several operations in parallel.';
  const hasUserLocation = userLocation != null
    && [userLocation.city, userLocation.region, userLocation.country, userLocation.timezone]
      .some(field => field != null && field.length > 0);
  const description = hasUserLocation
    ? `${baseDescription} Default user location: ${formatUserLocation(userLocation)}. Use this as the default when the user asks about local information without specifying a location.`
    : baseDescription;

  return {
    type: 'function',
    name,
    description,
    parameters: {
      type: 'object',
      properties: {
        ...(text ? { search_query: queryArray('Run one or more web searches. Each entry produces an independent search-results list.', 'The search query.') } : {}),
        ...(image ? { image_query: queryArray('Run one or more image searches.', 'The image search query.') } : {}),
        open: {
          type: 'array',
          description: 'Fetch the readable text content of fully qualified URLs.',
          items: {
            type: 'object',
            properties: {
              ref_id: { type: 'string', description: 'A result reference id or HTTP(S) URL.' },
              lineno: { type: 'integer', minimum: 0, description: 'Line number at which to position the page.' },
            },
            required: ['ref_id'],
            additionalProperties: false,
          },
        },
        click: {
          type: 'array',
          description: 'Open numbered links from previously opened pages.',
          items: {
            type: 'object',
            properties: {
              ref_id: { type: 'string', description: 'Reference id of the page containing the link.' },
              id: { type: 'integer', minimum: 0, description: 'Numbered link id.' },
            },
            required: ['ref_id', 'id'],
            additionalProperties: false,
          },
        },
        find: {
          type: 'array',
          description: 'Find exact case-insensitive matches of `pattern` inside the page at `ref_id`. Returns up to 10 matches with ~200 characters of surrounding context.',
          items: {
            type: 'object',
            properties: {
              ref_id: { type: 'string', description: 'An HTTP or HTTPS URL of the page to search inside.' },
              pattern: { type: 'string', description: 'Case-insensitive substring to find.' },
            },
            required: ['ref_id', 'pattern'],
            additionalProperties: false,
          },
        },
        screenshot: {
          type: 'array',
          description: 'Take screenshots of PDF pages.',
          items: {
            type: 'object',
            properties: {
              ref_id: { type: 'string', description: 'Reference id or URL of the PDF.' },
              pageno: { type: 'integer', minimum: 0, description: 'Zero-indexed PDF page number.' },
            },
            required: ['ref_id', 'pageno'],
            additionalProperties: false,
          },
        },
        finance: {
          type: 'array',
          description: 'Look up market prices for financial assets.',
          items: {
            type: 'object',
            properties: {
              ticker: { type: 'string', description: 'Ticker symbol.' },
              type: { type: 'string', enum: ['equity', 'fund', 'crypto', 'index'], description: 'Asset type.' },
              market: { type: 'string', description: 'ISO 3166-1 alpha-3 country code, OTC, or an empty string for cryptocurrency.' },
            },
            required: ['ticker', 'type'],
            additionalProperties: false,
          },
        },
        weather: {
          type: 'array',
          description: 'Look up weather forecasts.',
          items: {
            type: 'object',
            properties: {
              location: { type: 'string', description: 'Location in Country, Area, City format.' },
              start: { type: 'string', description: 'Start date in YYYY-MM-DD format.' },
              duration: { type: 'integer', minimum: 0, description: 'Number of forecast days.' },
            },
            required: ['location'],
            additionalProperties: false,
          },
        },
        sports: {
          type: 'array',
          description: 'Look up sports schedules and standings.',
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', enum: ['sports'] },
              fn: { type: 'string', enum: ['schedule', 'standings'] },
              league: { type: 'string', enum: ['nba', 'wnba', 'nfl', 'nhl', 'mlb', 'epl', 'ncaamb', 'ncaawb', 'ipl'] },
              team: { type: 'string' },
              opponent: { type: 'string' },
              date_from: { type: 'string', description: 'Start date in YYYY-MM-DD format.' },
              date_to: { type: 'string', description: 'End date in YYYY-MM-DD format.' },
              num_games: { type: 'integer', minimum: 0 },
              locale: { type: 'string' },
            },
            required: ['fn', 'league'],
            additionalProperties: false,
          },
        },
        time: {
          type: 'array',
          description: 'Get the time at one or more UTC offsets.',
          items: {
            type: 'object',
            properties: {
              utc_offset: { type: 'string', description: 'UTC offset formatted like +03:00.' },
            },
            required: ['utc_offset'],
            additionalProperties: false,
          },
        },
        response_length: {
          type: 'string',
          enum: ['short', 'medium', 'long'],
          description: 'Requested search response length.',
        },
      },
      additionalProperties: false,
    },
    strict: false,
  };
};

const isHostedWebSearchTool = (tool: OpenAIResponsesTool<TextValue>): tool is OpenAIResponsesWebSearchTool =>
  typeof tool.type === 'string' && WEB_SEARCH_HOSTED_TYPES.has(tool.type);

// https://github.com/openai/openai-python/blob/main/src/openai/types/responses/web_search_tool.py
const recognizeWebSearchTool = (raw: OpenAIResponsesTool<TextValue>): OpenAIResponsesWebSearchTool | undefined => {
  if (!isHostedWebSearchTool(raw)) return undefined;
  return {
    ...raw,
    type: raw.type,
    search_context_size: raw.search_context_size ?? DEFAULT_SEARCH_CONTEXT_SIZE,
    search_content_types: searchContentTypes(raw),
    return_token_budget: raw.return_token_budget ?? 'default',
  };
};

const ALPHA_SEARCH_SETTING_KEYS = [
  'user_location',
  'search_context_size',
  'filters',
  'image_settings',
  'allowed_callers',
  'external_web_access',
] as const satisfies readonly (keyof OpenAIResponsesWebSearchTool)[];

type ValidatedWebSearchTool = Omit<OpenAIResponsesWebSearchTool, 'search_context_size'> & {
  readonly search_context_size?: OpenAIAlphaSearchContextSize | null | undefined;
};

const alphaSearchSettingsFromHosted = (
  hosted: ValidatedWebSearchTool,
): Record<string, unknown> => {
  const settings: Record<string, unknown> = {};
  for (const key of ALPHA_SEARCH_SETTING_KEYS) {
    if (hosted[key] !== undefined) settings[key] = hosted[key];
  }
  return settings;
};

// https://developers.openai.com/api/docs/guides/tools-web-search.md
const MAX_DOMAIN_LIST_ENTRIES = 100;

const validateDomainListEntry = (
  raw: unknown,
): { readonly ok: true } | { readonly ok: false; readonly message: string } => {
  if (typeof raw !== 'string') {
    return { ok: false, message: `Expected string, got ${raw === null ? 'null' : typeof raw}.` };
  }
  if (raw.trim() === '' || /^https?:\/\//i.test(raw) || /[\s/?#@:]/.test(raw) || normalizeDomainEntry(raw) === null) {
    return { ok: false, message: `Invalid domain '${raw}'` };
  }
  return { ok: true };
};

const validateHostedEntry = (
  tool: OpenAIResponsesWebSearchTool,
): { readonly ok: true; readonly tool: ValidatedWebSearchTool } | { readonly ok: false; readonly message: string; readonly param: string } => {
  const { search_context_size: rawSize, ...rest } = tool;
  const sizeField: unknown = rawSize;
  if (sizeField !== undefined && sizeField !== null && !isOpenAIAlphaSearchContextSize(sizeField)) {
    return {
      ok: false,
      message: `web_search tool search_context_size must be one of ${OPENAI_ALPHA_SEARCH_CONTEXT_SIZES.map(k => `'${k}'`).join(' | ')}; got ${JSON.stringify(sizeField)}.`,
      param: 'tools[].search_context_size',
    };
  }
  // https://developers.openai.com/api/docs/guides/tools-web-search/#image-search-results
  const types = searchContentTypes(tool);
  if (!Array.isArray(types) || types.length === 0 || types.some(type => type !== 'text' && type !== 'image')) {
    return { ok: false, message: 'web_search search_content_types must contain text, image, or both.', param: 'tools[].search_content_types' };
  }
  const settings = tool.image_settings;
  if (settings != null) {
    if (!isJsonObject(settings)) {
      return { ok: false, message: 'web_search image_settings must be an object.', param: 'tools[].image_settings' };
    }
    if (settings.max_results != null && (readSafeJsonInteger(settings.max_results) ?? 0) <= 0) {
      return { ok: false, message: 'Image max_results must be a positive safe integer.', param: 'tools[].image_settings.max_results' };
    }
    if (settings.caption != null && typeof settings.caption !== 'boolean') {
      return { ok: false, message: 'Image caption must be a boolean.', param: 'tools[].image_settings.caption' };
    }
  }
  const validatedTool: ValidatedWebSearchTool = sizeField === undefined ? rest : { ...rest, search_context_size: sizeField };
  const filtersField: unknown = tool.filters;
  if (filtersField === undefined || filtersField === null) return { ok: true, tool: validatedTool };
  if (typeof filtersField !== 'object' || Array.isArray(filtersField)) {
    return {
      ok: false,
      message: `web_search tool filters must be an object; got ${Array.isArray(filtersField) ? 'array' : typeof filtersField}.`,
      param: 'tools',
    };
  }
  for (const field of ['allowed_domains', 'blocked_domains'] as const) {
    const value = (filtersField as Record<string, unknown>)[field];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) {
      return {
        ok: false,
        message: `web_search tool filters.${field} must be an array of strings; got ${typeof value}.`,
        param: 'tools',
      };
    }
    if (value.length > MAX_DOMAIN_LIST_ENTRIES) {
      return {
        ok: false,
        message: `web_search tool filters.${field} accepts at most ${MAX_DOMAIN_LIST_ENTRIES} entries; got ${value.length}.`,
        param: 'tools',
      };
    }
    for (const entry of value) {
      const verdict = validateDomainListEntry(entry);
      if (!verdict.ok) return { ok: false, message: verdict.message, param: 'tools' };
    }
  }
  return { ok: true, tool: validatedTool };
};

const MAX_MALFORMED_WIRE_DUMP_CHARS = 1024;

// This exact shape is part of the signed hosted-tool v1 carrier. Only the
// model-visible projection is retained across turns, never the execution IR.
interface WebSearchReplayData {
  readonly action: OpenAIResponsesWebSearchAction;
  readonly results: OpenAIResponsesWebSearchTextResult[];
  readonly outputText?: string;
}

// Public image results require a source page. The v1 carrier instead keeps
// the exact model feedback, which can also contain standalone image URLs.
interface WebSearchProjection extends WebSearchReplayData {
  readonly publicResults?: OpenAIResponsesWebSearchResult[];
}

const toWebSearchTextResult = (entry: OpenAISearchRenderedEntry): OpenAIResponsesWebSearchTextResult => ({
  type: 'text_result',
  ...entry,
});

// Wire-typed Responses SDKs have no diagnostic action.type; encode shim
// diagnostics as search actions so clients still parse the item.
const schemaDiagnostic = (
  queryLabel: string,
  title: string,
  snippet: string,
): WebSearchReplayData => ({
  action: { type: 'search', query: queryLabel, queries: [queryLabel] },
  results: [{ type: 'text_result', url: '', title, snippet }],
});

const actionSearchQueries = (action: Extract<OpenAIResponsesWebSearchAction, { type: 'search' }>): string[] => {
  if (action.queries !== undefined) return action.queries;
  if (action.query !== undefined) return [action.query];
  return [];
};

const renderOperationOutputText = (
  action: OpenAIResponsesWebSearchAction,
  results: readonly OpenAIResponsesWebSearchTextResult[],
): string => {
  switch (action.type) {
  case 'search':
    return formatSearchResultsText(actionSearchQueries(action).join(' | '), results);
  case 'open_page':
  case 'find_in_page': {
    const entry = results[0];
    if (entry === undefined) throw new TypeError(`Missing ${action.type} replay result`);
    return entry.snippet;
  }
  }
};

const renderWebSearchCallOutput = (data: WebSearchReplayData): string =>
  data.outputText ?? renderOperationOutputText(data.action, data.results);

// One hosted call owns a single public item. Merge its query groups only
// here, after every query has an independently attributable outcome.
const projectResponsesSearch = (
  commands: readonly OpenAISearchCommand[],
  result: SearchResultIR<OpenAISearchOperation>,
  includeSources: boolean,
  caption = false,
): WebSearchProjection => {
  const first = commands[0]!;
  switch (first.kind) {
  case 'wrong-type': return schemaDiagnostic(
    `wrong-type sub-property: ${first.subProperty}`, 'Malformed sub-property', first.message,
  );
  case 'invalid': {
    const op = first.attempted;
    if (op.kind === 'find') {
      return {
        action: { type: 'find_in_page', url: op.url, pattern: op.pattern },
        results: [{ type: 'text_result', url: '', title: first.title, snippet: first.message }],
      };
    }
    return schemaDiagnostic(op.kind === 'open' ? op.url : op.query, first.title, first.message);
  }
  case 'open':
  case 'find':
    return {
      action: first.kind === 'open'
        ? { type: 'open_page', url: first.url }
        : { type: 'find_in_page', url: first.url, pattern: first.pattern },
      results: [toWebSearchTextResult(renderPageOutcomeEntry(first, requireSearchOutcome(result, 0, first.id)))],
    };
  case 'search':
  case 'image-search': {
    const queries: string[] = [];
    const results: OpenAIResponsesWebSearchTextResult[] = [];
    const imageResults: OpenAIResponsesWebSearchResult[] = [];
    const imageOutput: string[] = [];
    const textQueries: string[] = [];
    const sources: { type: 'url'; url: string }[] = [];
    let hasSourceOutcome = false;
    let reportedConfigurationFailure = false;
    for (const [index, command] of commands.entries()) {
      if (command.kind !== 'search' && command.kind !== 'image-search') throw new Error('Mixed hosted web search call');
      queries.push(command.query);
      if (command.kind === 'search') textQueries.push(command.query);
      const outcome = requireSearchOutcome(result, index, command.id);
      if (outcome.status === 'failed' && outcome.scope === 'configuration') {
        if (reportedConfigurationFailure) continue;
        reportedConfigurationFailure = true;
      }
      if (includeSources && outcome.status !== 'failed') hasSourceOutcome = true;
      if (command.kind === 'image-search') {
        const { outputText, images } = renderImageSearchOutcome(command.query, outcome, caption);
        imageOutput.push(outputText);
        // Keep diagnostics in the public projection only. The signed output
        // already contains the image failure in its original query group.
        if (outcome.status === 'failed') imageResults.push(...renderSearchOutcomeEntries(outcome).map(toWebSearchTextResult));
        for (const { imageUrl, sourceUrl, description } of images) {
          if (sourceUrl === undefined) continue;
          imageResults.push({
            type: 'image_result', image_url: imageUrl, source_website_url: sourceUrl,
            ...(description === undefined ? {} : { caption: description }),
          });
          if (includeSources) sources.push({ type: 'url', url: sourceUrl });
        }
      } else {
        const entries = renderSearchOutcomeEntries(outcome);
        results.push(...entries.map(toWebSearchTextResult));
        if (includeSources && outcome.status === 'ok') {
          for (const entry of entries) sources.push({ type: 'url', url: entry.url });
        }
      }
    }
    const action: OpenAIResponsesWebSearchAction = {
      type: 'search',
      query: queries.join(' | '),
      queries,
      ...(hasSourceOutcome && !reportedConfigurationFailure ? { sources } : {}),
    };
    if (imageOutput.length === 0) return { action, results };
    // The shared parser emits all text queries before image queries.
    if (textQueries.length > 0) imageOutput.unshift(formatSearchResultsText(textQueries.join(' | '), results));
    return { action, results: [], outputText: imageOutput.join('\n\n'), publicResults: [...results, ...imageResults] };
  }
  }
};

// Responses preview tools ignore `external_web_access`.
// https://developers.openai.com/api/docs/guides/tools-web-search
const responsesSearchRequestOptions = (
  tool: ValidatedWebSearchTool,
  responseLength: unknown,
): Required<Pick<SearchRequestIR, 'filters' | 'limits'>> => openAISearchRequestOptions(
  tool.type === 'web_search_preview' || tool.type === 'web_search_preview_2025_03_11'
    ? { ...tool, external_web_access: undefined }
    : tool,
  responseLength,
);

export const projectResponsesSearchForTesting = projectResponsesSearch;
export const renderWebSearchCallOutputForTesting = renderWebSearchCallOutput;
export const responsesSearchRequestOptionsForTesting = responsesSearchRequestOptions;

const isWebSearchReplayData = (value: unknown): value is WebSearchReplayData => {
  if (value === null || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return obj.action !== undefined && Array.isArray(obj.results);
};

const synthesizeWebSearchCallId = (): string => createRandomOpenAIResponsesItemId('web_search_call');

const synthesizeReplayCallId = (): string => shortId('cc_replay');

type QueryField = 'search_query' | 'image_query';

const actionToShimCallArgsJson = (action: OpenAIResponsesWebSearchAction, fallback: QueryField): string => {
  switch (action.type) {
  case 'search':
    return JSON.stringify({
      [fallback]: actionSearchQueries(action).map(q => ({ q })),
    });
  case 'open_page':
    return JSON.stringify({ open: [{ ref_id: action.url ?? '' }] });
  case 'find_in_page':
    return JSON.stringify({ find: [{ ref_id: action.url, pattern: action.pattern }] });
  }
};

const expandWebSearchCall = (
  item: OpenAIResponsesInputWebSearchCall,
  fallback: QueryField,
  replay?: { readonly data: unknown },
): HostedToolHistoryExpansion => {
  if (replay !== undefined) {
    if (!isWebSearchReplayData(replay.data)) throw new TypeError('Invalid web search replay data');
    if (isEqual(replay.data.action, item.action)) {
      return { callSource: 'replay', output: renderWebSearchCallOutput(replay.data) };
    }
  }

  if (item.action === undefined) {
    const callId = synthesizeReplayCallId();
    const wireDump = truncatePreservingCodePoints(JSON.stringify(item), MAX_MALFORMED_WIRE_DUMP_CHARS);
    return {
      callSource: 'synthesized',
      synthesizedCall: { callId, arguments: '{}' },
      output: `A prior web_search_call item in the conversation history was malformed (no \`action\` field). Original wire item: ${wireDump}`,
    };
  }

  const callId = synthesizeReplayCallId();
  return {
    callSource: 'synthesized',
    synthesizedCall: { callId, arguments: actionToShimCallArgsJson(item.action, fallback) },
    output: 'Prior search results were not preserved in the conversation history. Call web_search again if you need them.',
  };
};

type WebSearchSlotResolution =
  | { readonly kind: 'ok'; readonly data: WebSearchProjection }
  | { readonly kind: 'failed'; readonly data: WebSearchProjection }
  | { readonly kind: 'aborted'; readonly reason?: unknown };

const errorMessage = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error));

const abortedResolution = (signal: AbortSignal): WebSearchSlotResolution => ({
  kind: 'aborted',
  ...(signal.reason === undefined ? {} : { reason: signal.reason }),
});

const executionErrorData = (
  action: OpenAIResponsesWebSearchAction,
  message: string,
): WebSearchReplayData => ({
  action,
  results: [],
  outputText: `Error: web_search failed: ${message}`,
});

const derivePlannedWebSearchAction = (
  parsed: ParsedOpenAISearchCommands,
  commands: Record<string, unknown>,
): OpenAIResponsesWebSearchAction => {
  if (parsed.commands.length > 0) {
    const operations = parsed.commands.map(op => op.kind === 'invalid' ? op.attempted : op);
    const first = operations[0]!;
    if (first.kind === 'search' || first.kind === 'image-search') {
      const queries = operations.flatMap(op => op.kind === 'search' || op.kind === 'image-search' ? [op.query] : []);
      return { type: 'search', query: queries.join(' | '), queries };
    }
    if (first.kind === 'open') {
      return first.url.length > 0 ? { type: 'open_page', url: first.url } : { type: 'open_page' };
    }
    if (first.kind === 'find') {
      return { type: 'find_in_page', url: first.url, pattern: first.pattern };
    }
  }
  return { type: 'search', query: Object.keys(commands).join(', ') };
};

const parseAlphaUpstreamErrorMessage = (
  error: Extract<OperationError<OpenAIErrorBodyEx>, { readonly kind: 'protocol' | 'raw' }>,
): string | undefined => {
  const errObj = error.kind === 'protocol'
    ? error.error.error
    : error.body.kind === 'json' && isJsonObject(error.body.value) && isJsonObject(error.body.value.error)
      ? error.body.value.error
      : undefined;
  return errObj !== undefined && typeof errObj.message === 'string' ? errObj.message : undefined;
};

const executeAlphaSearchViaSubRequest = async (args: {
  readonly producerCtx: HostedToolProducerContext;
  readonly sessionId: string;
  readonly commands: Record<string, unknown>;
  readonly settings: Record<string, unknown>;
  readonly input: readonly CanonicalOpenAIResponsesInputItem<TextValue>[];
  readonly action: OpenAIResponsesWebSearchAction;
}): Promise<WebSearchSlotResolution> => {
  const { producerCtx, sessionId, commands, settings, input, action } = args;
  const { signal } = producerCtx.producer;
  if (signal.aborted) return abortedResolution(signal);

  const res = await producerCtx.runSubRequest(getCompiledDataPlane().subRequests.alphaSearch, {
    'inbound.http.headers': [],
    payload: {
      id: sessionId,
      input,
      commands,
      settings,
    },
  });

  if (!res.response.ok) {
    const error = res.response.error;
    if (error.kind === 'aborted') {
      return { kind: 'aborted', ...(error.reason === undefined ? {} : { reason: error.reason }) };
    }
    if (signal.aborted) return abortedResolution(signal);
    if (error.kind === 'transport') {
      return { kind: 'failed', data: executionErrorData(action, errorMessage(error.error)) };
    }
    const status = error.head.status;
    const message = parseAlphaUpstreamErrorMessage(error);
    const raw = error.kind === 'protocol'
      ? JSON.stringify(error.error)
      : error.body.kind === 'json'
        ? JSON.stringify(error.body.value)
        : error.body.kind === 'text'
          ? error.body.text
          : error.body.kind === 'bytes' && error.body.bytes.byteLength > 0
            ? formatBufferedBodySnippet(error.body)
            : '';
    return {
      kind: 'failed',
      data: executionErrorData(action, message ?? `OpenAI search upstream returned HTTP ${status}: ${raw}`),
    };
  }

  if (signal.aborted) return abortedResolution(signal);
  const bodyValue = res.response.value.body;
  if (bodyValue.kind !== 'json') {
    return {
      kind: 'failed',
      data: executionErrorData(action, 'OpenAI search upstream returned a non-JSON success body'),
    };
  }
  if (!isJsonObject(bodyValue.value) || typeof bodyValue.value.output !== 'string') {
    return {
      kind: 'failed',
      data: executionErrorData(action, 'OpenAI search upstream response must include an output string'),
    };
  }
  const output = bodyValue.value.output;
  return {
    kind: 'ok',
    data: {
      action,
      results: output === ''
        ? []
        : [{ type: 'text_result', url: '', title: 'OpenAI search output', snippet: output }],
      outputText: output,
    },
  };
};

const ITERATION_CAP = 30;

const queryField = (command: OpenAISearchCommand): QueryField | undefined => {
  if (command.kind === 'wrong-type') {
    return command.subProperty === 'search_query' || command.subProperty === 'image_query' ? command.subProperty : undefined;
  }
  const op = command.kind === 'invalid' ? command.attempted : command;
  if (op.kind === 'search') return 'search_query';
  if (op.kind === 'image-search') return 'image_query';
  return undefined;
};

// Alpha can execute commands unknown to the local parser. Empty arrays and
// response_length alone must not send the conversation to the search model.
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L31-L213
const hasAlphaSearchCommand = (commands: Record<string, unknown>): boolean =>
  Object.entries(commands).some(([key, value]) =>
    key !== 'response_length' && value != null && (!Array.isArray(value) || value.length > 0));

// One dispatcher belongs to one response. Only an actual call selects a route.
// Replay, compaction and unused declarations require no live search settings.
const createSearchDispatcher = (
  tool: ValidatedWebSearchTool,
  includeResults: boolean,
  includeSources: boolean,
): HostedToolDispatcher => {
  let localSession: SearchSession | undefined;
  let alphaSessionId: string | undefined;
  const types = searchContentTypes(tool);

  return ({ intercepted, loopState, currentInput, producerCtx }) => {
    const { signal, services } = producerCtx.producer;
    const commands = intercepted.parsedArguments ?? {};
    const parsed = parseOpenAISearchCommands(commands);
    const action = derivePlannedWebSearchAction(parsed, commands);

    const execute = async (): Promise<WebSearchSlotResolution> => {
      if (signal.aborted) return abortedResolution(signal);
      if (loopState.iterationCount > ITERATION_CAP) {
        return {
          kind: 'ok',
          data: schemaDiagnostic(
            'tool budget exhausted',
            'Tool call budget exhausted',
            `Web search iteration limit (${ITERATION_CAP}) reached. Further web_search calls in this response will return this same error. Summarize what you have already learned, and continue the task using other available tools (shell, file inspection, prior knowledge) or directly answer based on what you've gathered.`,
          ),
        };
      }
      const { commands: parsedCommands, unsupported } = parsed;
      if (parsedCommands.length === 0 && !hasAlphaSearchCommand(commands)) {
        return {
          kind: 'ok',
          data: schemaDiagnostic(
            'malformed shim call arguments',
            'Malformed arguments',
            types.includes('image')
              ? 'Error: arguments must be a JSON object with sub-property arrays (search_query[], image_query[], open[], find[]).'
              : 'Error: arguments must be a JSON object with sub-property arrays (search_query[], open[], find[]).',
          ),
        };
      }

      const config = await services.localWebSearch.loadConfig();
      if (signal.aborted) return abortedResolution(signal);
      if (config.passthroughOpenAiSearch.enabled) {
        alphaSessionId ??= crypto.randomUUID();
        return await executeAlphaSearchViaSubRequest({
          producerCtx, sessionId: alphaSessionId, commands, settings: alphaSearchSettingsFromHosted(tool),
          input: currentInput, action,
        });
      }

      if (unsupported !== undefined) {
        return {
          kind: 'ok',
          data: {
            action: { type: 'search', query: Object.keys(commands).join(', ') },
            results: [{ type: 'text_result', url: '', title: 'Unsupported search feature', snippet: unsupported }],
            outputText: unsupported,
          },
        };
      }
      const fields = parsedCommands.map(queryField);
      const field = fields.find(key => (key === 'image_query' && !types.includes('image')) || (key === 'search_query' && !types.includes('text')));
      if (field !== undefined) {
        return {
          kind: 'ok',
          data: schemaDiagnostic(field, 'Disabled search type', `Error: ${field} is not enabled by search_content_types.`),
        };
      }
      const hasImages = fields.includes('image_query');
      if (hasImages && !fields.includes(undefined)) {
        // The session executes queries independently. Validate the whole image
        // batch first so a malformed query cannot charge for valid siblings.
        for (const command of parsedCommands) {
          if (!isOpenAISearchOperation(command)) return { kind: 'ok', data: projectResponsesSearch([command], { outcomes: [] }, false) };
          if (command.kind !== 'search' && command.kind !== 'image-search') continue;
          const validated = validateWebSearchQuery(command.query);
          if (validated.type === 'error') {
            const { error } = validated.result;
            const label = command.kind === 'search' ? 'search_query' : 'image_query';
            return { kind: 'ok', data: schemaDiagnostic(label, 'Invalid argument', error.message ?? error.code) };
          }
        }
      } else if (parsedCommands.length > 1 && !parsedCommands.every(op => op.kind === 'search')) {
        const guidance = hasImages
          ? 'Batch search_query and image_query together. Send each open or find entry in a separate call.'
          : 'Multiple `search_query` entries are fine (they collapse into one search). '
            + 'For `open`/`find`, or any mix of kinds, split into one call per `open[]` entry, `find[]` entry, or `search_query[]` batch.';
        return {
          kind: 'ok',
          data: schemaDiagnostic(
            'ambiguous shim call',
            'Ambiguous tool call',
            `Error: ambiguous \`${intercepted.functionCall.name}\` tool call — each function_call maps to one web_search_call. ${guidance}`,
          ),
        };
      }

      localSession ??= services.localWebSearch.createSession({ apiKeyId: services.auth.apiKey.id });
      const result = await localSession.execute({
        operations: parsedCommands.filter(isOpenAISearchOperation),
        ...responsesSearchRequestOptions(tool, commands.response_length),
      }, signal);
      return { kind: 'ok', data: projectResponsesSearch(parsedCommands, result, includeSources, tool.image_settings?.caption ?? false) };
    };

    // Start concurrent calls during dispatch and emit their results in model order.
    const pending = execute().catch((error: unknown): WebSearchSlotResolution =>
      signal.aborted ? abortedResolution(signal) : { kind: 'failed', data: executionErrorData(action, errorMessage(error)) });
    return [{
      id: synthesizeWebSearchCallId(),
      startItem: { type: 'web_search_call', status: 'in_progress' },
      startEvents: [
        { type: 'response.web_search_call.in_progress' },
        { type: 'response.web_search_call.searching' },
      ],
      async *run() {
        const resolved = await pending;
        if (resolved.kind === 'aborted' || signal.aborted) {
          const reason = resolved.kind === 'aborted' ? resolved.reason : signal.reason;
          return { aborted: true as const, ...(reason === undefined ? {} : { reason }) };
        }
        const { publicResults, ...data } = resolved.data;
        const item: HostedToolOutputItem & Omit<OpenAIResponsesOutputWebSearchCall, 'id'> = {
          type: 'web_search_call',
          status: resolved.kind === 'failed' ? 'failed' : 'completed',
          action: data.action,
          ...(includeResults ? { results: publicResults ?? data.results } : {}),
        };
        return { item, endEvents: [{ type: 'response.web_search_call.completed' }], replayData: data };
      },
    }];
  };
};

export const webSearchHostedTool: HostedToolRegistration = ({ payload, model, targetApi }) => {
  if (targetApi === 'openaiResponses' && model.options.openaiResponsesWebSearch !== 'shim') {
    return { type: 'inactive' };
  }

  let hosted: ValidatedWebSearchTool | undefined;
  for (const { tool, path } of collectOpenAIResponsesToolEntries(payload)) {
    if (!isHostedWebSearchTool(tool)) continue;
    const verdict = validateHostedEntry(tool);
    if (!verdict.ok) {
      const param = path.startsWith('input[')
        ? verdict.param.replace(/^tools(?:\[\])?/, path)
        : verdict.param;
      return { type: 'invalid-request', message: verdict.message, param };
    }
    hosted = verdict.tool;
  }
  if (hosted === undefined && !payload.input.some(item => item.type === 'web_search_call')) return { type: 'inactive' };

  const include = Array.isArray(payload.include) ? payload.include : [];
  // Unsigned search actions omit the original command kind. Only synthesize
  // an image query when the current declaration rules out a text query.
  const fallback = hosted && !searchContentTypes(hosted).includes('text') ? 'image_query' : 'search_query';
  return {
    type: 'active',
    baseToolName: SHIM_TOOL_NAME,
    expandHistoryItem: (item, replayData) =>
      (item.type === 'web_search_call' ? expandWebSearchCall(item, fallback, replayData) : undefined),
    ...(hosted === undefined ? {} : {
      hosted: {
        hostedTypes: WEB_SEARCH_HOSTED_TYPE_NAMES,
        recognizeHostedTool: recognizeWebSearchTool,
        buildFunctionTool: buildShimFunctionTool,
        dispatcher: createSearchDispatcher(hosted, include.includes('web_search_call.results'), include.includes('web_search_call.action.sources')),
      },
    }),
  };
};
