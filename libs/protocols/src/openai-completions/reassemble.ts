import type { OpenAICompletionsChoice, OpenAICompletionsResult, OpenAICompletionsStreamEventEx, OpenAICompletionsUsage } from './index.ts';
import { isOpenAICompletionsErrorEvent, openaiCompletionsErrorPayloadMessage } from './stream.ts';
import { isJsonObject, readFiniteJsonNumber, requireNonNegativeSafeJsonInteger, type MaybeRaw } from '@floway-dev/json-shared';

// Fold a /v1/completions streaming chunk sequence back into the
// single-shot envelope used by the dashboard's dump renderer. The
// dashboard also surfaces the raw frame stream alongside the reassembled
// result, so unknown choice / chunk fields fall on the floor here by
// design — the forensic view is the raw stream.

// These four fields carry per-token arrays, including absolute text offsets.
// https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/resources/completions.ts
const LOGPROB_ARRAY_KEYS = ['tokens', 'token_logprobs', 'top_logprobs', 'text_offset'] as const;

const accumulateLogprobs = (current: unknown, incoming: unknown): unknown => {
  if (incoming == null) return current ?? incoming;
  if (!isJsonObject(incoming)) return incoming;
  const previous = isJsonObject(current) ? current : {};
  const result = { ...previous, ...incoming };
  for (const key of LOGPROB_ARRAY_KEYS) {
    const existing = previous[key];
    const next = incoming[key];
    if (Array.isArray(existing)) {
      if (Array.isArray(next)) existing.push(...next);
      result[key] = existing;
    } else if (Array.isArray(next)) {
      result[key] = [...next];
    }
  }
  return result;
};

const isNonZeroCreated = (value: unknown): value is MaybeRaw<number> => {
  const numeric = readFiniteJsonNumber(value);
  return numeric !== undefined && numeric !== 0;
};

export const reassembleOpenAICompletionsEvents = async (chunks: AsyncIterable<OpenAICompletionsStreamEventEx>): Promise<OpenAICompletionsResult> => {
  let id = '';
  let model = '';
  let hasCreated = false;
  let created: MaybeRaw<number> = 0;
  let systemFingerprint: string | undefined;
  let serviceTier: string | null | undefined;
  let lastUsage: OpenAICompletionsUsage | undefined;

  interface ChoiceAccumulator {
    text: string;
    finishReason: string | null;
    logprobs: unknown;
  }
  const choices = new Map<number, ChoiceAccumulator>();

  for await (const chunk of chunks) {
    if (isOpenAICompletionsErrorEvent(chunk)) {
      throw new Error(`Upstream OpenAI Completions SSE error: ${openaiCompletionsErrorPayloadMessage(chunk)}`);
    }
    if (!id && chunk.id) id = chunk.id;
    if (!model && chunk.model) model = chunk.model;
    if (!hasCreated && isNonZeroCreated(chunk.created)) {
      created = chunk.created;
      hasCreated = true;
    }
    if (systemFingerprint === undefined && chunk.system_fingerprint !== undefined) {
      systemFingerprint = chunk.system_fingerprint;
    }
    if (chunk.service_tier !== undefined) {
      serviceTier = chunk.service_tier;
    }
    if (chunk.usage) {
      lastUsage = chunk.usage;
    }

    if (!Array.isArray(chunk.choices)) continue;
    for (const choice of chunk.choices) {
      // Placeholder choices (only `index`, no `text` / `finish_reason`)
      // appear in the Zhipu/GLM vLLM fork's final usage chunk; they
      // contribute nothing here.
      const choiceIndex = requireNonNegativeSafeJsonInteger(choice.index, 'Completions choice index');
      const accumulator = choices.get(choiceIndex) ?? { text: '', finishReason: null, logprobs: undefined };
      if (choice.text !== undefined) accumulator.text += choice.text;
      if (choice.finish_reason) accumulator.finishReason = choice.finish_reason;
      if (choice.logprobs !== undefined) accumulator.logprobs = accumulateLogprobs(accumulator.logprobs, choice.logprobs);
      choices.set(choiceIndex, accumulator);
    }
  }

  const result: OpenAICompletionsResult = {
    id,
    object: 'text_completion',
    created,
    model,
    choices: [...choices.entries()].sort(([a], [b]) => a - b).map(([index, accumulator]): OpenAICompletionsChoice => {
      const choice: OpenAICompletionsChoice = {
        index,
        text: accumulator.text,
        finish_reason: accumulator.finishReason,
      };
      if (accumulator.logprobs !== undefined) choice.logprobs = accumulator.logprobs;
      return choice;
    }),
  };
  if (lastUsage) result.usage = lastUsage;
  if (systemFingerprint !== undefined) result.system_fingerprint = systemFingerprint;
  if (serviceTier !== undefined) result.service_tier = serviceTier;
  return result;
};
