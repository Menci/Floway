import { chatgptModelUsesResponsesLite } from '../../../../models.ts';
import { required, type Stage } from '@floway-dev/pipeline';
import {
  defineUpstreamOpFacts,
  type UpstreamModel,
  type UpstreamRequestFacts,
  type UpstreamRequestPayload,
  type UpstreamResponseFacts,
  type UpstreamServices,
} from '@floway-dev/upstream';

type ChatGPTResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

// ChatGPT backend rejects requests carrying any of these fields with a
// `Unsupported parameter: <name>` 4xx. They are regular OpenAI Responses API
// fields that the ChatGPT-subscription path does not honor. Source-protocol
// translators legitimately set max_output_tokens / temperature / top_p, so we
// strip them at the ChatGPT boundary rather than at translation time.
export const CHATGPT_UNSUPPORTED_BODY_FIELDS = [
  'max_output_tokens',
  'temperature',
  'top_p',
  'frequency_penalty',
  'presence_penalty',
  'user',
  'metadata',
  'prompt_cache_retention',
  'safety_identifier',
  'stream_options',
] as const;

// Standard ChatGPT-subscription models reject missing or empty `instructions`.
// Lite models accept an empty top-level field because base instructions live
// in a tagged developer input item, when the caller supplies one.
// https://github.com/im4codes/imcodes/blob/5f769d933dfd679e3a4d670183b0384a1baf62cd/src/agent/providers/codex-sdk.ts#L560-L579
// https://github.com/openai/codex/blob/0462dcc062b822bb8fff16cc31ce6eeab69823b9/codex-rs/core/src/client.rs#L902-L938
export const injectChatGPTDefaultInstructions = <TPayload extends { readonly instructions?: string | null }>(
  payload: TPayload,
  model: UpstreamModel,
): TPayload => {
  const instructions = payload.instructions;
  if (!chatgptModelUsesResponsesLite(model) && (instructions === undefined || instructions === null || instructions === '')) {
    return { ...payload, instructions: "You're a helpful assistant." };
  }
  return payload;
};

export const stripChatGPTUnsupportedFields = <TPayload extends object>(payload: TPayload): TPayload => {
  const record = payload as unknown as Record<string, unknown>;
  let needsCopy = false;
  for (const key of CHATGPT_UNSUPPORTED_BODY_FIELDS) {
    if (key in record) {
      needsCopy = true;
      break;
    }
  }
  if (!needsCopy) return payload;
  const next: Record<string, unknown> = { ...record };
  for (const key of CHATGPT_UNSUPPORTED_BODY_FIELDS) delete next[key];
  return next as unknown as TPayload;
};

export const createShapeChatGPTResponsesStage = <Op extends ChatGPTResponsesOp>(
  op: Op,
): Stage<UpstreamRequestFacts<Op>, UpstreamResponseFacts<Op>, UpstreamServices, 'through'> => {
  const space = defineUpstreamOpFacts<Op>();

  return space.defineStage({
    name: `chatgpt:${op}:shape`,
    through: {
      request: {
        needs: {
          model: required,
          payload: required,
        },
        provides: {
          payload: required,
        },
      },
    },
    execute: async (facts, scope) => {
      const withInstructions = injectChatGPTDefaultInstructions(facts.payload, facts.model);
      const shaped = stripChatGPTUnsupportedFields(withInstructions) as UpstreamRequestPayload<Op>;
      return await scope.next({
        ...facts,
        payload: shaped,
      });
    },
  });
};
