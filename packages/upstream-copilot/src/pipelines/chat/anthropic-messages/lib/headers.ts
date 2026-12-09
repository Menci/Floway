import { deriveSessionInteractionId, parseUserIdMetadata } from './claude-code-metadata.ts';
import type { CopilotWireIdentity } from '../../../../auth.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesTextBlockParam,
} from '@floway-dev/protocols/anthropic-messages';

// `claude-opus-4-8` is currently excluded from the Claude Code SDK proxy
// identity: Copilot's WAF returned HTTP 403 (`x-endpoint-integration-forbidden`)
// when sending `vscode_claude_code` without `copilot-integration-id` on 4-8,
// whereas the default `vscode-chat` identity succeeds with 200. Probed
// 2026-05-29; remove once Copilot accepts the Claude-Code identity on 4-8.
//
// References:
// - https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/extension/chatSessions/claude/node/claudeLanguageModelServer.ts#L479-L516
// - https://github.com/caozhiyuan/copilot-api/blob/88840ed80000635902b90a35989b1e795d289fdf/src/services/copilot/create-messages.ts#L110-L116
const UPSTREAM_REJECTS_CLAUDE_AGENT_IDENTITY = new Set(['claude-opus-4-8']);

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
  return (
    text.includes(COMPACT_TEXT_ONLY_GUARD)
    && text.includes(COMPACT_SUMMARY_PROMPT_START)
    && COMPACT_MESSAGE_SECTIONS.some(section => text.includes(section))
  );
};

const isAutoContinueLastMessage = (message: AnthropicMessagesMessage | undefined): boolean => {
  if (!message) return false;
  const text = lastUserMessageText(message);
  if (!text) return false;
  return COMPACT_AUTO_CONTINUE_PROMPT_STARTS.some(prefix => text.startsWith(prefix));
};

const startsWithCompactSystemPrompt = (text: string): boolean =>
  COMPACT_SYSTEM_PROMPT_STARTS.some(prefix => text.startsWith(prefix));

const isCompactSystemPrompt = (system: string | AnthropicMessagesTextBlockParam[] | undefined): boolean => {
  if (typeof system === 'string') return startsWithCompactSystemPrompt(system);
  if (Array.isArray(system)) return system.some(block => startsWithCompactSystemPrompt(block.text));
  return false;
};

export const classifyAnthropicCompact = (
  payload: Pick<AnthropicMessagesPayload, 'messages' | 'system'>,
): AnthropicCompactClass => {
  const last = payload.messages.at(-1);
  if (isCompactLastMessage(last)) return 'compact-request';
  if (isAutoContinueLastMessage(last)) return 'auto-continue';
  if (isCompactSystemPrompt(payload.system)) return 'compact-request';
  return null;
};

export const deriveAnthropicInitiator = (
  messages: readonly AnthropicMessagesMessage[],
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
  messages: readonly AnthropicMessagesMessage[],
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
  body: AnthropicMessagesPayload,
): string[] => {
  const callerSuppliedBeta = anthropicBeta.length > 0;
  const nextBeta = [...new Set(anthropicBeta.filter(beta => ALLOWED_ANTHROPIC_BETAS.has(beta)))];

  const thinking = body.thinking;
  if (!callerSuppliedBeta && thinking?.type === 'enabled' && Boolean(thinking.budget_tokens)) {
    nextBeta.push(INTERLEAVED_THINKING_BETA);
  }

  const withContextManagement = body as AnthropicMessagesPayload & { context_management?: unknown };
  if (withContextManagement.context_management !== undefined && !nextBeta.includes(CONTEXT_MANAGEMENT_BETA)) {
    nextBeta.push(CONTEXT_MANAGEMENT_BETA);
  }

  return nextBeta;
};

export interface DerivedAnthropicHeaders {
  readonly identity: CopilotWireIdentity;
  readonly interactionType?: string;
  readonly extraHeaders: HttpHeaders;
}

export const deriveAnthropicMessagesHeaders = async (args: {
  readonly upstreamModelId: string;
  readonly preMutationPayload: AnthropicMessagesPayload;
  readonly wireBody: AnthropicMessagesPayload;
  readonly anthropicBeta: readonly string[];
}): Promise<DerivedAnthropicHeaders> => {
  const compactKind = classifyAnthropicCompact(args.preMutationPayload);
  const metadata = parseUserIdMetadata(args.preMutationPayload.metadata?.user_id ?? undefined);
  const useClaudeCodeProxy = !UPSTREAM_REJECTS_CLAUDE_AGENT_IDENTITY.has(args.upstreamModelId)
    && metadata.safetyIdentifier !== null
    && metadata.sessionId !== null;

  // Compact-summary and auto-continue turns are harness-driven and must stay
  // `x-initiator: agent` rather than falling back to the final user-role turn.
  const initiator: 'user' | 'agent' = compactKind !== null
    ? 'agent'
    : deriveAnthropicInitiator(args.wireBody.messages);

  let extraHeaders: HttpHeaders = [['x-initiator', initiator]];
  if (anthropicMessagesHaveImage(args.wireBody.messages)) {
    extraHeaders = setHeader(extraHeaders, 'copilot-vision-request', 'true');
  }
  if (metadata.sessionId !== null) {
    extraHeaders = setHeader(
      extraHeaders,
      'x-interaction-id',
      await deriveSessionInteractionId(metadata.sessionId),
    );
  }
  const normalizedBeta = normalizeCopilotAnthropicBeta(args.anthropicBeta, args.wireBody);
  if (normalizedBeta.length > 0) {
    extraHeaders = setHeader(extraHeaders, 'anthropic-beta', normalizedBeta.join(','));
  }

  return {
    identity: useClaudeCodeProxy ? 'claude-code-proxy' : 'vscode-chat',
    ...(compactKind === 'compact-request' ? { interactionType: 'conversation-compaction' } : {}),
    extraHeaders,
  };
};

export const deriveAnthropicCountTokensHeaders = (
  wireBody: AnthropicMessagesPayload,
  anthropicBeta: readonly string[],
): HttpHeaders => {
  let extraHeaders: HttpHeaders = [['x-initiator', deriveAnthropicInitiator(wireBody.messages)]];
  if (anthropicMessagesHaveImage(wireBody.messages)) {
    extraHeaders = setHeader(extraHeaders, 'copilot-vision-request', 'true');
  }
  const normalizedBeta = normalizeCopilotAnthropicBeta(anthropicBeta, wireBody);
  if (normalizedBeta.length > 0) {
    extraHeaders = setHeader(extraHeaders, 'anthropic-beta', normalizedBeta.join(','));
  }
  return extraHeaders;
};
