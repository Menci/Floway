import { isEqual } from 'es-toolkit';

import { shortId } from '../../../../../../shared/short-id.ts';
import { truncatePreservingCodePoints } from '../../../../../../shared/text.ts';
import { normalizeDomainEntry } from '../../../../../../tools/web-search/domain-normalize.ts';
import {
  actionSearchQueries,
  assertLocalWebSearchSupport,
  CONTEXT_SIZE_TO_MAX_RESULTS,
  DEFAULT_SEARCH_CONTEXT_SIZE,
  isSearchContextSize,
  isSearchResponseLength,
  maxResultsForContextSize,
  parseWebSearchOperations,
  renderWebSearchCallOutput,
  schemaErrorIr,
  UNSUPPORTED_LOCAL_WEB_SEARCH_FEATURE_ERROR_NAME,
  UnsupportedLocalWebSearchFeatureError,
  unsupportedLocalWebSearchFeatureIr,
  type ParsedWebSearchOperations,
  type SearchResponseLength,
  type WebSearchCallIR,
  type WebSearchFilters,
  type WebSearchOperation,
} from '../../../../../../tools/web-search/operations.ts';
import type { ChatSearchSubRequestEntries } from '../../../common/facts.ts';
import type {
  HostedToolContext,
  HostedToolFailure,
  ServerToolHistoryExpansion,
  ServerToolLoopState,
  ServerToolOutputItem,
  ServerToolRegistration,
} from '../hosted-tools.ts';
import type { Result } from '@floway-dev/pipeline';
import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';
import {
  collectOpenAIResponsesToolEntries,
  createRandomOpenAIResponsesItemId,
  WEB_SEARCH_HOSTED_TYPE_NAMES,
  type OpenAIResponsesFunctionTool,
  type OpenAIResponsesInputWebSearchCall,
  type OpenAIResponsesOutputWebSearchCall,
  type OpenAIResponsesTool,
  type OpenAIResponsesWebSearchAction,
  type OpenAIResponsesWebSearchTool,
} from '@floway-dev/protocols/openai-responses';
import { parseJsonBody, type ProtocolError } from '@floway-dev/upstream';

// https://github.com/openai/openai-python/blob/e75766769547601a25ed83b666c4d0fd046881f0/src/openai/types/responses/web_search_tool.py
// https://github.com/openai/openai-python/blob/e75766769547601a25ed83b666c4d0fd046881f0/src/openai/types/responses/web_search_preview_tool.py
export const WEB_SEARCH_HOSTED_TYPES: ReadonlySet<string> = new Set<string>(WEB_SEARCH_HOSTED_TYPE_NAMES);

export const SHIM_TOOL_NAME = 'web_search';

const formatUserLocation = (loc: NonNullable<OpenAIResponsesWebSearchTool['user_location']>): string => {
  const parts: string[] = [];
  if (loc.city) parts.push(loc.city);
  if (loc.region && loc.region !== loc.city) parts.push(loc.region);
  if (loc.country) parts.push(loc.country);
  const joined = parts.join(', ');
  if (!loc.timezone) return joined;
  return joined.length === 0 ? `(timezone: ${loc.timezone})` : `${joined} (timezone: ${loc.timezone})`;
};

// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L31-L213
export const buildShimFunctionTool = (
  canonical: OpenAIResponsesWebSearchTool,
  name: string,
): OpenAIResponsesFunctionTool => {
  const userLocation = canonical.user_location;
  const baseDescription
    = 'Accesses OpenAI web search through text and image search, page navigation, screenshots, finance, weather, sports, and time operations. '
    + 'Multiple sub-property arrays may be populated in one call to dispatch several operations in parallel.';
  const hasUserLocation = userLocation != null
    && [userLocation.city, userLocation.region, userLocation.country, userLocation.timezone].some(
      field => field != null && field.length > 0,
    );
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
        search_query: {
          type: 'array',
          description: 'Run one or more web searches. Each entry produces an independent search-results list.',
          items: {
            type: 'object',
            properties: {
              q: { type: 'string', description: 'The search query.' },
              recency: { type: 'integer', minimum: 0, description: 'Limit results to this many recent days.' },
              domains: { type: 'array', items: { type: 'string' }, description: 'Limit results to these domains.' },
            },
            required: ['q'],
            additionalProperties: false,
          },
        },
        image_query: {
          type: 'array',
          description: 'Run one or more image searches.',
          items: {
            type: 'object',
            properties: {
              q: { type: 'string', description: 'The image search query.' },
              recency: { type: 'integer', minimum: 0, description: 'Limit results to this many recent days.' },
              domains: { type: 'array', items: { type: 'string' }, description: 'Limit results to these domains.' },
            },
            required: ['q'],
            additionalProperties: false,
          },
        },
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

export const isHostedWebSearchTool = (tool: OpenAIResponsesTool): tool is OpenAIResponsesWebSearchTool =>
  typeof tool.type === 'string' && WEB_SEARCH_HOSTED_TYPES.has(tool.type);

// https://github.com/openai/openai-python/blob/e75766769547601a25ed83b666c4d0fd046881f0/src/openai/types/responses/web_search_tool.py
export const recognizeWebSearchTool = (raw: OpenAIResponsesTool): OpenAIResponsesWebSearchTool | undefined => {
  if (!isHostedWebSearchTool(raw)) return undefined;
  return {
    ...raw,
    type: raw.type,
    search_context_size: raw.search_context_size ?? DEFAULT_SEARCH_CONTEXT_SIZE,
    search_content_types: raw.search_content_types ?? ['text'],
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

export const alphaSearchSettingsFromHosted = (
  hosted: OpenAIResponsesWebSearchTool | undefined,
): Record<string, unknown> => {
  if (hosted === undefined) return {};
  const settings: Record<string, unknown> = {};
  for (const key of ALPHA_SEARCH_SETTING_KEYS) {
    if (hosted[key] !== undefined) settings[key] = hosted[key];
  }
  return settings;
};

const extractFilters = (tool: OpenAIResponsesWebSearchTool): WebSearchFilters => {
  const out: WebSearchFilters = {};
  if (tool.filters?.allowed_domains) out.allowedDomains = tool.filters.allowed_domains;
  if (tool.filters?.blocked_domains) out.blockedDomains = tool.filters.blocked_domains;
  if (tool.user_location) {
    const { city, region, country, timezone } = tool.user_location;
    out.userLocation = {
      ...(city == null ? {} : { city }),
      ...(region == null ? {} : { region }),
      ...(country == null ? {} : { country }),
      ...(timezone == null ? {} : { timezone }),
    };
  }
  const size = tool.search_context_size;
  if (size !== undefined && !isSearchContextSize(size)) {
    throw new Error(`Unvalidated web_search search_context_size '${size}'`);
  }
  out.maxResults = maxResultsForContextSize(size);
  return out;
};

interface PrepareToolsError {
  readonly message: string;
  readonly param: string;
}

type PrepareToolsResult =
  | { readonly ok: true; readonly filters: WebSearchFilters }
  | { readonly ok: false; readonly error: PrepareToolsError };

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

const validateHostedEntry = (tool: OpenAIResponsesWebSearchTool): PrepareToolsError | null => {
  const sizeField: unknown = tool.search_context_size;
  if (sizeField !== undefined && sizeField !== null && !isSearchContextSize(sizeField)) {
    return {
      message: `web_search tool search_context_size must be one of ${Object.keys(CONTEXT_SIZE_TO_MAX_RESULTS).map(k => `'${k}'`).join(' | ')}; got ${JSON.stringify(sizeField)}.`,
      param: 'tools[].search_context_size',
    };
  }
  const filtersField: unknown = tool.filters;
  if (filtersField === undefined || filtersField === null) return null;
  if (!isJsonObject(filtersField)) {
    return {
      message: `web_search tool filters must be an object; got ${Array.isArray(filtersField) ? 'array' : typeof filtersField}.`,
      param: 'tools',
    };
  }
  for (const field of ['allowed_domains', 'blocked_domains'] as const) {
    const value = filtersField[field];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) {
      return {
        message: `web_search tool filters.${field} must be an array of strings; got ${typeof value}.`,
        param: 'tools',
      };
    }
    if (value.length > MAX_DOMAIN_LIST_ENTRIES) {
      return {
        message: `web_search tool filters.${field} accepts at most ${MAX_DOMAIN_LIST_ENTRIES} entries; got ${value.length}.`,
        param: 'tools',
      };
    }
    for (const entry of value) {
      const verdict = validateDomainListEntry(entry);
      if (!verdict.ok) {
        return { message: verdict.message, param: 'tools' };
      }
    }
  }
  return null;
};

export const prepareToolsForShim = (
  tools: OpenAIResponsesTool[],
  paths?: readonly string[],
): PrepareToolsResult => {
  let selectedFilters: WebSearchFilters = {};
  for (const [index, tool] of tools.entries()) {
    if (isHostedWebSearchTool(tool)) {
      const reject = validateHostedEntry(tool);
      if (reject !== null) {
        const path = paths?.[index];
        return {
          ok: false,
          error: path?.startsWith('input[')
            ? { ...reject, param: reject.param === 'tools' ? path : `${path}.search_context_size` }
            : reject,
        };
      }
      selectedFilters = extractFilters(tool);
    }
  }
  return { ok: true, filters: selectedFilters };
};

const MAX_MALFORMED_WIRE_DUMP_CHARS = 1024;

const isWebSearchReplayIr = (value: unknown): value is WebSearchCallIR =>
  isJsonObject(value) && value.action !== undefined && Array.isArray(value.results);

export const synthesizeWebSearchCallId = (): string => createRandomOpenAIResponsesItemId('web_search_call');

const synthesizeReplayCallId = (): string => shortId('cc_replay');

const actionToShimCallArgsJson = (action: OpenAIResponsesWebSearchAction): string => {
  switch (action.type) {
  case 'search':
    return JSON.stringify({
      search_query: actionSearchQueries(action).map(q => ({ q })),
    });
  case 'open_page':
    return JSON.stringify({ open: [{ ref_id: action.url ?? '' }] });
  case 'find_in_page':
    return JSON.stringify({ find: [{ ref_id: action.url, pattern: action.pattern }] });
  }
};

export const expandWebSearchCall = (
  item: OpenAIResponsesInputWebSearchCall,
  replay?: { readonly data: unknown },
): ServerToolHistoryExpansion => {
  if (replay !== undefined) {
    if (!isWebSearchReplayIr(replay.data)) throw new TypeError('Invalid web search replay data');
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
    synthesizedCall: { callId, arguments: actionToShimCallArgsJson(item.action) },
    output: 'Prior search results were not preserved in the conversation history. Call web_search again if you need them.',
  };
};

type SearchResult = WebSearchCallIR | { readonly failure: HostedToolFailure };

interface ShimState {
  readonly filters: WebSearchFilters;
  readonly includeSearchResults: boolean;
  readonly includeSearchActionSources: boolean;
  readonly executeAlpha?: (
    commands: Record<string, unknown>,
    action: OpenAIResponsesWebSearchAction,
    context: HostedToolContext,
  ) => Promise<SearchResult>;
}

export const decodeHostedAlphaSearchOutput = (result: Uint8Array | JsonObject): Result<string, ProtocolError> => {
  const decoded = result instanceof Uint8Array ? parseJsonBody(result) : { ok: true as const, value: result };
  if (decoded.ok && isJsonObject(decoded.value) && typeof decoded.value.output === 'string') {
    return { ok: true, value: decoded.value.output };
  }
  return {
    ok: false,
    error: {
      kind: 'error',
      source: 'upstream',
      error: {
        error: {
          message: decoded.ok
            ? 'OpenAI search upstream response must include an output string'
            : `OpenAI search upstream returned malformed JSON: ${decoded.error.message}`,
        },
      },
    },
  };
};

const runLocalSearch = async (
  operations:
    | { readonly kind: 'single'; readonly operation: WebSearchOperation }
    | { readonly kind: 'multi-search'; readonly searches: Extract<WebSearchOperation, { kind: 'search' }>[] },
  state: ShimState,
  responseLength: SearchResponseLength | undefined,
  { scope }: HostedToolContext,
  entries: ChatSearchSubRequestEntries,
): Promise<SearchResult> => {
  if (scope.signal.aborted) {
    return { failure: { kind: 'abort', cause: scope.signal.reason } };
  }
  const call = scope.run(
    entries.localWebSearch,
    {
      'http.headers': [],
      'serve.startedAt': Date.now(),
      webSearch: {
        kind: 'operations',
        operations,
        filters: state.filters,
        includeSearchActionSources: state.includeSearchActionSources,
        ...(responseLength === undefined ? {} : { responseLength }),
      },
    },
    { services: scope.services.createSubRequestServices() },
  );
  try {
    const answer = await call;
    const result = answer.webSearch;
    if (result.kind === 'operations') return result.result;
    if (result.kind === 'abort') {
      return {
        failure: {
          kind: 'abort',
          cause: scope.signal.aborted ? scope.signal.reason : result.cause,
        },
      };
    }
    throw new TypeError('OpenAI Responses web search received the wrong operation result');
  } finally {
    scope.abort(call).discard();
  }
};

const runAlphaSearch = async (
  sessionId: string,
  commands: Record<string, unknown>,
  settings: Record<string, unknown>,
  action: OpenAIResponsesWebSearchAction,
  { facts, scope }: HostedToolContext,
  entries: ChatSearchSubRequestEntries,
): Promise<SearchResult> => {
  if (scope.signal.aborted) {
    return { failure: { kind: 'abort', cause: scope.signal.reason } };
  }
  const payload: JsonObject = {
    id: sessionId,
    input: facts.payload.input,
    commands,
    settings,
  };
  const call = scope.run(
    entries.alphaSearch,
    {
      'http.headers': [],
      'serve.startedAt': Date.now(),
      payload,
    },
    { services: scope.services.createSubRequestServices() },
  );
  try {
    const answer = await call;
    const { outcome, http } = answer;
    if (outcome.kind === 'error') {
      if (scope.signal.aborted) {
        return { failure: { kind: 'abort', cause: scope.signal.reason } };
      }
      const body = isJsonObject(outcome.error) ? outcome.error : {};
      const error = isJsonObject(body.error) ? body.error : body;
      const message = typeof error.message === 'string'
        ? error.message
        : `OpenAI search upstream returned HTTP ${http?.status ?? 502}`;
      if (error.name === UNSUPPORTED_LOCAL_WEB_SEARCH_FEATURE_ERROR_NAME) {
        return unsupportedLocalWebSearchFeatureIr(action, message);
      }
      return { failure: outcome };
    }
    const result = decodeHostedAlphaSearchOutput(outcome.result);
    if (!result.ok) {
      if (scope.signal.aborted) {
        return { failure: { kind: 'abort', cause: scope.signal.reason } };
      }
      return { failure: result.error };
    }
    return {
      action,
      results: result.value === ''
        ? []
        : [{ type: 'text_result', url: '', title: 'OpenAI search output', snippet: result.value }],
      outputText: result.value,
    };
  } finally {
    scope.abort(call).discard();
  }
};

const ITERATION_CAP = 30;

const planShimSlots = (
  parsed: ParsedWebSearchOperations,
  commands: Record<string, unknown>,
  toolName: string,
  state: ShimState,
  loopState: ServerToolLoopState,
  responseLength: SearchResponseLength | undefined,
  context: HostedToolContext,
  entries: ChatSearchSubRequestEntries,
): { readonly id: string; readonly resolve: () => Promise<SearchResult> } => {
  if (loopState.iterationCount > ITERATION_CAP) {
    return {
      id: synthesizeWebSearchCallId(),
      resolve: async () => schemaErrorIr(
        'tool budget exhausted',
        'Tool call budget exhausted',
        `Web search iteration limit (${ITERATION_CAP}) reached. Further web_search calls in this response will return this same error. Summarize what you have already learned, and continue the task using other available tools (shell, file inspection, prior knowledge) or directly answer based on what you've gathered.`,
      ),
    };
  }

  if (parsed.kind === 'malformed' || parsed.ops.length === 0) {
    return {
      id: synthesizeWebSearchCallId(),
      resolve: async () => schemaErrorIr(
        'malformed shim call arguments',
        'Malformed arguments',
        'Error: arguments must be a JSON object with sub-property arrays (search_query[], open[], find[]).',
      ),
    };
  }

  const executeAlpha = state.executeAlpha;
  if (executeAlpha !== undefined) {
    const first = parsed.ops[0]!;
    let action: OpenAIResponsesWebSearchAction;
    if (first.kind === 'search') {
      const queries = parsed.ops
        .filter((op): op is Extract<WebSearchOperation, { kind: 'search' }> => op.kind === 'search')
        .map(op => op.query);
      action = queries.length === 1
        ? { type: 'search', query: queries[0]!, queries }
        : { type: 'search', query: queries.join(' | '), queries };
    } else if (first.kind === 'open') {
      action = { type: 'open_page', url: first.url };
    } else if (first.kind === 'find') {
      action = { type: 'find_in_page', url: first.url, pattern: first.pattern };
    } else {
      action = { type: 'search', query: Object.keys(commands).join(', ') };
    }
    return { id: synthesizeWebSearchCallId(), resolve: () => executeAlpha(commands, action, context) };
  }

  try {
    assertLocalWebSearchSupport(commands);
  } catch (error) {
    if (error instanceof UnsupportedLocalWebSearchFeatureError) {
      return {
        id: synthesizeWebSearchCallId(),
        resolve: async () => unsupportedLocalWebSearchFeatureIr(
          { type: 'search', query: Object.keys(commands).join(', ') },
          error.message,
        ),
      };
    }
    return {
      id: synthesizeWebSearchCallId(),
      resolve: async () => { throw error; },
    };
  }

  if (parsed.ops.length > 1 && parsed.ops.every(op => op.kind === 'search' && op.error === undefined)) {
    const searchOps = parsed.ops.filter(
      (op): op is Extract<WebSearchOperation, { kind: 'search' }> => op.kind === 'search',
    );
    return {
      id: synthesizeWebSearchCallId(),
      resolve: () => runLocalSearch({ kind: 'multi-search', searches: searchOps }, state, responseLength, context, entries),
    };
  }

  if (parsed.ops.length > 1) {
    return {
      id: synthesizeWebSearchCallId(),
      resolve: async () => schemaErrorIr(
        'ambiguous shim call',
        'Ambiguous tool call',
        `Error: ambiguous \`${toolName}\` tool call — each function_call maps to one web_search_call. `
        + 'Multiple `search_query` entries are fine (they collapse into one search). '
        + 'For `open`/`find`, or any mix of kinds, split into one call per `open[]` entry, `find[]` entry, or `search_query[]` batch.',
      ),
    };
  }

  return {
    id: synthesizeWebSearchCallId(),
    resolve: () => runLocalSearch({ kind: 'single', operation: parsed.ops[0]! }, state, responseLength, context, entries),
  };
};

export const createWebSearchServerTool = (
  entries?: ChatSearchSubRequestEntries,
): ServerToolRegistration => async (facts, scope) => {
  const { model, payload, target } = facts;
  if (target === 'openaiResponses' && !model.enabledFlags.includes('openai-responses-web-search-shim')) {
    return { type: 'inactive' };
  }

  const declarations = collectOpenAIResponsesToolEntries(payload);
  const tools = declarations.map(entry => entry.tool);
  const hasHostedWebSearch = tools.some(isHostedWebSearchTool);
  const hasReplayInput = payload.input.some(item => item.type === 'web_search_call');
  if (!hasHostedWebSearch && !hasReplayInput) return { type: 'inactive' };

  const prepared = prepareToolsForShim(tools, declarations.map(entry => entry.path));
  if (!prepared.ok) {
    return {
      type: 'invalid-request',
      message: prepared.error.message,
      param: prepared.error.param,
    };
  }

  const { filters } = prepared;
  const passthrough = await scope.services.localWebSearch.passthroughConfiguration();
  const includes = Array.isArray(payload.include) ? payload.include : [];
  const sessionId = crypto.randomUUID();
  const hosted = tools.filter(isHostedWebSearchTool).at(-1);
  const settings = alphaSearchSettingsFromHosted(hosted);
  const state: ShimState = {
    filters,
    includeSearchResults: includes.includes('web_search_call.results'),
    includeSearchActionSources: includes.includes('web_search_call.action.sources'),
    ...(passthrough.enabled && entries !== undefined
      ? {
          executeAlpha: async (commands, action, context) =>
            await runAlphaSearch(sessionId, commands, settings, action, context, entries),
        }
      : {}),
  };

  return {
    type: 'active',
    baseToolName: SHIM_TOOL_NAME,
    expandHistoryItem: (item, replayData) =>
      item.type === 'web_search_call' ? expandWebSearchCall(item, replayData) : undefined,
    ...(hasHostedWebSearch
      ? {
          hosted: {
            hostedTypes: WEB_SEARCH_HOSTED_TYPE_NAMES,
            recognizeHostedTool: recognizeWebSearchTool,
            buildFunctionTool: buildShimFunctionTool,
            dispatcher: ({ intercepted, loopState }, context) => {
              if (entries === undefined) {
                throw new Error('OpenAI Responses hosted web search requires search sub-request entries');
              }
              const commands = intercepted.parsedArguments ?? {};
              const responseLength = isSearchResponseLength(commands.response_length)
                ? commands.response_length
                : undefined;
              const slot = planShimSlots(
                parseWebSearchOperations(intercepted.parsedArguments),
                commands,
                intercepted.functionCall.name,
                state,
                loopState,
                responseLength,
                context,
                entries,
              );
              return [{
                id: slot.id,
                startItem: { type: 'web_search_call', status: 'in_progress' },
                startEvents: [
                  { type: 'response.web_search_call.in_progress' },
                  { type: 'response.web_search_call.searching' },
                ],
                async *run() {
                  const ir = await slot.resolve();
                  if ('failure' in ir) return ir;
                  const item: ServerToolOutputItem & Omit<OpenAIResponsesOutputWebSearchCall, 'id'> = state.includeSearchResults
                    ? { type: 'web_search_call', status: 'completed', action: ir.action, results: ir.results }
                    : { type: 'web_search_call', status: 'completed', action: ir.action };
                  return {
                    item,
                    endEvents: [{ type: 'response.web_search_call.completed' }],
                    replayData: ir,
                  };
                },
              }];
            },
          },
        }
      : {}),
  };
};
