import { isEqual } from 'es-toolkit';

import { bufferedBodyText, truncatePreservingCodePoints } from '../../../../common/index.ts';
import {
  isOpenAISearchOperation, parseOpenAISearchCommands,
  type OpenAISearchCommand, type OpenAISearchOperation, type ParsedOpenAISearchCommands,
} from '../../../../common/lib/openai-search/commands.ts';
import {
  formatSearchResultsText, renderImageSearchOutcome, renderPageOutcomeEntry,
  renderSearchOutcomeEntries, requireSearchOutcome, type OpenAISearchRenderedEntry,
} from '../../../../common/lib/openai-search/render.ts';
import { DEFAULT_SEARCH_CONTEXT_SIZE, openAISearchRequestOptions } from '../../../../common/lib/openai-search/settings.ts';
import type { HostedToolDispatcher, HostedToolHistoryExpansion, HostedToolRegistration, HostedToolSlotReturn } from './index.ts';
import { shortId } from '@floway-dev/gateway-runtime';
import { normalizeDomainEntry, type SearchRequestIR, type SearchResultIR, type SearchSession } from '@floway-dev/gateway-web-search';
import { isJsonObject, readSafeJsonInteger, type TextValue } from '@floway-dev/json-shared';
import { isOpenAIAlphaSearchContextSize, OPENAI_ALPHA_SEARCH_CONTEXT_SIZES, type OpenAIAlphaSearchContextSize } from '@floway-dev/protocols/openai-alpha-search';
import {
  collectOpenAIResponsesToolEntries, createRandomOpenAIResponsesItemId, WEB_SEARCH_HOSTED_TYPE_NAMES,
  type OpenAIResponsesFunctionTool, type OpenAIResponsesInputWebSearchCall, type OpenAIResponsesTool,
  type OpenAIResponsesWebSearchAction, type OpenAIResponsesWebSearchResult,
  type OpenAIResponsesWebSearchTextResult, type OpenAIResponsesWebSearchTool,
} from '@floway-dev/protocols/openai-responses';
import { formatBufferedBodySnippet } from '@floway-dev/upstream';

// https://github.com/openai/openai-python/blob/e75766769547601a25ed83b666c4d0fd046881f0/src/openai/types/responses/web_search_tool.py
// https://github.com/openai/openai-python/blob/e75766769547601a25ed83b666c4d0fd046881f0/src/openai/types/responses/web_search_preview_tool.py
const WEB_SEARCH_HOSTED_TYPES: ReadonlySet<string> = new Set<string>(WEB_SEARCH_HOSTED_TYPE_NAMES);
const SHIM_TOOL_NAME = 'web_search';
// https://developers.openai.com/api/docs/guides/tools-web-search.md
const MAX_DOMAIN_LIST_ENTRIES = 100;
const MAX_MALFORMED_WIRE_DUMP_CHARS = 1024;
const ITERATION_CAP = 30;
const ALPHA_SEARCH_SETTING_KEYS = ['user_location', 'search_context_size', 'filters', 'image_settings', 'allowed_callers', 'external_web_access'] as const;

type ValidatedWebSearchTool = Omit<OpenAIResponsesWebSearchTool, 'search_context_size'> & {
  readonly search_context_size?: OpenAIAlphaSearchContextSize | null | undefined;
};
type QueryField = 'search_query' | 'image_query';

// This exact shape is part of the signed hosted-tool v1 carrier. Only the
// model-visible projection is retained across turns, never the execution IR.
interface WebSearchReplayData {
  readonly action: OpenAIResponsesWebSearchAction;
  readonly results: OpenAIResponsesWebSearchTextResult[];
  readonly outputText?: string;
}

const isWebSearchReplayData = (value: unknown): value is WebSearchReplayData =>
  isJsonObject(value) && isJsonObject(value.action) && typeof value.action.type === 'string' && Array.isArray(value.results)
  && (value.outputText === undefined || typeof value.outputText === 'string');

// Public image results require a source page. The v1 carrier instead keeps
// the exact model feedback, which can also contain standalone image URLs.
interface WebSearchProjection extends WebSearchReplayData {
  readonly publicResults?: OpenAIResponsesWebSearchResult[];
}

// https://developers.openai.com/api/docs/guides/tools-web-search/#image-search-results
const searchContentTypes = (tool: Pick<OpenAIResponsesWebSearchTool, 'search_content_types'>) => tool.search_content_types ?? ['text'];

const strField = (description?: string) => (description === undefined ? { type: 'string' } : { type: 'string', description });
const intField = (description?: string) => (description === undefined ? { type: 'integer', minimum: 0 } : { type: 'integer', minimum: 0, description });
const enumField = (values: readonly string[], description?: string) =>
  (description === undefined ? { type: 'string', enum: [...values] } : { type: 'string', enum: [...values], description });
const objectArrayField = (description: string, properties: Record<string, unknown>, required: readonly string[]) => ({
  type: 'array', description, items: { type: 'object', properties, required: [...required], additionalProperties: false },
});

// Codex uses the same query schema for web and image searches.
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L31-L213
const queryArrayField = (description: string, queryDescription: string) => objectArrayField(description, {
  q: strField(queryDescription),
  recency: intField('Limit results to this many recent days.'),
  domains: { type: 'array', items: { type: 'string' }, description: 'Limit results to these domains.' },
}, ['q']);

const STATIC_COMMAND_PROPERTIES = {
  open: objectArrayField('Fetch the readable text content of fully qualified URLs.', { ref_id: strField('A result reference id or HTTP(S) URL.'), lineno: intField('Line number at which to position the page.') }, ['ref_id']),
  click: objectArrayField('Open numbered links from previously opened pages.', { ref_id: strField('Reference id of the page containing the link.'), id: intField('Numbered link id.') }, ['ref_id', 'id']),
  find: objectArrayField('Find exact case-insensitive matches of `pattern` inside the page at `ref_id`. Returns up to 10 matches with ~200 characters of surrounding context.', { ref_id: strField('An HTTP or HTTPS URL of the page to search inside.'), pattern: strField('Case-insensitive substring to find.') }, ['ref_id', 'pattern']),
  screenshot: objectArrayField('Take screenshots of PDF pages.', { ref_id: strField('Reference id or URL of the PDF.'), pageno: intField('Zero-indexed PDF page number.') }, ['ref_id', 'pageno']),
  finance: objectArrayField('Look up market prices for financial assets.', { ticker: strField('Ticker symbol.'), type: enumField(['equity', 'fund', 'crypto', 'index'], 'Asset type.'), market: strField('ISO 3166-1 alpha-3 country code, OTC, or an empty string for cryptocurrency.') }, ['ticker', 'type']),
  weather: objectArrayField('Look up weather forecasts.', { location: strField('Location in Country, Area, City format.'), start: strField('Start date in YYYY-MM-DD format.'), duration: intField('Number of forecast days.') }, ['location']),
  sports: objectArrayField('Look up sports schedules and standings.', { tool: enumField(['sports']), fn: enumField(['schedule', 'standings']), league: enumField(['nba', 'wnba', 'nfl', 'nhl', 'mlb', 'epl', 'ncaamb', 'ncaawb', 'ipl']), team: strField(), opponent: strField(), date_from: strField('Start date in YYYY-MM-DD format.'), date_to: strField('End date in YYYY-MM-DD format.'), num_games: intField(), locale: strField() }, ['fn', 'league']),
  time: objectArrayField('Get the time at one or more UTC offsets.', { utc_offset: strField('UTC offset formatted like +03:00.') }, ['utc_offset']),
  response_length: enumField(['short', 'medium', 'long'], 'Requested search response length.'),
};

const buildShimFunctionTool = (canonical: OpenAIResponsesWebSearchTool, name: string): OpenAIResponsesFunctionTool => {
  const loc = canonical.user_location;
  const types = searchContentTypes(canonical);
  const text = types.includes('text');
  const image = types.includes('image');
  const modes = text && image ? 'text and image search' : image ? 'image search' : 'text search';
  const baseDescription = `Accesses OpenAI web search through ${modes}, page navigation, screenshots, finance, weather, sports, and time operations. Multiple sub-property arrays may be populated in one call to dispatch several operations in parallel.`;
  const hasLocation = loc != null && [loc.city, loc.region, loc.country, loc.timezone].some(f => f != null && f.length > 0);
  const joinedLoc = hasLocation ? [loc.city, loc.region && loc.region !== loc.city ? loc.region : undefined, loc.country].filter(Boolean).join(', ') : '';
  const formattedLoc = hasLocation && loc.timezone ? (joinedLoc.length === 0 ? `(timezone: ${loc.timezone})` : `${joinedLoc} (timezone: ${loc.timezone})`) : joinedLoc;
  return {
    type: 'function',
    name,
    description: hasLocation
      ? `${baseDescription} Default user location: ${formattedLoc}. Use this as the default when the user asks about local information without specifying a location.`
      : baseDescription,
    parameters: {
      type: 'object',
      properties: {
        ...(text ? { search_query: queryArrayField('Run one or more web searches. Each entry produces an independent search-results list.', 'The search query.') } : {}),
        ...(image ? { image_query: queryArrayField('Run one or more image searches.', 'The image search query.') } : {}),
        ...STATIC_COMMAND_PROPERTIES,
      },
      additionalProperties: false,
    },
    strict: false,
  };
};

const isHostedWebSearchTool = (tool: OpenAIResponsesTool<TextValue>): tool is OpenAIResponsesWebSearchTool =>
  typeof tool.type === 'string' && WEB_SEARCH_HOSTED_TYPES.has(tool.type);

// https://github.com/openai/openai-python/blob/main/src/openai/types/responses/web_search_tool.py
const recognizeWebSearchTool = (raw: OpenAIResponsesTool<TextValue>): OpenAIResponsesWebSearchTool | undefined =>
  (isHostedWebSearchTool(raw)
    ? { ...raw, type: raw.type, search_context_size: raw.search_context_size ?? DEFAULT_SEARCH_CONTEXT_SIZE, search_content_types: searchContentTypes(raw), return_token_budget: raw.return_token_budget ?? 'default' }
    : undefined);

const validateHostedEntry = (tool: OpenAIResponsesWebSearchTool): ValidatedWebSearchTool | { readonly message: string; readonly param: string } => {
  const sizeField: unknown = tool.search_context_size;
  if (sizeField !== undefined && sizeField !== null && !isOpenAIAlphaSearchContextSize(sizeField)) {
    return { message: `web_search tool search_context_size must be one of ${OPENAI_ALPHA_SEARCH_CONTEXT_SIZES.map(k => `'${k}'`).join(' | ')}; got ${JSON.stringify(sizeField)}.`, param: 'tools[].search_context_size' };
  }
  const validated: ValidatedWebSearchTool = { ...tool, search_context_size: sizeField };
  const types = searchContentTypes(tool);
  if (!Array.isArray(types) || types.length === 0 || types.some(type => type !== 'text' && type !== 'image')) {
    return { message: 'web_search search_content_types must contain text, image, or both.', param: 'tools[].search_content_types' };
  }
  const settings = tool.image_settings;
  if (settings != null) {
    if (!isJsonObject(settings)) return { message: 'web_search image_settings must be an object.', param: 'tools[].image_settings' };
    if (settings.max_results != null && (readSafeJsonInteger(settings.max_results) ?? 0) <= 0) {
      return { message: 'Image max_results must be a positive safe integer.', param: 'tools[].image_settings.max_results' };
    }
    if (settings.caption != null && typeof settings.caption !== 'boolean') {
      return { message: 'Image caption must be a boolean.', param: 'tools[].image_settings.caption' };
    }
  }
  const filtersField: unknown = tool.filters;
  if (filtersField === undefined || filtersField === null) return validated;
  if (!isJsonObject(filtersField)) {
    return { message: `web_search tool filters must be an object; got ${Array.isArray(filtersField) ? 'array' : typeof filtersField}.`, param: 'tools' };
  }
  for (const field of ['allowed_domains', 'blocked_domains'] as const) {
    const value = filtersField[field];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) return { message: `web_search tool filters.${field} must be an array of strings; got ${typeof value}.`, param: 'tools' };
    if (value.length > MAX_DOMAIN_LIST_ENTRIES) {
      return { message: `web_search tool filters.${field} accepts at most ${MAX_DOMAIN_LIST_ENTRIES} entries; got ${value.length}.`, param: 'tools' };
    }
    for (const entry of value) {
      if (typeof entry !== 'string') return { message: `Expected string, got ${entry === null ? 'null' : typeof entry}.`, param: 'tools' };
      if (entry.trim() === '' || /^https?:\/\//i.test(entry) || /[\s/?#@:]/.test(entry) || normalizeDomainEntry(entry) === null) {
        return { message: `Invalid domain '${entry}'`, param: 'tools' };
      }
    }
  }
  return validated;
};

const toWebSearchTextResult = (entry: OpenAISearchRenderedEntry): OpenAIResponsesWebSearchTextResult => ({ type: 'text_result', ...entry });

// Wire-typed Responses SDKs have no diagnostic action.type; encode shim
// diagnostics as search actions so clients still parse the item.
const schemaDiagnostic = (queryLabel: string, title: string, snippet: string): WebSearchReplayData => ({
  action: { type: 'search', query: queryLabel, queries: [queryLabel] },
  results: [{ type: 'text_result', url: '', title, snippet }],
});

const actionSearchQueries = (action: Extract<OpenAIResponsesWebSearchAction, { type: 'search' }>): string[] =>
  action.queries ?? (action.query !== undefined ? [action.query] : []);

const renderWebSearchCallOutput = (data: WebSearchReplayData): string => {
  if (data.outputText !== undefined) return data.outputText;
  if (data.action.type === 'search') return formatSearchResultsText(actionSearchQueries(data.action).join(' | '), data.results);
  const entry = data.results[0];
  if (entry === undefined) throw new TypeError(`Missing ${data.action.type} replay result`);
  return entry.snippet;
};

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
  case 'wrong-type':
    return schemaDiagnostic(`wrong-type sub-property: ${first.subProperty}`, 'Malformed sub-property', first.message);
  case 'invalid': {
    const op = first.attempted;
    return op.kind === 'find'
      ? { action: { type: 'find_in_page', url: op.url, pattern: op.pattern }, results: [{ type: 'text_result', url: '', title: first.title, snippet: first.message }] }
      : schemaDiagnostic(op.kind === 'open' ? op.url : op.query, first.title, first.message);
  }
  case 'open':
  case 'find':
    return {
      action: first.kind === 'open' ? { type: 'open_page', url: first.url } : { type: 'find_in_page', url: first.url, pattern: first.pattern },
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
        if (outcome.status === 'failed') imageResults.push(...renderSearchOutcomeEntries(outcome).map(toWebSearchTextResult));
        for (const { imageUrl, sourceUrl, description } of images) {
          if (sourceUrl === undefined) continue;
          imageResults.push({ type: 'image_result', image_url: imageUrl, source_website_url: sourceUrl, ...(description === undefined ? {} : { caption: description }) });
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
    const action: OpenAIResponsesWebSearchAction = { type: 'search', query: queries.join(' | '), queries, ...(hasSourceOutcome && !reportedConfigurationFailure ? { sources } : {}) };
    if (imageOutput.length === 0) return { action, results };
    if (textQueries.length > 0) imageOutput.unshift(formatSearchResultsText(textQueries.join(' | '), results));
    return { action, results: [], outputText: imageOutput.join('\n\n'), publicResults: [...results, ...imageResults] };
  }
  }
};

// Responses preview tools ignore `external_web_access`.
// https://developers.openai.com/api/docs/guides/tools-web-search
const responsesSearchRequestOptions = (tool: ValidatedWebSearchTool, responseLength: unknown): Required<Pick<SearchRequestIR, 'filters' | 'limits'>> =>
  openAISearchRequestOptions(
    tool.type === 'web_search_preview' || tool.type === 'web_search_preview_2025_03_11' ? { ...tool, external_web_access: undefined } : tool,
    responseLength,
  );

export const projectResponsesSearchForTesting = projectResponsesSearch;
export const renderWebSearchCallOutputForTesting = renderWebSearchCallOutput;
export const responsesSearchRequestOptionsForTesting = responsesSearchRequestOptions;

const expandWebSearchCall = (item: OpenAIResponsesInputWebSearchCall, fallback: QueryField, replay?: { readonly data: unknown }): HostedToolHistoryExpansion => {
  if (replay !== undefined) {
    if (!isWebSearchReplayData(replay.data)) throw new TypeError('Invalid web search replay data');
    if (isEqual(replay.data.action, item.action)) return { callSource: 'replay', output: renderWebSearchCallOutput(replay.data) };
  }
  const callId = shortId('cc_replay');
  if (item.action === undefined) {
    const wireDump = truncatePreservingCodePoints(JSON.stringify(item), MAX_MALFORMED_WIRE_DUMP_CHARS);
    return { callSource: 'synthesized', synthesizedCall: { callId, arguments: '{}' }, output: `A prior web_search_call item in the conversation history was malformed (no \`action\` field). Original wire item: ${wireDump}` };
  }
  const args = item.action.type === 'search'
    ? { [fallback]: actionSearchQueries(item.action).map(q => ({ q })) }
    : item.action.type === 'open_page'
      ? { open: [{ ref_id: item.action.url ?? '' }] }
      : { find: [{ ref_id: item.action.url, pattern: item.action.pattern }] };
  return { callSource: 'synthesized', synthesizedCall: { callId, arguments: JSON.stringify(args) }, output: 'Prior search results were not preserved in the conversation history. Call web_search again if you need them.' };
};

const derivePlannedWebSearchAction = (parsed: ParsedOpenAISearchCommands, commands: Record<string, unknown>): OpenAIResponsesWebSearchAction => {
  if (parsed.commands.length > 0) {
    const operations = parsed.commands.map(op => (op.kind === 'invalid' ? op.attempted : op));
    const first = operations[0]!;
    if (first.kind === 'search' || first.kind === 'image-search') {
      const queries = operations.flatMap(op => (op.kind === 'search' || op.kind === 'image-search' ? [op.query] : []));
      return { type: 'search', query: queries.join(' | '), queries };
    }
    if (first.kind === 'open') return first.url.length > 0 ? { type: 'open_page', url: first.url } : { type: 'open_page' };
    if (first.kind === 'find') return { type: 'find_in_page', url: first.url, pattern: first.pattern };
  }
  return { type: 'search', query: Object.keys(commands).join(', ') };
};

const queryField = (command: OpenAISearchCommand): QueryField | undefined => {
  if (command.kind === 'wrong-type') {
    return command.subProperty === 'search_query' || command.subProperty === 'image_query' ? command.subProperty : undefined;
  }
  const op = command.kind === 'invalid' ? command.attempted : command;
  return op.kind === 'search' ? 'search_query' : op.kind === 'image-search' ? 'image_query' : undefined;
};

// Alpha can execute commands unknown to the local parser. Empty arrays and
// response_length alone must not send the conversation to the search model.
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L31-L213
const hasAlphaSearchCommand = (commands: Record<string, unknown>): boolean =>
  Object.entries(commands).some(([key, value]) => key !== 'response_length' && value != null && (!Array.isArray(value) || value.length > 0));

// One dispatcher belongs to one response. Only an actual call selects a route.
// Replay, compaction and unused declarations require no live search settings.
const createSearchDispatcher = (tool: ValidatedWebSearchTool, includeResults: boolean, includeSources: boolean): HostedToolDispatcher => {
  let localSession: SearchSession | undefined;
  let alphaSessionId: string | undefined;
  const types = searchContentTypes(tool);

  return ({ intercepted, loopState, currentInput, producerCtx }) => {
    const { signal, services } = producerCtx.producer;
    const id = createRandomOpenAIResponsesItemId('web_search_call');
    const commands = intercepted.parsedArguments ?? {};
    const parsed = parseOpenAISearchCommands(commands);
    const action = derivePlannedWebSearchAction(parsed, commands);
    const aborted = (reason = signal.reason): HostedToolSlotReturn => ({ aborted: true, ...(reason === undefined ? {} : { reason }) });
    const finish = (projection: WebSearchProjection, status: 'completed' | 'failed' = 'completed'): HostedToolSlotReturn => {
      const { publicResults, ...data } = projection;
      return {
        item: { type: 'web_search_call', id, status, action: data.action, ...(includeResults ? { results: publicResults ?? data.results } : {}) },
        replayData: data,
      };
    };
    const fail = (message: string): HostedToolSlotReturn =>
      finish({ action, results: [], outputText: `Error: web_search failed: ${message}` }, 'failed');

    const execute = async (): Promise<HostedToolSlotReturn> => {
      if (signal.aborted) return aborted();
      if (loopState.iterationCount > ITERATION_CAP) {
        return finish(schemaDiagnostic(
          'tool budget exhausted',
          'Tool call budget exhausted',
          `Web search iteration limit (${ITERATION_CAP}) reached. Further web_search calls in this response will return this same error. Summarize what you have already learned, and continue the task using other available tools (shell, file inspection, prior knowledge) or directly answer based on what you've gathered.`,
        ));
      }
      const { commands: parsedCommands, unsupported } = parsed;
      if (parsedCommands.length === 0 && !hasAlphaSearchCommand(commands)) {
        return finish(schemaDiagnostic(
          'malformed shim call arguments',
          'Malformed arguments',
          types.includes('image')
            ? 'Error: arguments must be a JSON object with sub-property arrays (search_query[], image_query[], open[], find[]).'
            : 'Error: arguments must be a JSON object with sub-property arrays (search_query[], open[], find[]).',
        ));
      }

      const config = await services.localWebSearch.loadConfig();
      if (signal.aborted) return aborted();
      if (config.passthroughOpenAiSearch.enabled) {
        alphaSessionId ??= crypto.randomUUID();
        const settings: Record<string, unknown> = {};
        for (const key of ALPHA_SEARCH_SETTING_KEYS) {
          if (tool[key] !== undefined) settings[key] = tool[key];
        }
        const sub = await producerCtx.openSubRequest('alphaSearch', { payload: { id: alphaSessionId, input: currentInput, commands, settings } });
        sub.release();
        const res = sub.response;
        if (!res.response.ok) {
          const { error } = res.response;
          if (error.kind === 'aborted') return aborted(error.reason);
          if (signal.aborted) return aborted();
          if (error.kind === 'transport') return fail(error.error instanceof Error ? error.error.message : String(error.error));
          const errObj = error.kind === 'protocol'
            ? error.error.error
            : error.body.kind === 'json' && isJsonObject(error.body.value) && isJsonObject(error.body.value.error) ? error.body.value.error : undefined;
          if (typeof errObj?.message === 'string') return fail(errObj.message);
          const raw = error.kind === 'protocol'
            ? JSON.stringify(error.error)
            : error.body.kind === 'bytes' && error.body.bytes.byteLength > 0 ? formatBufferedBodySnippet(error.body) : bufferedBodyText(error.body);
          return fail(`OpenAI search upstream returned HTTP ${error.head.status}: ${raw}`);
        }
        if (signal.aborted) return aborted();
        const body = res.response.value.body;
        if (body.kind !== 'json') return fail('OpenAI search upstream returned a non-JSON success body');
        if (!isJsonObject(body.value) || typeof body.value.output !== 'string') {
          return fail('OpenAI search upstream response must include an output string');
        }
        const output = body.value.output;
        return finish({ action, results: output === '' ? [] : [{ type: 'text_result', url: '', title: 'OpenAI search output', snippet: output }], outputText: output });
      }

      if (unsupported !== undefined) {
        return finish({ action: { type: 'search', query: Object.keys(commands).join(', ') }, results: [{ type: 'text_result', url: '', title: 'Unsupported search feature', snippet: unsupported }], outputText: unsupported });
      }
      const fields = parsedCommands.map(queryField);
      const disabledField = fields.find(key => (key === 'image_query' && !types.includes('image')) || (key === 'search_query' && !types.includes('text')));
      if (disabledField !== undefined) {
        return finish(schemaDiagnostic(disabledField, 'Disabled search type', `Error: ${disabledField} is not enabled by search_content_types.`));
      }
      if (parsedCommands.length > 1 && !parsedCommands.every(op => op.kind === 'search' || op.kind === 'image-search')) {
        const guidance = fields.includes('image_query')
          ? 'Batch search_query and image_query together. Send each open or find entry in a separate call.'
          : 'Multiple `search_query` entries are fine (they collapse into one search). For `open`/`find`, or any mix of kinds, split into one call per `open[]` entry, `find[]` entry, or `search_query[]` batch.';
        return finish(schemaDiagnostic('ambiguous shim call', 'Ambiguous tool call', `Error: ambiguous \`${intercepted.functionCall.name}\` tool call — each function_call maps to one web_search_call. ${guidance}`));
      }

      localSession ??= services.localWebSearch.createSession({ apiKeyId: services.auth.apiKey.id });
      const result = await localSession.execute({
        operations: parsedCommands.filter(isOpenAISearchOperation),
        ...responsesSearchRequestOptions(tool, commands.response_length),
      }, signal);
      return finish(projectResponsesSearch(parsedCommands, result, includeSources, tool.image_settings?.caption ?? false));
    };

    // Start concurrent calls during dispatch and emit their results in model order.
    const pending = execute().catch((error: unknown): HostedToolSlotReturn =>
      (signal.aborted ? aborted() : fail(error instanceof Error ? error.message : String(error))));
    return {
      id,
      itemType: 'web_search_call',
      async *run(): AsyncGenerator<never, HostedToolSlotReturn> {
        const resolved = await pending;
        return 'aborted' in resolved || !signal.aborted ? resolved : aborted();
      },
    };
  };
};

export const webSearchHostedTool: HostedToolRegistration = ({ payload, model, targetApi }) => {
  if (targetApi === 'openaiResponses' && model.options.openaiResponsesWebSearch !== 'shim') return { type: 'inactive' };

  let hosted: ValidatedWebSearchTool | undefined;
  for (const { tool, path } of collectOpenAIResponsesToolEntries(payload)) {
    if (!isHostedWebSearchTool(tool)) continue;
    const checked = validateHostedEntry(tool);
    if ('param' in checked) {
      const param = path.startsWith('input[') ? checked.param.replace(/^tools(?:\[\])?/, path) : checked.param;
      return { type: 'invalid-request', message: checked.message, param };
    }
    hosted = checked;
  }
  if (hosted === undefined && !payload.input.some(item => item.type === 'web_search_call')) return { type: 'inactive' };

  const include = Array.isArray(payload.include) ? payload.include : [];
  // Unsigned search actions omit the original command kind. Only synthesize
  // an image query when the current declaration rules out a text query.
  const fallback = hosted && !searchContentTypes(hosted).includes('text') ? 'image_query' : 'search_query';
  return {
    type: 'active',
    baseToolName: SHIM_TOOL_NAME,
    expandHistoryItem: (item, replayData) => (item.type === 'web_search_call' ? expandWebSearchCall(item, fallback, replayData) : undefined),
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
