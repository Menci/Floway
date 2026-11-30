import { copilotFactsFor } from '../../../common/facts.ts';
import { mapChanged } from '../../../common/lib/map-changed.ts';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamPayload } from '@floway-dev/upstream';

/**
 * Strip `eager_input_streaming` from tool definitions because Copilot's native
 * Anthropic Messages endpoint rejects it with `Extra inputs are not permitted`.
 *
 * References:
 * - https://github.com/anthropics/anthropic-sdk-typescript/blob/a53f60d59ca904f3e79296586642aac3ce68ae02/src/resources/messages/messages.ts#L1761
 */
const shapeStripEagerInputStreaming = (payload: AnthropicMessagesPayload): AnthropicMessagesPayload => {
  if (payload.tools === undefined) return payload;
  const tools = mapChanged(payload.tools, tool => {
    if (!('eager_input_streaming' in tool)) return tool;
    const { eager_input_streaming: _stream, ...rest } = tool;
    return rest;
  });
  return tools === payload.tools ? payload : { ...payload, tools };
};

const space = copilotFactsFor<'anthropicMessages'>();

export const stripEagerInputStreaming = space.defineStage({
  name: 'copilot.anthropicMessages.stripEagerInputStreaming',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'anthropicMessages'>>() },
      provides: { payload: required<UpstreamPayload<'anthropicMessages'>>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const updated = shapeStripEagerInputStreaming(facts.payload);
    return await scope.next(updated === facts.payload ? facts : { ...facts, payload: updated });
  },
});
