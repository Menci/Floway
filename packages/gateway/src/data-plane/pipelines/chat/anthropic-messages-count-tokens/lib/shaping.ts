import { decodeBase64UrlJson } from '../../../../../shared/base64url-json.ts';
import type { HttpHeaders } from '@floway-dev/http';
import type {
  AnthropicMessagesAssistantInputContentBlock,
  AnthropicMessagesAssistantMessage,
  AnthropicMessagesClientTool,
  AnthropicMessagesCountTokensPayload,
  AnthropicMessagesMessage,
  AnthropicMessagesNativeWebSearchTool,
  AnthropicMessagesSearchResultBlock,
  AnthropicMessagesSystemMessage,
  AnthropicMessagesTextCitationParam,
  AnthropicMessagesTool,
  AnthropicMessagesToolResultBlock,
  AnthropicMessagesWebSearchResultBlock,
} from '@floway-dev/protocols/anthropic-messages';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { FlagId } from '@floway-dev/upstream';

const WEB_SEARCH_TOOL_NAME = 'web_search';

// Official Anthropic API exposes native web_search to the model with this
// description and query-only input schema, and requires the native tool name
// to be `web_search`.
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

interface ShimWebSearchResultPayload {
  content: Array<{ type: 'text'; text: string }>;
}

interface ShimWebSearchCitationPayload {
  search_result_index: number;
  start_block_index: number;
  end_block_index: number;
}

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actualKeys = Object.keys(value);
  return actualKeys.length === keys.length && actualKeys.every(key => keys.includes(key));
};

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

const decodeWebSearchResultPayload = (value: string): ShimWebSearchResultPayload | null => {
  const decoded = decodeBase64UrlJson(value);
  if (!isJsonObject(decoded) || !hasExactKeys(decoded, ['content'])) return null;
  const { content } = decoded;
  if (!Array.isArray(content)) return null;
  if (!content.every(block => isJsonObject(block) && block.type === 'text' && typeof block.text === 'string')) {
    return null;
  }
  return { content: content.map(block => ({ type: 'text' as const, text: String(block.text) })) };
};

const decodeWebSearchCitationPayload = (value: string): ShimWebSearchCitationPayload | null => {
  const decoded = decodeBase64UrlJson(value);
  if (
    !isJsonObject(decoded)
    || !hasExactKeys(decoded, ['search_result_index', 'start_block_index', 'end_block_index'])
  ) return null;
  if (
    !isNonNegativeInteger(decoded.search_result_index)
    || !isNonNegativeInteger(decoded.start_block_index)
    || !isNonNegativeInteger(decoded.end_block_index)
    || decoded.end_block_index < decoded.start_block_index
  ) return null;
  return {
    search_result_index: decoded.search_result_index,
    start_block_index: decoded.start_block_index,
    end_block_index: decoded.end_block_index,
  };
};

const isNativeWebSearchToolDefinition = (
  tool: AnthropicMessagesTool,
): tool is AnthropicMessagesNativeWebSearchTool =>
  tool.type === 'web_search_20250305' || tool.type === 'web_search_20260209';

const toUpstreamToolUseId = (toolUseId: string): string =>
  toolUseId.startsWith('srvtoolu_') ? `toolu_${toolUseId.slice('srvtoolu_'.length)}` : toolUseId;

const buildUpstreamSearchResultBlock = (
  result: Pick<AnthropicMessagesWebSearchResultBlock, 'url' | 'title'>,
  decoded: ShimWebSearchResultPayload,
): AnthropicMessagesSearchResultBlock => ({
  type: 'search_result',
  source: result.url,
  title: result.title,
  content: decoded.content,
  citations: { enabled: true },
});

const decodeOwnedReplayToolResult = (
  block: Extract<AnthropicMessagesAssistantInputContentBlock, { type: 'web_search_tool_result' }>,
): AnthropicMessagesToolResultBlock | null => {
  if (!Array.isArray(block.content)) return null;
  const decodedResults = block.content.map(result => ({
    result,
    payload: decodeWebSearchResultPayload(result.encrypted_content),
  }));
  if (decodedResults.some(entry => entry.payload === null)) return null;
  return {
    type: 'tool_result',
    tool_use_id: toUpstreamToolUseId(block.tool_use_id),
    content: decodedResults.map(({ result, payload }) => buildUpstreamSearchResultBlock(result, payload!)),
  };
};

const collectOwnedReplayResults = (
  content: readonly AnthropicMessagesAssistantInputContentBlock[],
): Map<string, AnthropicMessagesToolResultBlock> => {
  const pairedIds = new Set(
    content.flatMap(block => (block.type === 'server_tool_use' && block.name === WEB_SEARCH_TOOL_NAME ? [block.id] : [])),
  );
  const owned = new Map<string, AnthropicMessagesToolResultBlock>();
  for (const block of content) {
    if (block.type !== 'web_search_tool_result' || !pairedIds.has(block.tool_use_id)) continue;
    const decoded = decodeOwnedReplayToolResult(block);
    if (decoded !== null) owned.set(block.tool_use_id, decoded);
  }
  return owned;
};

const messageHasOwnedReplayMarkers = (message: AnthropicMessagesMessage): boolean => {
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return false;
  if (collectOwnedReplayResults(message.content).size > 0) return true;
  return message.content.some(block =>
    block.type === 'text'
    && block.citations?.some(
      citation => citation.type === 'web_search_result_location' && decodeWebSearchCitationPayload(citation.encrypted_index) !== null,
    ) === true);
};

const decodeOwnedReplayCitation = (citation: AnthropicMessagesTextCitationParam): AnthropicMessagesTextCitationParam => {
  if (citation.type !== 'web_search_result_location') return citation;
  const decoded = decodeWebSearchCitationPayload(citation.encrypted_index);
  if (decoded === null) return citation;
  return {
    cited_text: citation.cited_text ?? '',
    type: 'search_result_location',
    source: citation.url,
    title: citation.title,
    search_result_index: decoded.search_result_index,
    start_block_index: decoded.start_block_index,
    end_block_index: decoded.end_block_index,
  };
};

const rewriteWebSearchReplayMessages = (
  messages: readonly AnthropicMessagesMessage[],
): { readonly hasOwnedReplay: boolean; readonly messages: AnthropicMessagesMessage[] } => {
  const hasOwnedReplay = messages.some(messageHasOwnedReplayMarkers);
  if (!hasOwnedReplay) return { hasOwnedReplay: false, messages: [...messages] };

  const rewritten: AnthropicMessagesMessage[] = [];
  let pendingToolResults: AnthropicMessagesToolResultBlock[] = [];

  const flushPending = (): void => {
    if (pendingToolResults.length === 0) return;
    rewritten.push({ role: 'user', content: pendingToolResults });
    pendingToolResults = [];
  };

  for (const message of messages) {
    if (pendingToolResults.length > 0 && message.role !== 'user') flushPending();

    if (message.role === 'user') {
      if (pendingToolResults.length > 0 && Array.isArray(message.content) && message.content.some(block => block.type === 'tool_result')) {
        rewritten.push({ role: 'user', content: [...pendingToolResults, ...message.content] });
        pendingToolResults = [];
        continue;
      }
      flushPending();
      rewritten.push(message);
      continue;
    }

    if (message.role === 'system' || !Array.isArray(message.content)) {
      rewritten.push(message);
      continue;
    }

    const ownedById = collectOwnedReplayResults(message.content);
    for (const toolResult of ownedById.values()) pendingToolResults.push(toolResult);

    const content = message.content.flatMap<AnthropicMessagesAssistantInputContentBlock>(block => {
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
      if (block.type !== 'text' || !block.citations) return [block];
      return [{
        type: 'text',
        text: block.text,
        citations: block.citations.map(decodeOwnedReplayCitation),
      }];
    });

    rewritten.push({ role: 'assistant', content });
  }

  flushPending();
  return { hasOwnedReplay: true, messages: rewritten };
};

export type PrepareWebSearchShimResult =
  | { readonly type: 'ok'; readonly payload: AnthropicMessagesCountTokensPayload }
  | { readonly type: 'invalid-request'; readonly message: string };

export const prepareAnthropicMessagesWebSearchShimRequest = (
  payload: AnthropicMessagesCountTokensPayload,
): PrepareWebSearchShimResult => {
  const nativeToolEntries = (payload.tools ?? []).flatMap((tool, index) =>
    isNativeWebSearchToolDefinition(tool) ? [{ tool, index }] : []);

  if (nativeToolEntries.length > 1) {
    return {
      type: 'invalid-request',
      message: 'Only one native web search tool definition is supported per request.',
    };
  }

  const nativeTool = nativeToolEntries[0]?.tool;
  if (nativeTool?.name !== undefined && nativeTool.name !== WEB_SEARCH_TOOL_NAME) {
    return {
      type: 'invalid-request',
      message: `tools.${nativeToolEntries[0].index}.${nativeTool.type}.name: Input should be '${WEB_SEARCH_TOOL_NAME}'`,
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

  const replay = rewriteWebSearchReplayMessages(payload.messages);
  if (nativeTool === undefined && !replay.hasOwnedReplay) {
    return { type: 'ok', payload };
  }

  return {
    type: 'ok',
    payload: {
      ...payload,
      ...(payload.tools === undefined
        ? {}
        : {
            tools: nativeTool !== undefined
              ? payload.tools.map(tool => (isNativeWebSearchToolDefinition(tool) ? UPSTREAM_WEB_SEARCH_TOOL_DEFINITION : tool))
              : payload.tools,
          }),
      messages: replay.messages,
    },
  };
};

// Claude Code's rotating billing hash defeats prompt-cache reuse on standard API upstreams.
// https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers#what-the-credits-cover
const BILLING_HEADER_LINE_RE = /x-anthropic-billing-header[^\n]*/g;
const CCH_HASH_RE = /cch=[0-9a-f]{5,};?/gi;
// https://github.com/decolua/9router/issues/4739
const CLAUDE_CODE_BETA = 'claude-code-20250219';

const stripBillingText = (text: string): string =>
  text.replace(BILLING_HEADER_LINE_RE, '').replace(CCH_HASH_RE, '').trim();

export const stripAnthropicMessagesBillingAttribution = (
  payload: AnthropicMessagesCountTokensPayload,
  headers: HttpHeaders,
): { readonly payload: AnthropicMessagesCountTokensPayload; readonly headers: HttpHeaders } => {
  const nextHeaders = headers.flatMap(([name, value]): HttpHeaders => {
    if (name.toLowerCase() !== 'anthropic-beta' || typeof value !== 'string') return [[name, value]];
    const betas = value.split(',').map(beta => beta.trim()).filter(beta => beta !== CLAUDE_CODE_BETA && beta !== '');
    return betas.length === 0 ? [] : [[name, betas.join(',')]];
  });

  if (typeof payload.system === 'string') {
    const system = stripBillingText(payload.system);
    const { system: _system, ...rest } = payload;
    return {
      payload: system.length > 0 ? { ...rest, system } : rest,
      headers: nextHeaders,
    };
  }
  if (Array.isArray(payload.system)) {
    const system = payload.system
      .map(block => ({ ...block, text: stripBillingText(block.text) }))
      .filter(block => block.text.length > 0);
    const { system: _system, ...rest } = payload;
    return {
      payload: system.length > 0 ? { ...rest, system } : rest,
      headers: nextHeaders,
    };
  }
  return { payload, headers: nextHeaders };
};

export const disableAnthropicMessagesReasoningOnForcedToolChoice = (
  payload: AnthropicMessagesCountTokensPayload,
): AnthropicMessagesCountTokensPayload => {
  const choiceType = payload.tool_choice?.type;
  if (choiceType !== 'tool' && choiceType !== 'any') return payload;
  const { output_config: outputConfig, ...rest } = payload;
  const next: AnthropicMessagesCountTokensPayload = { ...rest, thinking: { type: 'disabled' } };
  if (outputConfig !== undefined) {
    const { effort: _effort, ...remaining } = outputConfig;
    if (Object.keys(remaining).length > 0) next.output_config = remaining;
  }
  return next;
};

export const normalizeAnthropicMessagesEmptyToolsToolChoice = (
  payload: AnthropicMessagesCountTokensPayload,
): AnthropicMessagesCountTokensPayload => {
  if (!Array.isArray(payload.tools) || payload.tools.length !== 0) return payload;
  return { ...payload, tool_choice: { type: 'none' } };
};

const SERVER_TOOL_RESULT_TYPES = new Set([
  'advisor_tool_result',
  'bash_code_execution_tool_result',
  'code_execution_tool_result',
  'text_editor_code_execution_tool_result',
  'tool_search_tool_result',
  'web_fetch_tool_result',
  'web_search_tool_result',
]);

const isDirectiveOnlySystemMessage = (message: AnthropicMessagesSystemMessage): boolean =>
  Array.isArray(message.content) && message.content.length === 0 && message.output_config != null;

const assistantEndsWithServerToolResult = (
  message: AnthropicMessagesMessage | undefined,
): message is AnthropicMessagesAssistantMessage => {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return false;
  const lastBlock = message.content.at(-1);
  return lastBlock !== undefined && SERVER_TOOL_RESULT_TYPES.has(lastBlock.type);
};

// https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages#limitations
const disallowedContentSystemMessageIndexes = (
  messages: readonly AnthropicMessagesMessage[],
): ReadonlySet<number> => {
  const invalid = new Set<number>();
  for (let start = 0; start < messages.length;) {
    if (messages[start]?.role !== 'system') {
      start += 1;
      continue;
    }
    let end = start + 1;
    while (messages[end]?.role === 'system') end += 1;
    const contentIndexes: number[] = [];
    for (let index = start; index < end; index += 1) {
      const candidate = messages[index];
      if (candidate?.role === 'system' && !isDirectiveOnlySystemMessage(candidate)) {
        contentIndexes.push(index);
      }
    }
    if (contentIndexes.length > 0) {
      const previous = messages[start - 1];
      const next = messages[end];
      const validPrevious = previous?.role === 'user' || assistantEndsWithServerToolResult(previous);
      const validNext = next === undefined || next.role === 'assistant';
      if (!validPrevious || !validNext) {
        for (const index of contentIndexes) invalid.add(index);
      }
    }
    start = end;
  }
  return invalid;
};

export const applyAnthropicMessagesRoleCompatibility = (
  payload: AnthropicMessagesCountTokensPayload,
  flags: readonly FlagId[],
): AnthropicMessagesCountTokensPayload => {
  const rewriteAll = flags.includes('rewrite-mid-conv-system-to-user');
  const rewriteDisallowed = flags.includes('rewrite-disallowed-mid-conv-system-to-user');
  if (!rewriteAll && !rewriteDisallowed) return payload;
  const disallowed = rewriteDisallowed ? disallowedContentSystemMessageIndexes(payload.messages) : new Set<number>();
  return {
    ...payload,
    messages: payload.messages.map((message, index) =>
      message.role === 'system' && (rewriteAll || disallowed.has(index))
        ? { role: 'user' as const, content: message.content }
        : message),
  };
};
