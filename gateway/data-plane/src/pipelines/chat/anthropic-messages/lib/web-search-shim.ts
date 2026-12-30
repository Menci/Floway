import { protocolError } from '../../../common/index.ts';
import { decodeBase64UrlJson, encodeBase64UrlJson } from '../../common/lib/base64url-json.ts';
import {
  normalizeDomainEntry,
  type LocalWebSearchService,
  type WebSearchBackend,
  type WebSearchBackendName,
  type WebSearchBackendRequest,
  type WebSearchBackendResult,
} from '@floway-dev/gateway-web-search';
import {
  isJsonObject,
  isTextValue,
  parseJSONWithRawNumbers,
  readSafeJsonInteger,
  requireNonNegativeSafeJsonInteger,
  type TextValue,
} from '@floway-dev/json-shared';
import {
  createStream,
  ok,
  type Err,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_WEB_SEARCH_ERROR_CODES,
  type AnthropicErrorBodyEx,
  type AnthropicMessagesAssistantContentBlock,
  type AnthropicMessagesAssistantInputContentBlock,
  type AnthropicMessagesClientTool,
  type AnthropicMessagesMessage,
  type AnthropicMessagesNativeWebSearchTool,
  type AnthropicMessagesPayload,
  type AnthropicMessagesSearchResultBlock,
  type AnthropicMessagesStreamEventEx,
  type AnthropicMessagesTextCitation,
  type AnthropicMessagesTextCitationParam,
  type AnthropicMessagesTool,
  type AnthropicMessagesToolResultBlock,
  type AnthropicMessagesUsageDelta,
  type AnthropicMessagesUserContentBlock,
  type AnthropicMessagesWebSearchErrorCode,
  type AnthropicMessagesWebSearchResultBlock,
  type AnthropicMessagesWebSearchToolResultError,
} from '@floway-dev/protocols/anthropic-messages';
import type {
  OperationError,
  OperationStreamError,
  UpstreamOptionValues,
} from '@floway-dev/upstream';

const MAX_QUERY_LENGTH = 1000;
const WEB_SEARCH_TOOL_NAME = 'web_search';

// vLLM v0.29.1rc0 models stream-event usage as optional and synthesizes zero
// counters when its underlying usage is absent. Preserve that wire compatibility
// before adding the shim-owned server-tool counters.
// https://github.com/vllm-project/vllm/blob/v0.29.1rc0/vllm/entrypoints/anthropic/protocol.py#L213-L231
// https://github.com/vllm-project/vllm/blob/v0.29.1rc0/vllm/entrypoints/anthropic/serving.py#L55-L91
const EMPTY_MESSAGES_USAGE_DELTA: AnthropicMessagesUsageDelta = {
  input_tokens: null,
  output_tokens: 0,
  cache_creation_input_tokens: null,
  cache_read_input_tokens: null,
  output_tokens_details: null,
  server_tool_use: null,
};

type SearchResultOwnership = 'owned' | 'foreign';

interface ShimWebSearchResultPayload {
  content: Array<{ type: 'text'; text: string }>;
}

interface ShimWebSearchCitationPayload {
  search_result_index: number;
  start_block_index: number;
  end_block_index: number;
}

interface OwnedReplayToolResult {
  upstreamToolResult: AnthropicMessagesToolResultBlock;
  searchResultOwnership: SearchResultOwnership[];
}

export interface ActiveAnthropicMessagesWebSearchBackend {
  readonly backendName: WebSearchBackendName;
  readonly impl: WebSearchBackend;
  readonly apiKeyId: string;
  readonly search: LocalWebSearchService['search'];
}

type AnthropicMessagesWebSearchShimState =
  | {
    readonly mode: 'inactive';
  }
  | {
    readonly mode: 'replay_only' | 'excluded';
    readonly requestSearchResultOwnership: SearchResultOwnership[];
  }
  | {
    readonly mode: 'active';
    readonly toolVersion: AnthropicMessagesNativeWebSearchTool['type'];
    readonly remainingUses: number | undefined;
    readonly allowedDomains: string[] | undefined;
    readonly blockedDomains: string[] | undefined;
    readonly userLocation: WebSearchBackendRequest['userLocation'];
    readonly requestSearchResultOwnership: SearchResultOwnership[];
  };

// Official Anthropic API exposes native web_search to the model with this
// description and query-only input schema, and requires the native tool name to
// be exactly `web_search` when present.
const UPSTREAM_WEB_SEARCH_TOOL_DEFINITION: AnthropicMessagesClientTool = {
  name: WEB_SEARCH_TOOL_NAME,
  description: 'The web_search tool searches the internet and returns up-to-date information from web sources.',
  input_schema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Search query',
      },
    },
    required: ['query'],
  },
};

// Messages accepts subpaths and wildcards in the path only.
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/server-tools#domain-filtering
const isWebSearchDomain = (entry: unknown): boolean => {
  if (typeof entry !== 'string') return false;
  const value = entry.trim();
  return !/[\s\\?#]/.test(value) && normalizeDomainEntry(value.split('/', 1)[0]!) !== null;
};

const normalizeNonEmptyDomainList = (domains?: string[]): string[] | undefined =>
  domains?.length ? [...new Set(domains.map(domain => domain.trim()))] : undefined;

const hasExactKeys = (value: Record<string, unknown>, keys: string[]): boolean => {
  const actualKeys = Object.keys(value);
  return actualKeys.length === keys.length && actualKeys.every(key => keys.includes(key));
};

const isShimWebSearchResultPayload = (value: unknown): value is ShimWebSearchResultPayload => {
  if (!isJsonObject(value) || !hasExactKeys(value, ['content'])) return false;
  const content = value.content;
  return Array.isArray(content) && content.every(
    block => isJsonObject(block) && block.type === 'text' && typeof block.text === 'string',
  );
};

const parseShimWebSearchCitationPayload = (value: unknown): ShimWebSearchCitationPayload | null => {
  if (!isJsonObject(value) || !hasExactKeys(value, ['search_result_index', 'start_block_index', 'end_block_index'])) {
    return null;
  }
  const searchResultIndex = readSafeJsonInteger(value.search_result_index);
  const startBlockIndex = readSafeJsonInteger(value.start_block_index);
  const endBlockIndex = readSafeJsonInteger(value.end_block_index);
  if (
    searchResultIndex === undefined || searchResultIndex < 0
    || startBlockIndex === undefined || startBlockIndex < 0
    || endBlockIndex === undefined || endBlockIndex < startBlockIndex
  ) {
    return null;
  }
  return {
    search_result_index: searchResultIndex,
    start_block_index: startBlockIndex,
    end_block_index: endBlockIndex,
  };
};

export const encodeWebSearchResultPayload = (payload: ShimWebSearchResultPayload): string =>
  encodeBase64UrlJson(payload);

const decodeWebSearchResultPayload = (value: string): ShimWebSearchResultPayload | null => {
  const decoded = decodeBase64UrlJson(value);
  return isShimWebSearchResultPayload(decoded) ? decoded : null;
};

export const encodeWebSearchCitationPayload = (payload: ShimWebSearchCitationPayload): string =>
  encodeBase64UrlJson(payload);

const decodeWebSearchCitationPayload = (value: string): ShimWebSearchCitationPayload | null =>
  parseShimWebSearchCitationPayload(decodeBase64UrlJson(value));

const isNativeWebSearchToolDefinition = (
  tool: AnthropicMessagesTool,
): tool is AnthropicMessagesNativeWebSearchTool =>
  tool.type === 'web_search_20250305' || tool.type === 'web_search_20260209';

const anthropicMessagesWebSearchErrorCodeSet = new Set<string>(ANTHROPIC_MESSAGES_WEB_SEARCH_ERROR_CODES);

const isAnthropicMessagesWebSearchErrorCode = (value: unknown): value is AnthropicMessagesWebSearchErrorCode =>
  typeof value === 'string' && anthropicMessagesWebSearchErrorCodeSet.has(value);

const isWebSearchToolResultError = (value: unknown): value is AnthropicMessagesWebSearchToolResultError =>
  isJsonObject(value)
  && value.type === 'web_search_tool_result_error'
  && isAnthropicMessagesWebSearchErrorCode(value.error_code);

const toUpstreamToolUseId = (toolUseId: string): string =>
  toolUseId.startsWith('srvtoolu_') ? `toolu_${toolUseId.slice('srvtoolu_'.length)}` : toolUseId;

const toNativeServerToolUseId = (toolUseId: string): string =>
  toolUseId.startsWith('toolu_') ? `srvtoolu_${toolUseId.slice('toolu_'.length)}` : toolUseId;

const buildUpstreamSearchResultBlock = (
  result: Pick<AnthropicMessagesWebSearchResultBlock, 'url' | 'title' | 'encrypted_content'>,
  decoded: NonNullable<ReturnType<typeof decodeWebSearchResultPayload>>,
): AnthropicMessagesSearchResultBlock => ({
  type: 'search_result',
  source: result.url,
  title: result.title,
  content: decoded.content,
  citations: { enabled: true },
});

const buildNativeWebSearchErrorResultBlock = (
  toolUseId: string,
  errorCode: AnthropicMessagesWebSearchErrorCode,
): Extract<AnthropicMessagesAssistantContentBlock, { type: 'web_search_tool_result' }> => ({
  type: 'web_search_tool_result',
  tool_use_id: toNativeServerToolUseId(toolUseId),
  content: { type: 'web_search_tool_result_error', error_code: errorCode },
  caller: { type: 'direct' },
});

const buildNativeWebSearchServerToolUseBlock = (
  toolUseId: string,
  query: string,
): Extract<AnthropicMessagesAssistantContentBlock, { type: 'server_tool_use' }> => ({
  caller: { type: 'direct' },
  type: 'server_tool_use',
  id: toNativeServerToolUseId(toolUseId),
  name: WEB_SEARCH_TOOL_NAME,
  input: { query },
});

const buildNativeWebSearchResultBlock = (
  result: Extract<WebSearchBackendResult, { type: 'ok' }>['results'][number],
): AnthropicMessagesWebSearchResultBlock => ({
  type: 'web_search_result',
  url: result.source,
  title: result.title,
  encrypted_content: encodeWebSearchResultPayload({ content: result.content }),
  page_age: result.pageAge ?? null,
});

const decodeOwnedReplayToolResult = (
  block: Extract<AnthropicMessagesAssistantInputContentBlock, { type: 'web_search_tool_result' }>,
): OwnedReplayToolResult | null => {
  if (Array.isArray(block.content)) {
    const decodedResults = block.content.map(result => ({
      result,
      payload: decodeWebSearchResultPayload(result.encrypted_content),
    }));
    if (decodedResults.some(entry => entry.payload === null)) return null;
    return {
      upstreamToolResult: {
        type: 'tool_result',
        tool_use_id: toUpstreamToolUseId(block.tool_use_id),
        content: decodedResults.map(({ result, payload }) => buildUpstreamSearchResultBlock(result, payload!)),
      },
      searchResultOwnership: decodedResults.map(() => 'owned'),
    };
  }
  if (isWebSearchToolResultError(block.content)) return null;
  return null;
};

const collectOwnedReplayResultsByServerToolUseId = (
  content: readonly AnthropicMessagesAssistantInputContentBlock<TextValue>[],
): Map<string, OwnedReplayToolResult> => {
  const pairedServerToolUseIds = new Set(
    content.flatMap(block => (block.type === 'server_tool_use' && block.name === WEB_SEARCH_TOOL_NAME ? [block.id] : [])),
  );
  const owned = new Map<string, OwnedReplayToolResult>();
  for (const block of content) {
    if (block.type !== 'web_search_tool_result' || !pairedServerToolUseIds.has(block.tool_use_id)) continue;
    const decoded = decodeOwnedReplayToolResult(block);
    if (decoded !== null) owned.set(block.tool_use_id, decoded);
  }
  return owned;
};

const messageHasOwnedReplayMarkers = (message: AnthropicMessagesMessage<TextValue>): boolean => {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return false;
  return collectOwnedReplayResultsByServerToolUseId(message.content).size > 0
    || message.content.some(block => {
      if (block.type !== 'text' || !block.citations) return false;
      return block.citations.some(
        citation => citation.type === 'web_search_result_location'
          && decodeWebSearchCitationPayload(citation.encrypted_index) !== null,
      );
    });
};

const decodeOwnedReplayCitation = (
  citation: AnthropicMessagesTextCitationParam,
): AnthropicMessagesTextCitationParam => {
  if (citation.type !== 'web_search_result_location') return citation;
  const decoded = decodeWebSearchCitationPayload(citation.encrypted_index);
  if (decoded === null) return citation;
  return {
    cited_text: '',
    type: 'search_result_location',
    source: citation.url,
    title: citation.title,
    search_result_index: decoded.search_result_index,
    start_block_index: decoded.start_block_index,
    end_block_index: decoded.end_block_index,
    ...(citation.cited_text ? { cited_text: citation.cited_text } : {}),
  };
};

const collectForeignSearchResultOwnership = (
  content: TextValue | readonly AnthropicMessagesUserContentBlock<TextValue>[],
): SearchResultOwnership[] => {
  if (isTextValue(content)) return [];
  return content.flatMap(block => {
    if (block.type !== 'tool_result' || !Array.isArray(block.content)) return [];
    return block.content.flatMap(contentBlock => (contentBlock.type === 'search_result' ? ['foreign' as const] : []));
  });
};

interface PreparedAnthropicMessagesWebSearchReplay {
  readonly hasOwnedReplay: boolean;
  readonly messages: AnthropicMessagesMessage<TextValue>[];
  readonly priorSearchUseCount: number;
  readonly requestSearchResultOwnership: SearchResultOwnership[];
}

const prepareAnthropicMessagesWebSearchReplay = (
  messages: readonly AnthropicMessagesMessage<TextValue>[],
): PreparedAnthropicMessagesWebSearchReplay => {
  const hasOwnedReplay = messages.some(messageHasOwnedReplayMarkers);
  const rewrittenMessages: AnthropicMessagesMessage<TextValue>[] = [];
  const requestSearchResultOwnership: SearchResultOwnership[] = [];
  let pendingOwnedReplayToolResults: OwnedReplayToolResult[] = [];
  let priorSearchUseCount = 0;

  const flushPendingOwnedReplayToolResults = (): void => {
    if (pendingOwnedReplayToolResults.length === 0) return;
    rewrittenMessages.push({
      role: 'user' as const,
      content: pendingOwnedReplayToolResults.map(({ upstreamToolResult }) => upstreamToolResult),
    });
    requestSearchResultOwnership.push(
      ...pendingOwnedReplayToolResults.flatMap(({ searchResultOwnership }) => searchResultOwnership),
    );
    pendingOwnedReplayToolResults = [];
  };

  for (const message of messages) {
    if (pendingOwnedReplayToolResults.length > 0 && message.role !== 'user') {
      flushPendingOwnedReplayToolResults();
    }

    if (message.role === 'user') {
      // A message with new user content starts a turn even when it also
      // supplies tool results. Those results still need to be merged below.
      // https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool
      const { content } = message;
      const hasToolResults = Array.isArray(content) && content.some(block => block.type === 'tool_result');
      if (!hasToolResults || content.some(block => block.type !== 'tool_result')) priorSearchUseCount = 0;
      const foreignSearchResultOwnership = collectForeignSearchResultOwnership(content);
      if (pendingOwnedReplayToolResults.length > 0 && hasToolResults) {
        const toolResults = pendingOwnedReplayToolResults.map(({ upstreamToolResult }) => upstreamToolResult);
        rewrittenMessages.push({
          role: 'user',
          content: [...toolResults, ...content],
        });
        requestSearchResultOwnership.push(
          ...pendingOwnedReplayToolResults.flatMap(({ searchResultOwnership }) => searchResultOwnership),
          ...foreignSearchResultOwnership,
        );
        pendingOwnedReplayToolResults = [];
        continue;
      }

      flushPendingOwnedReplayToolResults();
      rewrittenMessages.push(message);
      requestSearchResultOwnership.push(...foreignSearchResultOwnership);
      continue;
    }

    if (!Array.isArray(message.content) || message.role === 'system') {
      rewrittenMessages.push(message);
      continue;
    }

    const ownedReplayResultsByServerToolUseId = collectOwnedReplayResultsByServerToolUseId(message.content);
    pendingOwnedReplayToolResults.push(...ownedReplayResultsByServerToolUseId.values());

    const rewrittenContent = message.content.flatMap((block): AnthropicMessagesAssistantInputContentBlock<TextValue>[] => {
      // Failed direct calls count across requests. Searches made by code
      // execution for dynamic filtering do not carry over.
      // https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool#max-uses
      if (block.type === 'server_tool_use' && block.name === WEB_SEARCH_TOOL_NAME && (block.caller?.type ?? 'direct') === 'direct') {
        priorSearchUseCount += 1;
      }
      if (block.type === 'server_tool_use' && ownedReplayResultsByServerToolUseId.has(block.id)) {
        return [{
          type: 'tool_use',
          id: toUpstreamToolUseId(block.id),
          name: block.name,
          input: block.input,
        }];
      }
      if (block.type === 'web_search_tool_result' && ownedReplayResultsByServerToolUseId.has(block.tool_use_id)) {
        return [];
      }
      if (block.type !== 'text' || !block.citations) {
        return [block];
      }
      return [{
        type: 'text',
        text: block.text,
        citations: block.citations.map(decodeOwnedReplayCitation),
      }];
    });

    rewrittenMessages.push({
      role: 'assistant',
      content: rewrittenContent,
    });
  }

  flushPendingOwnedReplayToolResults();

  return {
    hasOwnedReplay,
    messages: rewrittenMessages,
    priorSearchUseCount,
    requestSearchResultOwnership,
  };
};

const validateNativeWebSearchToolDefinitions = (
  payload: AnthropicMessagesPayload<TextValue>,
): { readonly type: 'ok'; readonly nativeTool?: AnthropicMessagesNativeWebSearchTool; readonly maxUses?: number }
  | { readonly type: 'invalid-request'; readonly message: string } => {
  const nativeToolEntries = (payload.tools ?? []).flatMap((tool, index) =>
    (isNativeWebSearchToolDefinition(tool) ? [{ tool, index }] : []));

  if (nativeToolEntries.length > 1) {
    return {
      type: 'invalid-request',
      message: 'Only one native web search tool definition is supported per request.',
    };
  }

  const entry = nativeToolEntries[0];
  if (entry === undefined) return { type: 'ok' };
  const nativeTool = entry.tool;
  if (nativeTool.name !== undefined && nativeTool.name !== WEB_SEARCH_TOOL_NAME) {
    return {
      type: 'invalid-request',
      message: `tools.${entry.index}.${nativeTool.type}.name: Input should be '${WEB_SEARCH_TOOL_NAME}'`,
    };
  }

  if (payload.tools?.some(tool => !isNativeWebSearchToolDefinition(tool) && 'name' in tool && tool.name === WEB_SEARCH_TOOL_NAME)) {
    return {
      type: 'invalid-request',
      message: `Native web search tool name collides with another client tool: ${WEB_SEARCH_TOOL_NAME}.`,
    };
  }

  if (nativeTool.allowed_domains != null && nativeTool.blocked_domains != null) {
    return {
      type: 'invalid-request',
      message: `tools.${entry.index}.${nativeTool.type}: Specify only one of allowed_domains and blocked_domains.`,
    };
  }
  for (const field of ['allowed_domains', 'blocked_domains'] as const) {
    const domains = nativeTool[field];
    if (domains != null && (!Array.isArray(domains) || !domains.every(isWebSearchDomain))) {
      return {
        type: 'invalid-request',
        message: `tools.${entry.index}.${nativeTool.type}.${field}: Expected a list of domains with optional paths.`,
      };
    }
  }

  if (nativeTool.max_uses == null) return { type: 'ok', nativeTool };
  const maxUses = readSafeJsonInteger(nativeTool.max_uses);
  if (maxUses === undefined || maxUses < 0) {
    return { type: 'invalid-request', message: `tools.${entry.index}.${nativeTool.type}.max_uses: Expected a non-negative safe integer.` };
  }
  return { type: 'ok', nativeTool, maxUses };
};

const buildAnthropicMessagesWebSearchShimState = (
  nativeTool: AnthropicMessagesNativeWebSearchTool | undefined,
  replay: PreparedAnthropicMessagesWebSearchReplay,
  choice: AnthropicMessagesPayload['tool_choice'],
  maxUses: number | undefined,
): AnthropicMessagesWebSearchShimState => {
  if (nativeTool === undefined && !replay.hasOwnedReplay) return { mode: 'inactive' };
  const { requestSearchResultOwnership } = replay;
  if (nativeTool === undefined) return { mode: 'replay_only', requestSearchResultOwnership };
  // https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools#tool-choice-options
  if (choice?.type === 'none' || (choice?.type === 'tool' && choice.name !== WEB_SEARCH_TOOL_NAME)) {
    return { mode: 'excluded', requestSearchResultOwnership };
  }

  const userLocation: WebSearchBackendRequest['userLocation'] = nativeTool.user_location
    ? {
        ...(nativeTool.user_location.city != null ? { city: nativeTool.user_location.city } : {}),
        ...(nativeTool.user_location.region != null ? { region: nativeTool.user_location.region } : {}),
        ...(nativeTool.user_location.country != null ? { country: nativeTool.user_location.country } : {}),
        ...(nativeTool.user_location.timezone != null ? { timezone: nativeTool.user_location.timezone } : {}),
      }
    : undefined;

  return {
    mode: 'active',
    toolVersion: nativeTool.type,
    remainingUses: maxUses === undefined ? undefined : maxUses - replay.priorSearchUseCount,
    allowedDomains: normalizeNonEmptyDomainList(nativeTool.allowed_domains ?? undefined),
    blockedDomains: normalizeNonEmptyDomainList(nativeTool.blocked_domains ?? undefined),
    userLocation,
    requestSearchResultOwnership,
  };
};

export const prepareAnthropicMessagesWebSearchShimRequest = (
  payload: AnthropicMessagesPayload<TextValue>,
) => {
  const validated = validateNativeWebSearchToolDefinitions(payload);
  if (validated.type !== 'ok') return validated;

  const replay = prepareAnthropicMessagesWebSearchReplay(payload.messages);
  const state = buildAnthropicMessagesWebSearchShimState(validated.nativeTool, replay, payload.tool_choice, validated.maxUses);
  if (state.mode === 'inactive') return { type: 'ok' as const, payload, state };

  return {
    type: 'ok' as const,
    payload: {
      ...payload,
      ...(payload.tools
        ? {
            tools: validated.nativeTool
              ? payload.tools.map(tool =>
                  (isNativeWebSearchToolDefinition(tool) ? UPSTREAM_WEB_SEARCH_TOOL_DEFINITION : tool))
              : payload.tools,
          }
        : {}),
      messages: replay.messages,
    },
    state,
  };
};

const rewriteResponseCitationToNative = (
  citation: AnthropicMessagesTextCitation,
  state: AnthropicMessagesWebSearchShimState,
): AnthropicMessagesTextCitation => {
  if (state.mode === 'inactive' || citation.type !== 'search_result_location') return citation;
  const searchResultIndex = readSafeJsonInteger(citation.search_result_index);
  const startBlockIndex = readSafeJsonInteger(citation.start_block_index);
  const endBlockIndex = readSafeJsonInteger(citation.end_block_index);
  if (
    searchResultIndex === undefined
    || startBlockIndex === undefined
    || endBlockIndex === undefined
    || state.requestSearchResultOwnership[searchResultIndex] !== 'owned'
  ) return citation;
  return {
    cited_text: '',
    type: 'web_search_result_location',
    url: citation.source,
    title: citation.title,
    encrypted_index: encodeWebSearchCitationPayload({
      search_result_index: searchResultIndex,
      start_block_index: startBlockIndex,
      end_block_index: endBlockIndex,
    }),
    ...(citation.cited_text ? { cited_text: citation.cited_text } : {}),
  };
};

const buildNativeWebSearchResultBlockFromBackendResult = (
  result: WebSearchBackendResult,
  toolUseId: string,
): Extract<AnthropicMessagesAssistantContentBlock, { type: 'web_search_tool_result' }> => {
  if (result.type === 'error') {
    return buildNativeWebSearchErrorResultBlock(toolUseId, result.errorCode);
  }
  return {
    type: 'web_search_tool_result',
    tool_use_id: toNativeServerToolUseId(toolUseId),
    content: result.results.map(buildNativeWebSearchResultBlock),
    caller: { type: 'direct' },
  };
};

type ActiveBlock =
  | { readonly kind: 'excluded' }
  | { readonly kind: 'passthrough'; readonly downstreamIndex: number }
  | { readonly kind: 'text'; readonly downstreamIndex: number }
  | {
    readonly kind: 'web-search-tool-use';
    readonly upstreamToolUseId: string;
    readonly serverToolUseIndex: number;
    readonly resultIndex: number;
    readonly inputJson: string;
  };

interface ShimStreamingState {
  downstreamIndexOffset: number;
  executedSearchCount: number;
  interceptedSearches: number;
  excludedSearches: number;
  emittedAnswerBlock: boolean;
  hasRemainingClientToolUse: boolean;
}

const rewriteContentBlockStartCitations = (
  event: Extract<AnthropicMessagesStreamEventEx, { type: 'content_block_start' }>,
  state: AnthropicMessagesWebSearchShimState,
): Extract<AnthropicMessagesStreamEventEx, { type: 'content_block_start' }> => {
  if (event.content_block.type !== 'text' || !event.content_block.citations?.length) return event;
  return {
    ...event,
    content_block: {
      ...event.content_block,
      citations: event.content_block.citations.map(citation => rewriteResponseCitationToNative(citation, state)),
    },
  };
};

const rewriteContentBlockDeltaCitations = (
  event: Extract<AnthropicMessagesStreamEventEx, { type: 'content_block_delta' }>,
  state: AnthropicMessagesWebSearchShimState,
): Extract<AnthropicMessagesStreamEventEx, { type: 'content_block_delta' }> => {
  if (event.delta.type === 'citations_delta') {
    return {
      ...event,
      delta: {
        type: 'citations_delta',
        citation: rewriteResponseCitationToNative(event.delta.citation, state),
      },
    };
  }
  return event;
};

const runWebSearchStopHandler = async function* (
  block: Extract<ActiveBlock, { kind: 'web-search-tool-use' }>,
  shimState: ShimStreamingState,
  state: Extract<AnthropicMessagesWebSearchShimState, { mode: 'active' }>,
  backend: ActiveAnthropicMessagesWebSearchBackend,
): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, OperationStreamError>> {
  const parsedInput = (() => {
    if (block.inputJson === '') return null;
    try {
      const parsed = parseJSONWithRawNumbers(block.inputJson);
      return isJsonObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  })();

  const query = parsedInput ? (typeof parsedInput.query === 'string' ? parsedInput.query.trim() : null) : null;
  shimState.interceptedSearches += 1;

  yield ok({
    type: 'content_block_start',
    index: block.serverToolUseIndex,
    content_block: buildNativeWebSearchServerToolUseBlock(block.upstreamToolUseId, query ?? ''),
  });
  yield ok({ type: 'content_block_stop', index: block.serverToolUseIndex });

  const resultBlock = await (async () => {
    // Replay counts every emitted server_tool_use, including invalid input.
    // Only calls that reach the backend contribute to search usage.
    // https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool
    if (state.remainingUses !== undefined && shimState.interceptedSearches > state.remainingUses) {
      return buildNativeWebSearchErrorResultBlock(block.upstreamToolUseId, 'max_uses_exceeded');
    }
    if (!query || query.length === 0) {
      return buildNativeWebSearchErrorResultBlock(block.upstreamToolUseId, 'invalid_tool_input');
    }
    if (query.length > MAX_QUERY_LENGTH) {
      return buildNativeWebSearchErrorResultBlock(block.upstreamToolUseId, 'query_too_long');
    }

    shimState.executedSearchCount += 1;

    try {
      const request: WebSearchBackendRequest = {
        query,
        ...(state.allowedDomains !== undefined ? { allowedDomains: state.allowedDomains } : {}),
        ...(state.blockedDomains !== undefined ? { blockedDomains: state.blockedDomains } : {}),
        ...(state.userLocation !== undefined ? { userLocation: state.userLocation } : {}),
      };
      const backendResult = await backend.search({
        backend: backend.impl,
        backendName: backend.backendName,
        keyId: backend.apiKeyId,
        request,
      });
      return buildNativeWebSearchResultBlockFromBackendResult(backendResult, block.upstreamToolUseId);
    } catch {
      return buildNativeWebSearchErrorResultBlock(block.upstreamToolUseId, 'unavailable');
    }
  })();

  yield ok({
    type: 'content_block_start',
    index: block.resultIndex,
    content_block: {
      type: 'web_search_tool_result',
      tool_use_id: resultBlock.tool_use_id,
      content: resultBlock.content,
    },
  });
  yield ok({ type: 'content_block_stop', index: block.resultIndex });

  shimState.downstreamIndexOffset += 1;
};

export const rewriteAnthropicMessagesWebSearchStreamToNative = <S>(
  scope: StageScope<S>,
  source: Stream<AnthropicMessagesStreamEventEx, OperationStreamError>,
  state: Exclude<AnthropicMessagesWebSearchShimState, { mode: 'inactive' }>,
  backend?: ActiveAnthropicMessagesWebSearchBackend,
): Stream<AnthropicMessagesStreamEventEx, OperationStreamError> => {
  if (state.mode === 'active' && backend === undefined) {
    throw new Error('Active messages web-search rewrite requires a search backend.');
  }

  return createStream(scope, producer => (async function* (): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, OperationStreamError>> {
    const reader = producer.open(source);
    const shimState: ShimStreamingState = {
      downstreamIndexOffset: 0,
      executedSearchCount: 0,
      interceptedSearches: 0,
      excludedSearches: 0,
      emittedAnswerBlock: false,
      hasRemainingClientToolUse: false,
    };

    const activeBlocks = new Map<number, ActiveBlock>();
    let activeWebSearchIndex: number | undefined;
    let deferredEvents: AnthropicMessagesStreamEventEx[] = [];
    let terminated = false;

    const processEvent = async function* (
      event: AnthropicMessagesStreamEventEx,
    ): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, OperationStreamError>> {
      if (activeWebSearchIndex !== undefined) {
        const belongsToSearch = (event.type === 'content_block_delta' || event.type === 'content_block_stop')
          && readSafeJsonInteger(event.index) === activeWebSearchIndex;
        if (!belongsToSearch && event.type !== 'error' && event.type !== 'ping') {
          deferredEvents.push(event);
          return;
        }
      }

      if (event.type === 'content_block_start') {
        const eventIndex = requireNonNegativeSafeJsonInteger(event.index, 'Anthropic content_block_start index');
        if (activeBlocks.has(eventIndex)) {
          throw new Error(`upstream Anthropic Messages SSE opened content block ${eventIndex} twice.`);
        }
        const downstreamBase = eventIndex + shimState.downstreamIndexOffset;

        if (state.mode !== 'replay_only' && event.content_block.type === 'tool_use' && event.content_block.name === WEB_SEARCH_TOOL_NAME) {
          if (state.mode === 'excluded') {
            activeBlocks.set(eventIndex, { kind: 'excluded' });
            shimState.excludedSearches += 1;
            shimState.downstreamIndexOffset -= 1;
            return;
          }
          activeBlocks.set(eventIndex, {
            kind: 'web-search-tool-use',
            upstreamToolUseId: event.content_block.id,
            serverToolUseIndex: downstreamBase,
            resultIndex: downstreamBase + 1,
            inputJson: '',
          });
          activeWebSearchIndex = eventIndex;
          return;
        }

        if (event.content_block.type !== 'thinking' && event.content_block.type !== 'redacted_thinking') {
          shimState.emittedAnswerBlock = true;
        }

        if (event.content_block.type === 'text') {
          activeBlocks.set(eventIndex, { kind: 'text', downstreamIndex: downstreamBase });
          yield ok({ ...rewriteContentBlockStartCitations(event, state), index: downstreamBase });
          return;
        }

        if (event.content_block.type === 'tool_use') {
          shimState.hasRemainingClientToolUse = true;
        }

        activeBlocks.set(eventIndex, { kind: 'passthrough', downstreamIndex: downstreamBase });
        yield ok({ ...event, index: downstreamBase });
        return;
      }

      if (event.type === 'content_block_delta') {
        const eventIndex = requireNonNegativeSafeJsonInteger(event.index, 'Anthropic content_block_delta index');
        const activeBlock = activeBlocks.get(eventIndex);
        if (activeBlock === undefined) {
          throw new Error(`upstream Anthropic Messages SSE emitted content_block_delta for unopened block ${eventIndex}.`);
        }

        if (activeBlock.kind === 'excluded') return;
        if (activeBlock.kind === 'web-search-tool-use') {
          if (event.delta.type === 'input_json_delta') {
            activeBlocks.set(eventIndex, {
              ...activeBlock,
              inputJson: activeBlock.inputJson + event.delta.partial_json,
            });
          }
          return;
        }

        if (activeBlock.kind === 'text') {
          yield ok({ ...rewriteContentBlockDeltaCitations(event, state), index: activeBlock.downstreamIndex });
          return;
        }

        yield ok({ ...event, index: activeBlock.downstreamIndex });
        return;
      }

      if (event.type === 'content_block_stop') {
        const eventIndex = requireNonNegativeSafeJsonInteger(event.index, 'Anthropic content_block_stop index');
        const activeBlock = activeBlocks.get(eventIndex);
        if (activeBlock === undefined) {
          throw new Error(`upstream Anthropic Messages SSE emitted content_block_stop for unopened block ${eventIndex}.`);
        }

        if (activeBlock.kind === 'excluded') {
          activeBlocks.delete(eventIndex);
          return;
        }
        if (activeBlock.kind === 'web-search-tool-use') {
          if (state.mode !== 'active') {
            throw new Error('web-search shim entered intercept path without active state.');
          }
          yield* runWebSearchStopHandler(activeBlock, shimState, state, backend!);
          activeBlocks.delete(eventIndex);
          activeWebSearchIndex = undefined;
          const resume = deferredEvents;
          deferredEvents = [];
          for (const deferred of resume) {
            yield* processEvent(deferred);
            if (terminated) return;
          }
          return;
        }

        yield ok({ type: 'content_block_stop', index: activeBlock.downstreamIndex });
        activeBlocks.delete(eventIndex);
        return;
      }

      if (event.type === 'message_delta') {
        const interceptedAny = shimState.interceptedSearches > 0;
        if (!interceptedAny && shimState.excludedSearches > 0 && !shimState.emittedAnswerBlock) {
          terminated = true;
          yield ok({
            type: 'error',
            error: {
              type: 'api_error',
              message: 'Upstream model only invoked disallowed web_search tool calls and produced no answer.',
            },
          });
          return;
        }
        const baseUsage = event.usage ?? EMPTY_MESSAGES_USAGE_DELTA;
        const newUsage = shimState.executedSearchCount > 0
          ? {
              ...baseUsage,
              server_tool_use: {
                web_search_requests: shimState.executedSearchCount,
                web_fetch_requests: baseUsage.server_tool_use?.web_fetch_requests ?? 0,
              },
            }
          : baseUsage;

        yield ok({
          type: 'message_delta',
          delta: interceptedAny
            ? { ...event.delta, stop_reason: shimState.hasRemainingClientToolUse ? 'tool_use' : 'pause_turn' }
            : state.mode === 'excluded' && event.delta.stop_reason === 'tool_use' && !shimState.hasRemainingClientToolUse
              ? { ...event.delta, stop_reason: 'end_turn' }
              : event.delta,
          usage: newUsage,
        });
        return;
      }

      if (event.type === 'error') {
        deferredEvents = [];
        terminated = true;
        yield ok(event);
        return;
      }

      yield ok(event);
    };

    try {
      for await (const item of reader) {
        if (!item.ok) {
          deferredEvents = [];
          if (!terminated) yield item;
          return;
        }
        if (terminated) continue;
        yield* processEvent(item.value);
      }
      if (producer.signal.aborted) return;
      if (!terminated && (activeWebSearchIndex !== undefined || deferredEvents.length > 0)) {
        throw new Error('intercepted web search ended before its content block closed.');
      }
    } finally {
      reader.discard();
    }
  })(), { moveResources: [source] });
};

export const buildWebSearchInvalidRequestError = (
  message: string,
): Err<OperationError<AnthropicErrorBodyEx>> =>
  protocolError(400, {
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message,
    },
  });

export const shouldRunWebSearchShim = (
  targetApi: string,
  options: UpstreamOptionValues,
): boolean => targetApi !== 'anthropicMessages' || options.anthropicMessagesWebSearch === 'shim';
