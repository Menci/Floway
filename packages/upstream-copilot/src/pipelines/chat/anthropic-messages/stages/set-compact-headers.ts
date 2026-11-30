import { copilotFactsFor } from '../../../common/facts.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesTextBlockParam,
} from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamPayload } from '@floway-dev/upstream';

/**
 * Mirror VSCode Copilot Chat's compaction and auto-continue intent tagging on
 * Anthropic Messages calls.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/blob/b16e01909e747b5ad49ce38137a6c1453e0052a6/src/lib/compact.ts
 * - https://github.com/caozhiyuan/copilot-api/blob/b16e01909e747b5ad49ce38137a6c1453e0052a6/src/routes/messages/preprocess.ts
 * - https://github.com/caozhiyuan/copilot-api/blob/b16e01909e747b5ad49ce38137a6c1453e0052a6/src/lib/api-config.ts
 */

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

const lastMessageText = (message: AnthropicMessagesMessage): string => {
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
  const text = lastMessageText(message);
  if (!text) return false;
  return text.includes(COMPACT_TEXT_ONLY_GUARD)
    && text.includes(COMPACT_SUMMARY_PROMPT_START)
    && COMPACT_MESSAGE_SECTIONS.some(section => text.includes(section));
};

const isAutoContinueLastMessage = (message: AnthropicMessagesMessage | undefined): boolean => {
  if (!message) return false;
  const text = lastMessageText(message);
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

type CompactClass = 'compact-request' | 'auto-continue' | null;

const classifyCompact = (
  payload: Pick<AnthropicMessagesPayload, 'messages' | 'system'>,
): CompactClass => {
  const last = payload.messages.at(-1);
  if (isCompactLastMessage(last)) return 'compact-request';
  if (isAutoContinueLastMessage(last)) return 'auto-continue';
  if (isCompactSystemPrompt(payload.system)) return 'compact-request';
  return null;
};

const shapeSetCompactHeaders = (
  payload: Pick<AnthropicMessagesPayload, 'messages' | 'system'>,
  headers: HttpHeaders,
): HttpHeaders => {
  const kind = classifyCompact(payload);
  if (kind === 'compact-request') return setHeader(setHeader(headers, 'x-initiator', 'agent'), 'x-interaction-type', 'conversation-compaction');
  return kind === 'auto-continue' ? setHeader(headers, 'x-initiator', 'agent') : headers;
};

const space = copilotFactsFor<'anthropicMessages'>();

export const setCompactHeaders = space.defineStage({
  name: 'copilot.anthropicMessages.setCompactHeaders',
  through: {
    request: {
      needs: {
        payload: required<UpstreamPayload<'anthropicMessages'>>(),
        'http.headers': required<HttpHeaders>(),
      },
      provides: {
        'http.headers': required<HttpHeaders>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const headers = shapeSetCompactHeaders(facts.payload, facts['http.headers']);
    return await scope.next(headers === facts['http.headers'] ? facts : { ...facts, 'http.headers': headers });
  },
});
