import { defineCopilotOpFacts } from '../../../dispatch.ts';
import { required } from '@floway-dev/pipeline';

const space = defineCopilotOpFacts<'anthropicMessages'>();

/**
 * `eager_input_streaming` is a per-tool property in the Anthropic Messages API
 * that enables fine-grained tool input streaming. Copilot's native Anthropic Messages
 * target has been observed to reject it with
 * `"tools.N.custom.eager_input_streaming: Extra inputs are not permitted"`, so
 * strip it only at the Copilot target boundary and leave other providers
 * untouched.
 *
 * References:
 * - https://github.com/anthropics/anthropic-sdk-typescript/blob/a53f60d59ca904f3e79296586642aac3ce68ae02/src/resources/messages/messages.ts#L1761
 */
export const stripEagerInputStreamingStage = space.defineStage({
  name: 'copilot:anthropic-messages:strip-eager-input-streaming',
  through: {
    request: {
      needs: { payload: required },
      provides: { payload: required },
    },
  },
  execute: async (facts, scope) => {
    const tools = facts.payload.body.tools;
    if (!tools?.some(tool => 'eager_input_streaming' in tool)) {
      return await scope.next(facts);
    }

    const strippedTools = tools.map(tool => {
      if (!('eager_input_streaming' in tool)) return tool;
      const { eager_input_streaming: _, ...rest } = tool as typeof tool & {
        eager_input_streaming?: unknown;
      };
      return rest;
    });

    return await scope.next({
      ...facts,
      payload: {
        ...facts.payload,
        body: {
          ...facts.payload.body,
          tools: strippedTools,
        },
      },
    });
  },
});
