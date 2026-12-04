import { defineCopilotOpFacts, type CopilotOpRequestFacts } from '../../../dispatch.ts';
import { required, type Stage } from '@floway-dev/pipeline';
import {
  collectOpenAIResponsesTools,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesTool,
  type OpenAIResponsesToolChoice,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamResponseFacts, UpstreamServices } from '@floway-dev/upstream';

/**
 * A Copilot gateway filters public `image_generation` from Responses requests,
 * while OpenAI supports it. Apply this provider-specific rule after target
 * selection to every declaration carrier and selector, retaining unrelated
 * tools in their declaration containers and relative order.
 *
 * https://developers.openai.com/api/docs/guides/tools-image-generation
 * https://github.com/caozhiyuan/copilot-api/blob/5d37d5b1ac6566c935a5c26d046396ee5fa423cc/src/routes/responses/handler.ts#L187-L204
 */
const isImageGenerationTool = (tool: OpenAIResponsesTool): boolean => tool.type === 'image_generation';

const isImageGenerationToolChoice = (choice: OpenAIResponsesToolChoice | null | undefined): boolean =>
  typeof choice === 'object' && choice !== null && choice.type === 'image_generation';

export const stripImageGenerationFromPayload = (
  payload: CanonicalOpenAIResponsesPayload,
): CanonicalOpenAIResponsesPayload => {
  let removedTool = false;
  let toolsChanged = false;
  let nextTools = payload.tools;

  if (Array.isArray(payload.tools)) {
    const filtered = payload.tools.filter(tool => {
      const drop = isImageGenerationTool(tool);
      removedTool ||= drop;
      return !drop;
    });
    if (filtered.length !== payload.tools.length) {
      toolsChanged = true;
      nextTools = filtered.length === 0 ? undefined : filtered;
    }
  }

  let inputChanged = false;
  const nextInput = payload.input.map(item => {
    if (item.type !== 'additional_tools' && item.type !== 'tool_search_output') return item;
    const filtered = item.tools.filter(tool => {
      const drop = isImageGenerationTool(tool);
      removedTool ||= drop;
      return !drop;
    });
    if (filtered.length === item.tools.length) return item;
    inputChanged = true;
    return { ...item, tools: filtered };
  });

  let next: CanonicalOpenAIResponsesPayload;
  if (toolsChanged || inputChanged) {
    const { tools: _oldTools, ...rest } = payload;
    next = {
      ...rest,
      ...(nextTools !== undefined ? { tools: nextTools } : {}),
      input: inputChanged ? nextInput : payload.input,
    };
  } else {
    next = payload;
  }

  if (isImageGenerationToolChoice(next.tool_choice)) {
    if (collectOpenAIResponsesTools(next).length === 0) {
      const { tool_choice: _oldChoice, ...rest } = next;
      return rest;
    }
    return { ...next, tool_choice: 'none' };
  }

  if (typeof next.tool_choice === 'object' && next.tool_choice !== null && next.tool_choice.type === 'allowed_tools') {
    const allowed = next.tool_choice.tools.filter(tool => tool.type !== 'image_generation');
    if (allowed.length === next.tool_choice.tools.length) return next;
    if (allowed.length === 0 && next.tool_choice.mode === 'auto') {
      return { ...next, tool_choice: 'none' };
    }
    return { ...next, tool_choice: { ...next.tool_choice, tools: allowed } };
  }

  // A forced `required` choice with no surviving tools would tell Copilot to
  // invoke a tool that no longer exists; drop the choice along with the tools.
  if (removedTool && next.tool_choice === 'required' && collectOpenAIResponsesTools(next).length === 0) {
    const { tool_choice: _oldChoice, ...rest } = next;
    return rest;
  }

  return next;
};

type ResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

export const createStripImageGenerationStage = <Op extends ResponsesOp>(
  op: Op,
): Stage<CopilotOpRequestFacts<Op>, UpstreamResponseFacts<Op>, UpstreamServices, 'through'> => {
  const space = defineCopilotOpFacts<Op>();
  return space.defineStage({
    name: `copilot:${op}:strip-image-generation`,
    through: {
      request: {
        needs: { payload: required },
        provides: { payload: required },
      },
    },
    execute: async (facts, scope) => {
      const payload = stripImageGenerationFromPayload(
        facts.payload as CanonicalOpenAIResponsesPayload,
      ) as typeof facts.payload;
      return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
    },
  });
};
