import type { ClaudeCodeMetadata } from './claude-metadata.ts';
import { CLAUDE_AGENT_USER_AGENT } from '../../../../auth.ts';
import { deleteHeader, setHeader, type HttpHeaders } from '@floway-dev/http';
import type {
  AnthropicMessagesAssistantMessage,
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesTextBlockParam,
  AnthropicMessagesUserMessage,
} from '@floway-dev/protocols/anthropic-messages';

// Constants ported verbatim from caozhiyuan/copilot-api for compact and
// auto-continue prompt classification.
// References:
// - https://github.com/caozhiyuan/copilot-api/blob/main/src/lib/compact.ts
// - https://github.com/caozhiyuan/copilot-api/blob/main/src/routes/messages/preprocess.ts
// - https://github.com/caozhiyuan/copilot-api/blob/main/src/lib/api-config.ts
const COMPACT_TEXT_ONLY_GUARD = 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.';
const COMPACT_SUMMARY_PROMPT_START = 'Your task is to create a detailed summary of the conversation so far';
const COMPACT_MESSAGE_SECTIONS = ['Pending Tasks:', 'Current Work:'] as const;
const COMPACT_SYSTEM_PROMPT_STARTS = [
  'You are a helpful AI assistant tasked with summarizing conversations',
  'You are an anchored context summarization assistant for coding sessions.',
] as const;

const COMPACT_AUTO_CONTINUE_PROMPT_STARTS = [
  'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.',
  'Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.',
  "The previous request exceeded the provider's size limit due to large media attachments. The conversation was compacted and media files were removed from context.",
] as const;

// `claude-opus-4-8` WAF returns 403 when a request carries the Claude-Code UA
// without `copilot-integration-id`. Keeping the default Copilot identity avoids
// that gate until upstream rolls out support.
// References:
// - https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/extension/chatSessions/claude/node/claudeLanguageModelServer.ts#L479-L516
// - https://github.com/caozhiyuan/copilot-api/blob/88840ed80000635902b90a35989b1e795d289fdf/src/services/copilot/create-messages.ts#L110-L116
const UPSTREAM_REJECTS_CLAUDE_AGENT_IDENTITY = new Set(['claude-opus-4-8']);

const ALLOWED_ANTHROPIC_BETAS = new Set([
  'interleaved-thinking-2025-05-14',
  'context-management-2025-06-27',
  'advanced-tool-use-2025-11-20',
]);
const INTERLEAVED_THINKING_BETA = 'interleaved-thinking-2025-05-14';
const CONTEXT_MANAGEMENT_BETA = 'context-management-2025-06-27';

export type CompactClass = 'compact-request' | 'auto-continue' | null;

const lastUserMessageText = (message: AnthropicMessagesMessage): string => {
  if (message.role !== 'user') return '';
  if (typeof message.content === 'string') return message.content;
  return message.content
    .filter((block): block is AnthropicMessagesTextBlockParam => block.type === 'text')
    .map(block => (block.text.startsWith('<system-reminder>') ? '' : block.text))
    .filter(text => text.length > 0)
    .join('\n\n');
};

const isCompactLastMessage = (message: AnthropicMessagesMessage | undefined): boolean => {
  if (!message) return false;
  const text = lastUserMessageText(message);
  if (!text) return false;
  return text.includes(COMPACT_TEXT_ONLY_GUARD)
    && text.includes(COMPACT_SUMMARY_PROMPT_START)
    && COMPACT_MESSAGE_SECTIONS.some(section => text.includes(section));
};

const isAutoContinueLastMessage = (message: AnthropicMessagesMessage | undefined): boolean => {
  if (!message) return false;
  const text = lastUserMessageText(message);
  if (!text) return false;
  return COMPACT_AUTO_CONTINUE_PROMPT_STARTS.some(prefix => text.startsWith(prefix));
};

const startsWithCompactSystemPrompt = (text: string): boolean =>
  COMPACT_SYSTEM_PROMPT_STARTS.some(prefix => text.startsWith(prefix));

const isCompactSystemPrompt = (system: string | readonly AnthropicMessagesTextBlockParam[] | undefined): boolean => {
  if (typeof system === 'string') return startsWithCompactSystemPrompt(system);
  if (Array.isArray(system)) return system.some(block => startsWithCompactSystemPrompt(block.text));
  return false;
};

export const classifyCompact = (
  payload: Pick<AnthropicMessagesPayload, 'messages' | 'system'>,
): CompactClass => {
  const last = payload.messages.at(-1);
  if (isCompactLastMessage(last)) return 'compact-request';
  if (isAutoContinueLastMessage(last)) return 'auto-continue';
  if (isCompactSystemPrompt(payload.system)) return 'compact-request';
  return null;
};

// https://github.com/caozhiyuan/copilot-api/blob/master/src/services/copilot/create-chat-completions.ts
export const deriveAnthropicInitiator = (messages: readonly AnthropicMessagesMessage[]): 'user' | 'agent' => {
  const lastMessage = messages.at(-1);
  if (lastMessage?.role !== 'user') return 'agent';
  if (!Array.isArray(lastMessage.content)) return 'user';
  return lastMessage.content.some(block => block.type !== 'tool_result') ? 'user' : 'agent';
};

const contentHasImage = (
  content: AnthropicMessagesUserMessage['content'] | AnthropicMessagesAssistantMessage['content'],
): boolean => {
  if (!Array.isArray(content)) return false;
  return content.some(block => {
    if (block.type === 'image') return true;
    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      return block.content.some(inner => inner.type === 'image');
    }
    return false;
  });
};

// https://github.com/caozhiyuan/copilot-api/commit/1f6b98924ae092db9b2010846c32e5cbf10817df
export const hasAnthropicImage = (messages: readonly AnthropicMessagesMessage[]): boolean =>
  messages.some(message => contentHasImage(message.content));

export const applyCompactHeaders = (headers: HttpHeaders, compactClass: CompactClass): HttpHeaders => {
  if (compactClass === 'compact-request') {
    return setHeader(setHeader(headers, 'x-initiator', 'agent'), 'x-interaction-type', 'conversation-compaction');
  }
  if (compactClass === 'auto-continue') {
    return setHeader(headers, 'x-initiator', 'agent');
  }
  return headers;
};

export const applyClaudeAgentHeaders = (
  headers: HttpHeaders,
  modelId: string,
  metadata: ClaudeCodeMetadata,
): HttpHeaders => {
  if (UPSTREAM_REJECTS_CLAUDE_AGENT_IDENTITY.has(modelId)) return headers;
  if (!metadata.safetyIdentifier || !metadata.sessionId) return headers;

  let next = setHeader(headers, 'x-interaction-type', 'messages-proxy');
  next = setHeader(next, 'openai-intent', 'messages-proxy');
  next = setHeader(next, 'user-agent', CLAUDE_AGENT_USER_AGENT);
  return deleteHeader(next, 'copilot-integration-id');
};

// Copilot rejects unknown beta values. Preserve the supported subset of the
// caller's Anthropic Messages beta intent, synthesize VS Code's thinking default
// only when the caller supplied no beta intent, and keep context_management paired
// with its required token.
// https://github.com/microsoft/vscode/blob/a234109a108ad2ca78b7d0883688b0a84e3fab42/extensions/copilot/src/platform/endpoint/node/chatEndpoint.ts#L262-L282
// https://github.com/microsoft/vscode/blob/a234109a108ad2ca78b7d0883688b0a84e3fab42/extensions/copilot/src/extension/chatSessions/claude/node/claudeLanguageModelServer.ts#L413-L427
export const normalizeAnthropicBeta = (
  anthropicBeta: readonly string[],
  body: AnthropicMessagesPayload,
): readonly string[] => {
  const callerSuppliedBeta = anthropicBeta.length > 0;
  const next = [...new Set(anthropicBeta.filter(beta => ALLOWED_ANTHROPIC_BETAS.has(beta)))];

  const isAdaptiveThinking = body.thinking?.type === 'adaptive';
  if (!callerSuppliedBeta && (body.thinking?.type === 'enabled' ? body.thinking.budget_tokens : undefined) && !isAdaptiveThinking) {
    next.push(INTERLEAVED_THINKING_BETA);
  }

  const extended = body as AnthropicMessagesPayload & { readonly context_management?: unknown };
  if (extended.context_management !== undefined && !next.includes(CONTEXT_MANAGEMENT_BETA)) {
    next.push(CONTEXT_MANAGEMENT_BETA);
  }

  return next;
};
