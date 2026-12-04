import { decodeBase64UrlJson, encodeBase64UrlJson } from '../../../../../shared/base64url-json.ts';
import type { LocalWebSearchService } from '../../../../tools/web-search/service.ts';
import type {
  WebSearchBackend,
  WebSearchBackendName,
  WebSearchBackendRequest,
  WebSearchBackendResult,
} from '../../../../tools/web-search/types.ts';
import { chatTargetPicker } from '../../common/index.ts';
import {
  anthropicMessagesFacts,
  internalAnthropicMessagesErrorPayload,
} from '../encode-http.ts';
import {
  ok,
  required,
  type ManagedStream,
  type Result,
} from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_WEB_SEARCH_ERROR_CODES,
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
import { isJsonObject } from '@floway-dev/protocols/common';
import {
  hasFlag,
  jsonProtocolError,
  toInternalDebugError,
  type FlagId,
  type ProtocolError,
  type StreamWrapperScope,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

export const anthropicMessagesGenerateTarget = chatTargetPicker([
  'anthropicMessages',
  'openaiResponses',
  'openaiChatCompletions',
  'geminiGenerateContent',
]);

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

interface ReplayAwareAnthropicMessagesWebSearchShimState {
  priorSearchUseCount: number;
  requestSearchResultOwnership: SearchResultOwnership[];
}

export interface ActiveAnthropicMessagesWebSearchBackend {
  readonly backendName: WebSearchBackendName;
  readonly impl: WebSearchBackend;
  readonly apiKeyId: string;
  readonly search: LocalWebSearchService['search'];
}

export type AnthropicMessagesWebSearchShimState =
  | {
    readonly mode: 'inactive';
  }
  | ({
    readonly mode: 'replay_only';
  } & ReplayAwareAnthropicMessagesWebSearchShimState)
  | ({
    readonly mode: 'active';
    readonly toolVersion: AnthropicMessagesNativeWebSearchTool['type'];
    readonly maxUses: number | undefined;
    readonly allowedDomains: string[] | undefined;
    readonly blockedDomains: string[] | undefined;
    readonly userLocation: WebSearchBackendRequest['userLocation'];
  } & ReplayAwareAnthropicMessagesWebSearchShimState);

export type PrepareAnthropicMessagesWebSearchShimRequestResult =
  | {
    readonly type: 'ok';
    readonly payload: AnthropicMessagesPayload;
    readonly state: AnthropicMessagesWebSearchShimState;
  }
  | {
    readonly type: 'invalid-request';
    readonly message: string;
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

const normalizeNonEmptyDomainList = (domains?: string[]): string[] | undefined => {
  const normalized = domains?.map(domain => domain.trim()).filter(domain => domain.length > 0);
  return normalized && normalized.length > 0 ? [...new Set(normalized)] : undefined;
};

const hasExactKeys = (value: Record<string, unknown>, keys: string[]): boolean => {
  const actualKeys = Object.keys(value);
  return actualKeys.length === keys.length && actualKeys.every(key => keys.includes(key));
};

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

const isShimWebSearchResultPayload = (value: unknown): value is ShimWebSearchResultPayload => {
  if (!isJsonObject(value) || !hasExactKeys(value, ['content'])) return false;
  const content = value.content;
  return Array.isArray(content) && content.every(
    block => isJsonObject(block) && block.type === 'text' && typeof block.text === 'string',
  );
};

const isShimWebSearchCitationPayload = (value: unknown): value is ShimWebSearchCitationPayload => {
  if (!isJsonObject(value) || !hasExactKeys(value, ['search_result_index', 'start_block_index', 'end_block_index'])) {
    return false;
  }
  return isNonNegativeInteger(value.search_result_index)
    && isNonNegativeInteger(value.start_block_index)
    && isNonNegativeInteger(value.end_block_index)
    && value.end_block_index >= value.start_block_index;
};

export const encodeWebSearchResultPayload = (payload: ShimWebSearchResultPayload): string =>
  encodeBase64UrlJson(payload);

export const decodeWebSearchResultPayload = (value: string): ShimWebSearchResultPayload | null => {
  const decoded = decodeBase64UrlJson(value);
  return isShimWebSearchResultPayload(decoded) ? decoded : null;
};

export const encodeWebSearchCitationPayload = (payload: ShimWebSearchCitationPayload): string =>
  encodeBase64UrlJson(payload);

export const decodeWebSearchCitationPayload = (value: string): ShimWebSearchCitationPayload | null => {
  const decoded = decodeBase64UrlJson(value);
  return isShimWebSearchCitationPayload(decoded) ? decoded : null;
};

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
  content: readonly AnthropicMessagesAssistantInputContentBlock[],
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

const messageHasOwnedReplayMarkers = (message: AnthropicMessagesMessage): boolean => {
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
  content: string | readonly AnthropicMessagesUserContentBlock[],
): SearchResultOwnership[] => {
  if (typeof content === 'string') return [];
  return content.flatMap(block => {
    if (block.type !== 'tool_result' || !Array.isArray(block.content)) return [];
    return block.content.flatMap(contentBlock => (contentBlock.type === 'search_result' ? ['foreign' as const] : []));
  });
};

interface PreparedAnthropicMessagesWebSearchReplay {
  readonly hasOwnedReplay: boolean;
  readonly messages: AnthropicMessagesMessage[];
  readonly priorSearchUseCount: number;
  readonly requestSearchResultOwnership: SearchResultOwnership[];
}

const prepareAnthropicMessagesWebSearchReplay = (
  messages: readonly AnthropicMessagesMessage[],
): PreparedAnthropicMessagesWebSearchReplay => {
  const hasOwnedReplay = messages.some(messageHasOwnedReplayMarkers);
  const rewrittenMessages: AnthropicMessagesMessage[] = [];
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
      const foreignSearchResultOwnership = collectForeignSearchResultOwnership(message.content);
      if (
        pendingOwnedReplayToolResults.length > 0
        && Array.isArray(message.content)
        && message.content.some(block => block.type === 'tool_result')
      ) {
        const toolResults = pendingOwnedReplayToolResults.map(({ upstreamToolResult }) => upstreamToolResult);
        rewrittenMessages.push({
          role: 'user',
          content: [...toolResults, ...message.content],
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
    for (const ownedReplayResult of ownedReplayResultsByServerToolUseId.values()) {
      priorSearchUseCount += 1;
      pendingOwnedReplayToolResults.push(ownedReplayResult);
    }

    const rewrittenContent = message.content.flatMap((block): AnthropicMessagesAssistantInputContentBlock[] => {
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
  payload: AnthropicMessagesPayload,
): { readonly type: 'ok'; readonly nativeTool?: AnthropicMessagesNativeWebSearchTool }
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
  const nativeTool = entry?.tool;
  if (nativeTool?.name !== undefined && nativeTool.name !== WEB_SEARCH_TOOL_NAME) {
    return {
      type: 'invalid-request',
      message: `tools.${entry!.index}.${nativeTool.type}.name: Input should be '${WEB_SEARCH_TOOL_NAME}'`,
    };
  }

  if (
    nativeTool !== undefined
    && (payload.tools ?? []).some(
      tool => !isNativeWebSearchToolDefinition(tool) && 'name' in tool && tool.name === WEB_SEARCH_TOOL_NAME,
    )
  ) {
    return {
      type: 'invalid-request',
      message: `Native web search tool name collides with another client tool: ${WEB_SEARCH_TOOL_NAME}.`,
    };
  }

  return nativeTool === undefined ? { type: 'ok' } : { type: 'ok', nativeTool };
};

const buildAnthropicMessagesWebSearchShimState = (
  nativeTool: AnthropicMessagesNativeWebSearchTool | undefined,
  replay: PreparedAnthropicMessagesWebSearchReplay,
): AnthropicMessagesWebSearchShimState => {
  if (nativeTool === undefined && !replay.hasOwnedReplay) return { mode: 'inactive' };
  if (nativeTool === undefined) {
    return {
      mode: 'replay_only',
      priorSearchUseCount: replay.priorSearchUseCount,
      requestSearchResultOwnership: replay.requestSearchResultOwnership,
    };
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
    maxUses: nativeTool.max_uses ?? undefined,
    allowedDomains: normalizeNonEmptyDomainList(nativeTool.allowed_domains ?? undefined),
    blockedDomains: normalizeNonEmptyDomainList(nativeTool.blocked_domains ?? undefined),
    userLocation,
    priorSearchUseCount: replay.priorSearchUseCount,
    requestSearchResultOwnership: replay.requestSearchResultOwnership,
  };
};

export const prepareAnthropicMessagesWebSearchShimRequest = (
  payload: AnthropicMessagesPayload,
): PrepareAnthropicMessagesWebSearchShimRequestResult => {
  const validated = validateNativeWebSearchToolDefinitions(payload);
  if (validated.type !== 'ok') return validated;

  const replay = prepareAnthropicMessagesWebSearchReplay(payload.messages);
  const state = buildAnthropicMessagesWebSearchShimState(validated.nativeTool, replay);
  if (state.mode === 'inactive') return { type: 'ok', payload, state };

  return {
    type: 'ok',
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
  if (state.requestSearchResultOwnership[citation.search_result_index] !== 'owned') return citation;
  return {
    cited_text: '',
    type: 'web_search_result_location',
    url: citation.source,
    title: citation.title,
    encrypted_index: encodeWebSearchCitationPayload({
      search_result_index: citation.search_result_index,
      start_block_index: citation.start_block_index,
      end_block_index: citation.end_block_index,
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
  currentSearchUseCount: number;
  executedSearchCount: number;
  interceptedSearches: number;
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
): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>> {
  const parsedInput = (() => {
    if (block.inputJson === '') return null;
    try {
      const parsed = JSON.parse(block.inputJson) as unknown;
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
    if (state.maxUses !== undefined && shimState.currentSearchUseCount >= state.maxUses) {
      return buildNativeWebSearchErrorResultBlock(block.upstreamToolUseId, 'max_uses_exceeded');
    }
    if (!query || query.length === 0) {
      return buildNativeWebSearchErrorResultBlock(block.upstreamToolUseId, 'invalid_tool_input');
    }
    if (query.length > MAX_QUERY_LENGTH) {
      return buildNativeWebSearchErrorResultBlock(block.upstreamToolUseId, 'query_too_long');
    }

    shimState.executedSearchCount += 1;
    shimState.currentSearchUseCount += 1;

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

export const rewriteAnthropicMessagesWebSearchStreamToNative = (
  scope: StreamWrapperScope,
  source: ManagedStream<AnthropicMessagesStreamEventEx, UpstreamStreamError>,
  state: Exclude<AnthropicMessagesWebSearchShimState, { mode: 'inactive' }>,
  backend?: ActiveAnthropicMessagesWebSearchBackend,
): ManagedStream<AnthropicMessagesStreamEventEx, UpstreamStreamError> => {
  if (state.mode === 'active' && backend === undefined) {
    throw new Error('Active messages web-search rewrite requires a search backend.');
  }

  return scope.wrapStream(source, cursor => (async function* (): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>> {
    const shimState: ShimStreamingState = {
      downstreamIndexOffset: 0,
      currentSearchUseCount: state.priorSearchUseCount,
      executedSearchCount: 0,
      interceptedSearches: 0,
      hasRemainingClientToolUse: false,
    };

    const activeBlocks = new Map<number, ActiveBlock>();
    let activeWebSearchIndex: number | undefined;
    let deferredEvents: AnthropicMessagesStreamEventEx[] = [];
    let terminated = false;

    const processEvent = async function* (
      event: AnthropicMessagesStreamEventEx,
    ): AsyncGenerator<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>> {
      if (activeWebSearchIndex !== undefined) {
        const belongsToSearch = (event.type === 'content_block_delta' || event.type === 'content_block_stop')
          && event.index === activeWebSearchIndex;
        if (!belongsToSearch && event.type !== 'error' && event.type !== 'ping') {
          deferredEvents.push(event);
          return;
        }
      }

      if (event.type === 'content_block_start') {
        if (activeBlocks.has(event.index)) {
          throw new Error(`upstream Anthropic Messages SSE opened content block ${event.index} twice.`);
        }
        const downstreamBase = event.index + shimState.downstreamIndexOffset;

        if (state.mode === 'active' && event.content_block.type === 'tool_use' && event.content_block.name === WEB_SEARCH_TOOL_NAME) {
          activeBlocks.set(event.index, {
            kind: 'web-search-tool-use',
            upstreamToolUseId: event.content_block.id,
            serverToolUseIndex: downstreamBase,
            resultIndex: downstreamBase + 1,
            inputJson: '',
          });
          activeWebSearchIndex = event.index;
          return;
        }

        if (event.content_block.type === 'text') {
          activeBlocks.set(event.index, { kind: 'text', downstreamIndex: downstreamBase });
          yield ok({ ...rewriteContentBlockStartCitations(event, state), index: downstreamBase });
          return;
        }

        if (event.content_block.type === 'tool_use') {
          shimState.hasRemainingClientToolUse = true;
        }

        activeBlocks.set(event.index, { kind: 'passthrough', downstreamIndex: downstreamBase });
        yield ok({ ...event, index: downstreamBase });
        return;
      }

      if (event.type === 'content_block_delta') {
        const activeBlock = activeBlocks.get(event.index);
        if (activeBlock === undefined) {
          throw new Error(`upstream Anthropic Messages SSE emitted content_block_delta for unopened block ${event.index}.`);
        }

        if (activeBlock.kind === 'web-search-tool-use') {
          if (event.delta.type === 'input_json_delta') {
            activeBlocks.set(event.index, {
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
        const activeBlock = activeBlocks.get(event.index);
        if (activeBlock === undefined) {
          throw new Error(`upstream Anthropic Messages SSE emitted content_block_stop for unopened block ${event.index}.`);
        }

        if (activeBlock.kind === 'web-search-tool-use') {
          if (state.mode !== 'active') {
            throw new Error('web-search shim entered intercept path without active state.');
          }
          yield* runWebSearchStopHandler(activeBlock, shimState, state, backend!);
          activeBlocks.delete(event.index);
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
        activeBlocks.delete(event.index);
        return;
      }

      if (event.type === 'message_delta') {
        const interceptedAny = shimState.interceptedSearches > 0;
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
      for await (const item of cursor) {
        if (!item.ok) {
          deferredEvents = [];
          if (!terminated) yield item;
          while (!(await cursor.next()).done) {
            // Drain to native EOF so egress metering/performance settle cleanly.
          }
          return;
        }
        if (terminated) continue;
        yield* processEvent(item.value);
      }
      if (!terminated && (activeWebSearchIndex !== undefined || deferredEvents.length > 0)) {
        throw new Error('intercepted web search ended before its content block closed.');
      }
    } finally {
      cursor.discard();
    }
  })());
};

export const buildWebSearchInvalidRequestError = (message: string): ProtocolError =>
  jsonProtocolError(
    400,
    {
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message,
      },
    },
    'local',
  );

export const shouldRunWebSearchShim = (
  targetApi: string,
  flags: readonly FlagId[],
): boolean => targetApi !== 'anthropicMessages' || hasFlag(flags, 'anthropic-messages-web-search-shim');

// Rewrites native Anthropic `web_search_*` tools into ordinary client tool
// calls when the selected target cannot execute Anthropic server tools (or
// when opted in via `anthropic-messages-web-search-shim`), executes local web
// search via `scope.services.localWebSearch`, and rewrites the response stream
// back into Anthropic's native `server_tool_use` / `web_search_tool_result`
// shape.
export const anthropicMessagesWebSearchShimStage = anthropicMessagesFacts.defineStage({
  name: 'anthropic-messages:web-search-shim',
  through: {
    request: {
      needs: {
        model: required,
        payload: required,
      },
      provides: {
        payload: required,
      },
    },
    response: {
      needs: { outcome: required },
      provides: { outcome: required },
    },
  },
  return: {
    http: required,
    outcome: required,
  },
  execute: async (facts, scope) => {
    const targetApi = anthropicMessagesGenerateTarget.pick(facts.model.endpoints);
    if (!shouldRunWebSearchShim(targetApi, facts.model.enabledFlags)) {
      return await scope.next(facts);
    }

    const prepared = prepareAnthropicMessagesWebSearchShimRequest(facts.payload.body);
    if (prepared.type === 'invalid-request') {
      return {
        http: null,
        outcome: { kind: 'error', error: buildWebSearchInvalidRequestError(prepared.message) },
      };
    }
    if (prepared.state.mode === 'inactive') {
      return await scope.next(facts);
    }

    let activeBackend: ActiveAnthropicMessagesWebSearchBackend | undefined;
    if (prepared.state.mode === 'active') {
      const configured = await scope.services.localWebSearch.resolveBackend();
      if (configured.type !== 'enabled') {
        const message = configured.type === 'disabled'
          ? 'Native Anthropic Messages web search requires an enabled search backend.'
          : `Native Anthropic Messages web search is missing the configured ${configured.backend} credential.`;
        return {
          http: null,
          outcome: {
            kind: 'error',
            error: jsonProtocolError(
              500,
              internalAnthropicMessagesErrorPayload(toInternalDebugError(new Error(message))),
              'local',
            ),
          },
        };
      }
      activeBackend = {
        backendName: configured.backend,
        impl: configured.impl,
        apiKeyId: scope.services.auth.apiKey.id,
        search: scope.services.localWebSearch.search,
      };
    }

    const answer = await scope.next({
      ...facts,
      payload: { ...facts.payload, body: prepared.payload },
    });
    if (answer.outcome.kind !== 'stream') return answer;

    const rewritten = rewriteAnthropicMessagesWebSearchStreamToNative(
      scope,
      answer.outcome.stream,
      prepared.state,
      activeBackend,
    );
    return {
      ...answer,
      outcome: { kind: 'stream', stream: rewritten },
    };
  },
});
