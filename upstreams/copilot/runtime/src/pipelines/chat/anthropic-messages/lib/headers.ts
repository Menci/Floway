import { CLAUDE_AGENT_USER_AGENT } from '../../../../auth.ts';
import { copilotPublicModelId } from '../../../../model-name.ts';
import { deriveSessionInteractionId, parseUserIdMetadata } from './claude-code-metadata.ts';
import { deleteHeader, setHeader, type HttpHeaders } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesTextBlockParam,
} from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';

// `claude-opus-4-8` remains on the default `vscode-chat` identity: Copilot's
// WAF returned HTTP 403 (`x-endpoint-integration-forbidden`) for the
// `vscode_claude_code` proxy identity on 4-8 (probed 2026-05-29).
//
// References:
// - https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/extension/chatSessions/claude/node/claudeLanguageModelServer.ts#L479-L516
// - https://github.com/caozhiyuan/copilot-api/blob/88840ed80000635902b90a35989b1e795d289fdf/src/services/copilot/create-messages.ts#L110-L116
const UPSTREAM_REJECTS_CLAUDE_AGENT_IDENTITY = new Set(['claude-opus-4-8']);

const isClaudeAgentIdentityRejected = (upstreamModelId: string): boolean => {
  const publicId = copilotPublicModelId(upstreamModelId);
  if (UPSTREAM_REJECTS_CLAUDE_AGENT_IDENTITY.has(publicId)) return true;
  for (const rejected of UPSTREAM_REJECTS_CLAUDE_AGENT_IDENTITY) {
    if (publicId.startsWith(`${rejected}-`)) return true;
  }
  return false;
};

// Constants ported verbatim from caozhiyuan/copilot-api so detection drift
// stays observable when their values move.
// References:
// - https://github.com/caozhiyuan/copilot-api/blob/main/src/lib/compact.ts
// - https://github.com/caozhiyuan/copilot-api/blob/main/src/routes/messages/preprocess.ts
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

const ALLOWED_ANTHROPIC_BETAS = new Set([
  'interleaved-thinking-2025-05-14',
  'context-management-2025-06-27',
  'advanced-tool-use-2025-11-20',
]);
const INTERLEAVED_THINKING_BETA = 'interleaved-thinking-2025-05-14';
const CONTEXT_MANAGEMENT_BETA = 'context-management-2025-06-27';

export type AnthropicCompactClass = 'compact-request' | 'auto-continue' | null;

const lastUserMessageText = (message: AnthropicMessagesMessage<TextValue>): string => {
  if (message.role !== 'user') return '';
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((block): block is AnthropicMessagesTextBlockParam => block.type === 'text' && typeof block.text === 'string')
    .map(block => (block.text.startsWith('<system-reminder>') ? '' : block.text))
    .filter(text => text.length > 0)
    .join('\n\n');
};

const isCompactLastMessage = (message: AnthropicMessagesMessage<TextValue> | undefined): boolean => {
  if (!message) return false;
  const text = lastUserMessageText(message);
  if (!text) return false;
  return (
    text.includes(COMPACT_TEXT_ONLY_GUARD)
    && text.includes(COMPACT_SUMMARY_PROMPT_START)
    && COMPACT_MESSAGE_SECTIONS.some(section => text.includes(section))
  );
};

const isAutoContinueLastMessage = (message: AnthropicMessagesMessage<TextValue> | undefined): boolean => {
  if (!message) return false;
  const text = lastUserMessageText(message);
  if (!text) return false;
  return COMPACT_AUTO_CONTINUE_PROMPT_STARTS.some(prefix => text.startsWith(prefix));
};

const startsWithCompactSystemPrompt = (text: string): boolean =>
  COMPACT_SYSTEM_PROMPT_STARTS.some(prefix => text.startsWith(prefix));

const isCompactSystemPrompt = (system: TextValue | AnthropicMessagesTextBlockParam<TextValue>[] | undefined): boolean => {
  if (typeof system === 'string') return startsWithCompactSystemPrompt(system);
  if (Array.isArray(system)) return system.some(block => typeof block.text === 'string' && startsWithCompactSystemPrompt(block.text));
  return false;
};

export const classifyAnthropicCompact = (
  payload: Pick<AnthropicMessagesPayload<TextValue>, 'messages' | 'system'>,
): AnthropicCompactClass => {
  const last = payload.messages.at(-1);
  if (isCompactLastMessage(last)) return 'compact-request';
  if (isAutoContinueLastMessage(last)) return 'auto-continue';
  if (isCompactSystemPrompt(payload.system)) return 'compact-request';
  return null;
};

export const deriveAnthropicInitiator = (
  messages: readonly AnthropicMessagesMessage<TextValue>[],
): 'user' | 'agent' => {
  const lastMessage = messages.at(-1);
  if (lastMessage?.role !== 'user') return 'agent';
  if (!Array.isArray(lastMessage.content)) return 'user';
  return lastMessage.content.some(block => block.type !== 'tool_result') ? 'user' : 'agent';
};

// Copilot rejects Anthropic `image` blocks as plain text unless
// `copilot-vision-request: true` is set. Scans both top-level message content
// and nested `tool_result.content[]`.
// https://github.com/caozhiyuan/copilot-api/commit/1f6b98924ae092db9b2010846c32e5cbf10817df
export const anthropicMessagesHaveImage = (
  messages: readonly AnthropicMessagesMessage<TextValue>[],
): boolean =>
  messages.some(message => {
    if (!Array.isArray(message.content)) return false;
    return message.content.some(block => {
      if (block.type === 'image') return true;
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        return block.content.some(inner => inner.type === 'image');
      }
      return false;
    });
  });

// Copilot rejects unknown beta values. Preserve the supported subset of the
// caller's beta intent, synthesize VS Code's thinking default only when the
// caller supplied no beta intent, and pair `context_management` with its
// required token.
// https://github.com/microsoft/vscode/blob/a234109a108ad2ca78b7d0883688b0a84e3fab42/extensions/copilot/src/platform/endpoint/node/chatEndpoint.ts#L262-L282
// https://github.com/microsoft/vscode/blob/a234109a108ad2ca78b7d0883688b0a84e3fab42/extensions/copilot/src/extension/chatSessions/claude/node/claudeLanguageModelServer.ts#L413-L427
export const normalizeCopilotAnthropicBeta = (
  anthropicBeta: readonly string[],
  body: AnthropicMessagesPayload<TextValue>,
): string[] => {
  const callerSuppliedBeta = anthropicBeta.length > 0;
  const nextBeta = [...new Set(anthropicBeta.filter(beta => ALLOWED_ANTHROPIC_BETAS.has(beta)))];

  const thinking = body.thinking;
  if (!callerSuppliedBeta && thinking?.type === 'enabled' && Boolean(thinking.budget_tokens)) {
    nextBeta.push(INTERLEAVED_THINKING_BETA);
  }

  const withContextManagement = body as AnthropicMessagesPayload<TextValue> & { context_management?: unknown };
  if (withContextManagement.context_management !== undefined && !nextBeta.includes(CONTEXT_MANAGEMENT_BETA)) {
    nextBeta.push(CONTEXT_MANAGEMENT_BETA);
  }

  return nextBeta;
};

// Synchronous per-request wire headers for Copilot `/v1/messages`. Compact
// summary and auto-continue turns stay `x-initiator: agent`, and compact
// summary requests mark `x-interaction-type: conversation-compaction`.
export const deriveAnthropicMessagesWireHeaders = (
  preMutationPayload: Pick<AnthropicMessagesPayload<TextValue>, 'messages' | 'system'>,
  wireBody: Pick<AnthropicMessagesPayload<TextValue>, 'messages'>,
): HttpHeaders => {
  const compactKind = classifyAnthropicCompact(preMutationPayload);
  const initiator: 'user' | 'agent' = compactKind !== null
    ? 'agent'
    : deriveAnthropicInitiator(wireBody.messages);

  let headers: HttpHeaders = [['x-initiator', initiator]];
  if (anthropicMessagesHaveImage(wireBody.messages)) {
    headers = setHeader(headers, 'copilot-vision-request', 'true');
  }
  if (compactKind === 'compact-request') {
    headers = setHeader(headers, 'x-interaction-type', 'conversation-compaction');
  }
  return headers;
};

export const deriveAnthropicCountTokensWireHeaders = (
  wireBody: Pick<AnthropicMessagesPayload<TextValue>, 'messages'>,
): HttpHeaders => {
  let headers: HttpHeaders = [['x-initiator', deriveAnthropicInitiator(wireBody.messages)]];
  if (anthropicMessagesHaveImage(wireBody.messages)) {
    headers = setHeader(headers, 'copilot-vision-request', 'true');
  }
  return headers;
};

// Threads `x-interaction-id` whenever Claude Code session metadata is present,
// and switches eligible models to the `claude-code-proxy` wire identity
// (omitting `copilot-integration-id` and setting `messages-proxy` intent).
export const applyAnthropicClaudeCodeIdentityHeaders = async (
  headers: HttpHeaders,
  upstreamModelId: string,
  userId: string | undefined,
): Promise<HttpHeaders> => {
  const metadata = parseUserIdMetadata(userId);
  let next = headers;

  if (metadata.sessionId !== null) {
    next = setHeader(
      next,
      'x-interaction-id',
      await deriveSessionInteractionId(metadata.sessionId),
    );
  }

  const useClaudeCodeProxy = !isClaudeAgentIdentityRejected(upstreamModelId)
    && metadata.safetyIdentifier !== null
    && metadata.sessionId !== null;
  if (useClaudeCodeProxy) {
    next = setHeader(next, 'user-agent', CLAUDE_AGENT_USER_AGENT);
    next = deleteHeader(next, 'copilot-integration-id');
    next = setHeader(next, 'openai-intent', 'messages-proxy');
    next = setHeader(next, 'x-interaction-type', 'messages-proxy');
  }

  return next;
};
