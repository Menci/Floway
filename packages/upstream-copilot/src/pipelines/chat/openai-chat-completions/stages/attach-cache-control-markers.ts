import { copilotFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type {
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamPayload } from '@floway-dev/upstream';

/**
 * Prime Copilot's content-addressed prompt cache by tagging the first two
 * eligible system messages and the last two eligible non-system messages with
 * `copilot_cache_control: { type: 'ephemeral' }`.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/blob/9be0eb602f1ffee7597741c9af9bc66a68e1a241/src/routes/messages/api-flows.ts#L381-L432
 */
export type CopilotCacheableMessage = OpenAIChatCompletionsMessage & { copilot_cache_control?: { type: 'ephemeral' } };

const COPILOT_CONTEXT_CACHE_SYSTEM_MARKER_LIMIT = 2;
const COPILOT_CONTEXT_CACHE_NON_SYSTEM_MARKER_LIMIT = 2;
const COPILOT_CONTEXT_CACHE_CONTROL = { type: 'ephemeral' } as const;

const isEligible = (message: OpenAIChatCompletionsMessage): boolean => {
  const { content } = message;
  if (typeof content === 'string') return content.length > 0;
  return Array.isArray(content) && content.length > 0;
};

const selectCacheMarkerIndexes = (messages: readonly OpenAIChatCompletionsMessage[]): number[] => {
  const systemIndexes: number[] = [];
  for (let i = 0; i < messages.length && systemIndexes.length < COPILOT_CONTEXT_CACHE_SYSTEM_MARKER_LIMIT; i++) {
    const message = messages[i]!;
    if (message.role === 'system' && isEligible(message)) systemIndexes.push(i);
  }

  const nonSystemIndexes: number[] = [];
  for (let i = messages.length - 1; i >= 0 && nonSystemIndexes.length < COPILOT_CONTEXT_CACHE_NON_SYSTEM_MARKER_LIMIT; i--) {
    const message = messages[i]!;
    if (message.role !== 'system' && isEligible(message)) nonSystemIndexes.push(i);
  }

  return [...new Set([...systemIndexes, ...nonSystemIndexes])].sort((a, b) => a - b);
};

const shapeAttachCacheControlMarkers = (payload: OpenAIChatCompletionsPayloadEx): OpenAIChatCompletionsPayloadEx => {
  const indexes = new Set(selectCacheMarkerIndexes(payload.messages));
  if (indexes.size === 0) return payload;
  return {
    ...payload,
    messages: payload.messages.map((message, index): CopilotCacheableMessage =>
      indexes.has(index) ? { ...message, copilot_cache_control: COPILOT_CONTEXT_CACHE_CONTROL } : message),
  };
};

const space = copilotFactsFor<'openaiChatCompletions'>();

export const attachCacheControlMarkers = space.defineStage({
  name: 'copilot.openaiChatCompletions.attachCacheControlMarkers',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'openaiChatCompletions'>>() },
      provides: { payload: required<UpstreamPayload<'openaiChatCompletions'>>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const updated = shapeAttachCacheControlMarkers(facts.payload);
    return await scope.next(updated === facts.payload ? facts : { ...facts, payload: updated });
  },
});
