import { decodeBase64UrlJson, encodeBase64UrlJson } from '../../../../../shared/base64url-json.ts';
import type {
  WebSearchBackendRequest,
  WebSearchBackendResult,
} from '../../../common/lib/web-search-types.ts';
import {
  ANTHROPIC_MESSAGES_WEB_SEARCH_ERROR_CODES,
  type AnthropicMessagesAssistantContentBlock,
  type AnthropicMessagesAssistantInputContentBlock,
  type AnthropicMessagesClientTool,
  type AnthropicMessagesMessage,
  type AnthropicMessagesNativeWebSearchTool,
  type AnthropicMessagesPayload,
  type AnthropicMessagesSearchResultBlock,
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
import { finiteJsonNumberValue, isJsonObject } from '@floway-dev/protocols/common';

export const MAX_ANTHROPIC_WEB_SEARCH_QUERY_LENGTH = 1000;
export const ANTHROPIC_WEB_SEARCH_TOOL_NAME = 'web_search';

// https://github.com/vllm-project/vllm/blob/v0.29.1rc0/vllm/entrypoints/anthropic/protocol.py#L213-L231
export const EMPTY_MESSAGES_USAGE_DELTA: AnthropicMessagesUsageDelta = {
  input_tokens: null,
  output_tokens: 0,
  cache_creation_input_tokens: null,
  cache_read_input_tokens: null,
  output_tokens_details: null,
  server_tool_use: null,
};

type SearchResultOwnership = 'owned' | 'foreign';

interface ShimWebSearchResultPayload {
  readonly content: Array<{ readonly type: 'text'; readonly text: string }>;
}

interface ShimWebSearchCitationPayload {
  readonly search_result_index: number;
  readonly start_block_index: number;
  readonly end_block_index: number;
}

interface OwnedReplayToolResult {
  readonly upstreamToolResult: AnthropicMessagesToolResultBlock;
  readonly searchResultOwnership: readonly SearchResultOwnership[];
}

interface ReplayAwareAnthropicMessagesWebSearchShimState {
  readonly priorSearchUseCount: number;
  readonly requestSearchResultOwnership: readonly SearchResultOwnership[];
}

export type AnthropicMessagesWebSearchShimState =
  | { readonly mode: 'inactive' }
  | ({ readonly mode: 'replay_only' } & ReplayAwareAnthropicMessagesWebSearchShimState)
  | ({
    readonly mode: 'active';
    readonly maxUses: number | undefined;
    readonly allowedDomains: readonly string[] | undefined;
    readonly blockedDomains: readonly string[] | undefined;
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

const UPSTREAM_WEB_SEARCH_TOOL_DEFINITION: AnthropicMessagesClientTool = {
  name: ANTHROPIC_WEB_SEARCH_TOOL_NAME,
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

const normalizeNonEmptyDomainList = (domains?: readonly string[]): string[] | undefined => {
  const normalized = domains?.map(domain => domain.trim()).filter(domain => domain.length > 0);
  return normalized && normalized.length > 0 ? [...new Set(normalized)] : undefined;
};

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actualKeys = Object.keys(value);
  return actualKeys.length === keys.length && actualKeys.every(key => keys.includes(key));
};

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

const isShimWebSearchResultPayload = (value: unknown): value is ShimWebSearchResultPayload => {
  if (!isJsonObject(value)) return false;
  if (!hasExactKeys(value, ['content'])) return false;
  const content = value.content;
  return Array.isArray(content) && content.every(
    block => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string',
  );
};

const isShimWebSearchCitationPayload = (value: unknown): value is ShimWebSearchCitationPayload => {
  if (!isJsonObject(value)) return false;
  if (!hasExactKeys(value, ['search_result_index', 'start_block_index', 'end_block_index'])) return false;
  return (
    isNonNegativeInteger(value.search_result_index)
    && isNonNegativeInteger(value.start_block_index)
    && isNonNegativeInteger(value.end_block_index)
    && value.end_block_index >= value.start_block_index
  );
};

const encodeWebSearchResultPayload = (payload: ShimWebSearchResultPayload): string =>
  encodeBase64UrlJson(payload);

const decodeWebSearchResultPayload = (value: string): ShimWebSearchResultPayload | null => {
  const decoded = decodeBase64UrlJson(value);
  return isShimWebSearchResultPayload(decoded) ? decoded : null;
};

const encodeWebSearchCitationPayload = (payload: ShimWebSearchCitationPayload): string =>
  encodeBase64UrlJson(payload);

const decodeWebSearchCitationPayload = (value: string): ShimWebSearchCitationPayload | null => {
  const decoded = decodeBase64UrlJson(value);
  return isShimWebSearchCitationPayload(decoded) ? decoded : null;
};

const isNativeWebSearchToolDefinition = (tool: AnthropicMessagesTool): tool is AnthropicMessagesNativeWebSearchTool =>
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
  decoded: ShimWebSearchResultPayload,
): AnthropicMessagesSearchResultBlock => ({
  type: 'search_result',
  source: result.url,
  title: result.title,
  content: decoded.content.map(block => ({ type: 'text' as const, text: block.text })),
  citations: { enabled: true },
});

export const buildNativeWebSearchErrorResultBlock = (
  toolUseId: string,
  errorCode: AnthropicMessagesWebSearchErrorCode,
): Extract<AnthropicMessagesAssistantContentBlock, { type: 'web_search_tool_result' }> => ({
  type: 'web_search_tool_result',
  tool_use_id: toNativeServerToolUseId(toolUseId),
  content: { type: 'web_search_tool_result_error', error_code: errorCode },
  caller: { type: 'direct' },
});

export const buildNativeWebSearchServerToolUseBlock = (
  toolUseId: string,
  query: string,
): Extract<AnthropicMessagesAssistantContentBlock, { type: 'server_tool_use' }> => ({
  caller: { type: 'direct' },
  type: 'server_tool_use',
  id: toNativeServerToolUseId(toolUseId),
  name: ANTHROPIC_WEB_SEARCH_TOOL_NAME,
  input: { query },
});

const buildNativeWebSearchResultBlock = (
  result: Extract<WebSearchBackendResult, { type: 'ok' }>['results'][number],
): AnthropicMessagesWebSearchResultBlock => ({
  type: 'web_search_result',
  url: result.source,
  title: result.title,
  encrypted_content: encodeWebSearchResultPayload({
    content: result.content.map(item => ({ type: 'text', text: item.text })),
  }),
  page_age: result.pageAge ?? null,
});

export const buildNativeWebSearchResultBlockFromBackendResult = (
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
  const pairedIds = new Set(
    content.flatMap(block => (block.type === 'server_tool_use' && block.name === ANTHROPIC_WEB_SEARCH_TOOL_NAME ? [block.id] : [])),
  );
  const owned = new Map<string, OwnedReplayToolResult>();
  for (const block of content) {
    if (block.type !== 'web_search_tool_result' || !pairedIds.has(block.tool_use_id)) continue;
    const decoded = decodeOwnedReplayToolResult(block);
    if (decoded !== null) owned.set(block.tool_use_id, decoded);
  }
  return owned;
};

const messageHasOwnedReplayMarkers = (message: AnthropicMessagesMessage): boolean => {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return false;
  return (
    collectOwnedReplayResultsByServerToolUseId(message.content).size > 0
    || message.content.some(block =>
      block.type === 'text'
      && (block.citations?.some(
        citation => citation.type === 'web_search_result_location' && decodeWebSearchCitationPayload(citation.encrypted_index) !== null,
      ) ?? false))
  );
};

const decodeOwnedReplayCitation = (citation: AnthropicMessagesTextCitationParam): AnthropicMessagesTextCitationParam => {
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

  const flushPendingOwnedReplayToolResults = () => {
    if (pendingOwnedReplayToolResults.length === 0) return;
    rewrittenMessages.push({
      role: 'user' as const,
      content: pendingOwnedReplayToolResults.map(({ upstreamToolResult }) => upstreamToolResult),
    });
    requestSearchResultOwnership.push(...pendingOwnedReplayToolResults.flatMap(({ searchResultOwnership }) => searchResultOwnership));
    pendingOwnedReplayToolResults = [];
  };

  for (const message of messages) {
    if (pendingOwnedReplayToolResults.length > 0 && message.role !== 'user') {
      flushPendingOwnedReplayToolResults();
    }

    if (message.role === 'user') {
      const foreignOwnership = collectForeignSearchResultOwnership(message.content);
      if (pendingOwnedReplayToolResults.length > 0 && Array.isArray(message.content) && message.content.some(block => block.type === 'tool_result')) {
        const toolResults = pendingOwnedReplayToolResults.map(({ upstreamToolResult }) => upstreamToolResult);
        rewrittenMessages.push({
          role: 'user',
          content: [
            ...toolResults,
            ...(typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content),
          ],
        });
        requestSearchResultOwnership.push(
          ...pendingOwnedReplayToolResults.flatMap(({ searchResultOwnership }) => searchResultOwnership),
          ...foreignOwnership,
        );
        pendingOwnedReplayToolResults = [];
        continue;
      }

      flushPendingOwnedReplayToolResults();
      rewrittenMessages.push(message);
      requestSearchResultOwnership.push(...foreignOwnership);
      continue;
    }

    if (!Array.isArray(message.content) || message.role === 'system') {
      rewrittenMessages.push(message);
      continue;
    }

    const ownedById = collectOwnedReplayResultsByServerToolUseId(message.content);
    for (const ownedResult of ownedById.values()) {
      priorSearchUseCount += 1;
      pendingOwnedReplayToolResults.push(ownedResult);
    }

    const rewrittenContent = message.content.flatMap((block): AnthropicMessagesAssistantInputContentBlock[] => {
      if (block.type === 'server_tool_use' && ownedById.has(block.id)) {
        return [{
          type: 'tool_use',
          id: toUpstreamToolUseId(block.id),
          name: block.name,
          input: block.input,
        }];
      }
      if (block.type === 'web_search_tool_result' && ownedById.has(block.tool_use_id)) {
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
): { readonly type: 'ok'; readonly nativeTool?: AnthropicMessagesNativeWebSearchTool } | { readonly type: 'invalid-request'; readonly message: string } => {
  const nativeToolEntries = (payload.tools ?? []).flatMap((tool, index) =>
    isNativeWebSearchToolDefinition(tool) ? [{ tool, index }] : []);

  if (nativeToolEntries.length > 1) {
    return {
      type: 'invalid-request',
      message: 'Only one native web search tool definition is supported per request.',
    };
  }

  const nativeTool = nativeToolEntries[0]?.tool;
  if (nativeTool?.name !== undefined && nativeTool.name !== ANTHROPIC_WEB_SEARCH_TOOL_NAME) {
    return {
      type: 'invalid-request',
      message: `tools.${nativeToolEntries[0]!.index}.${nativeTool.type}.name: Input should be '${ANTHROPIC_WEB_SEARCH_TOOL_NAME}'`,
    };
  }

  if (
    nativeTool
    && (payload.tools ?? []).some(
      tool => !isNativeWebSearchToolDefinition(tool) && 'name' in tool && tool.name === ANTHROPIC_WEB_SEARCH_TOOL_NAME,
    )
  ) {
    return {
      type: 'invalid-request',
      message: `Native web search tool name collides with another client tool: ${ANTHROPIC_WEB_SEARCH_TOOL_NAME}.`,
    };
  }

  return { type: 'ok', nativeTool };
};

const buildAnthropicMessagesWebSearchShimState = (
  nativeTool: AnthropicMessagesNativeWebSearchTool | undefined,
  replay: PreparedAnthropicMessagesWebSearchReplay,
): AnthropicMessagesWebSearchShimState => {
  if (!nativeTool && !replay.hasOwnedReplay) return { mode: 'inactive' };

  if (!nativeTool) {
    return {
      mode: 'replay_only',
      priorSearchUseCount: replay.priorSearchUseCount,
      requestSearchResultOwnership: replay.requestSearchResultOwnership,
    };
  }

  const maxUses = finiteJsonNumberValue(nativeTool.max_uses);
  return {
    mode: 'active',
    maxUses,
    allowedDomains: normalizeNonEmptyDomainList(nativeTool.allowed_domains ?? undefined),
    blockedDomains: normalizeNonEmptyDomainList(nativeTool.blocked_domains ?? undefined),
    userLocation: nativeTool.user_location
      ? {
          ...(nativeTool.user_location.city == null ? {} : { city: nativeTool.user_location.city }),
          ...(nativeTool.user_location.region == null ? {} : { region: nativeTool.user_location.region }),
          ...(nativeTool.user_location.country == null ? {} : { country: nativeTool.user_location.country }),
          ...(nativeTool.user_location.timezone == null ? {} : { timezone: nativeTool.user_location.timezone }),
        }
      : undefined,
    priorSearchUseCount: replay.priorSearchUseCount,
    requestSearchResultOwnership: replay.requestSearchResultOwnership,
  };
};

export const prepareAnthropicMessagesWebSearchShimRequest = (
  payload: AnthropicMessagesPayload,
): PrepareAnthropicMessagesWebSearchShimRequestResult => {
  const validatedNativeTools = validateNativeWebSearchToolDefinitions(payload);
  if (validatedNativeTools.type !== 'ok') return validatedNativeTools;

  const replay = prepareAnthropicMessagesWebSearchReplay(payload.messages);
  const state = buildAnthropicMessagesWebSearchShimState(validatedNativeTools.nativeTool, replay);
  if (state.mode === 'inactive') {
    return { type: 'ok', payload, state };
  }

  return {
    type: 'ok',
    payload: {
      ...payload,
      ...(payload.tools
        ? {
            tools: validatedNativeTools.nativeTool
              ? payload.tools.map(tool => (isNativeWebSearchToolDefinition(tool) ? UPSTREAM_WEB_SEARCH_TOOL_DEFINITION : tool))
              : payload.tools,
          }
        : {}),
      messages: replay.messages,
    },
    state,
  };
};

export const rewriteResponseCitationToNative = (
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
