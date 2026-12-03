import {
  DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
  estimateJsonValueBytes,
} from '../../common/lib/json-bytes.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { StreamCursor } from '@floway-dev/pipeline';
import {
  isJsonObject,
  type JsonObject,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import type {
  OpenAICompletionsChoice,
  OpenAICompletionsResult,
  OpenAICompletionsStreamEvent,
  OpenAICompletionsUsage,
} from '@floway-dev/protocols/openai-completions';

// https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/resources/completions.ts
const LOGPROB_ARRAY_KEYS = ['tokens', 'token_logprobs', 'top_logprobs', 'text_offset'] as const;

const accumulateLogprobs = (current: unknown, incoming: unknown): unknown => {
  if (incoming == null) return current ?? incoming;
  if (!isJsonObject(incoming)) return incoming;
  const previous = isJsonObject(current) ? current : {};
  const result: Record<string, unknown> = { ...previous, ...incoming };
  for (const key of LOGPROB_ARRAY_KEYS) {
    const existing = previous[key];
    const next = incoming[key];
    if (Array.isArray(existing)) {
      result[key] = Array.isArray(next) ? [...existing, ...next] : [...existing];
    } else if (Array.isArray(next)) {
      result[key] = [...next];
    }
  }
  return result;
};

export const isOpenAIErrorPayload = (value: unknown): boolean =>
  isJsonObject(value) && isJsonObject(value.error) && typeof value.error.message === 'string';

export type OpenAICompletionsCollectOutcome =
  | { readonly kind: 'ok'; readonly value: OpenAICompletionsResult }
  | { readonly kind: 'wire-error'; readonly body: JsonObject; readonly cause: unknown }
  | { readonly kind: 'stream-error'; readonly cause: unknown }
  | { readonly kind: 'overflow'; readonly maxBytes: number };

export const collectOpenAICompletionsStream = async (
  cursor: StreamCursor<OpenAICompletionsStreamEvent, ProtocolStreamError<HttpStreamError>>,
  maxBytes: number = DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
): Promise<OpenAICompletionsCollectOutcome> => {
  let id = '';
  let model = '';
  let created = 0;
  let systemFingerprint: string | undefined;
  let lastUsage: OpenAICompletionsUsage | undefined;
  let accumulatedBytes = 0;
  let stoppedEarly = false;

  interface ChoiceAccumulator {
    text: string;
    finishReason: string | null;
    logprobs: unknown;
  }
  const choices = new Map<number, ChoiceAccumulator>();

  try {
    for await (const item of cursor) {
      if (!item.ok) {
        const err = item.error;
        if (err.kind === 'protocol' && err.event !== undefined && isOpenAIErrorPayload(err.event)) {
          return { kind: 'wire-error', body: err.event, cause: err.cause };
        }
        return { kind: 'stream-error', cause: err.kind === 'protocol' ? err.cause : (err.cause ?? new Error(err.message)) };
      }

      const chunk = item.value;
      if (isOpenAIErrorPayload(chunk)) {
        stoppedEarly = true;
        const message = ((chunk as unknown as { error: { message: string } }).error).message;
        return {
          kind: 'wire-error',
          body: chunk as unknown as JsonObject,
          cause: new Error(`Upstream OpenAI Completions SSE error: ${message}`),
        };
      }

      accumulatedBytes += estimateJsonValueBytes(chunk, maxBytes - accumulatedBytes + 1);
      if (accumulatedBytes > maxBytes) {
        stoppedEarly = true;
        return { kind: 'overflow', maxBytes };
      }

      if (!id && chunk.id) {
        id = chunk.id;
        model = chunk.model;
        created = chunk.created;
      }
      if (systemFingerprint === undefined && chunk.system_fingerprint != null) {
        systemFingerprint = chunk.system_fingerprint;
      }
      if (chunk.usage) {
        lastUsage = chunk.usage;
      }
      if (!Array.isArray(chunk.choices)) continue;
      for (const choice of chunk.choices) {
        const acc = choices.get(choice.index) ?? { text: '', finishReason: null, logprobs: undefined };
        if (choice.text !== undefined) acc.text += choice.text;
        if (choice.finish_reason) acc.finishReason = choice.finish_reason;
        if (choice.logprobs !== undefined) acc.logprobs = accumulateLogprobs(acc.logprobs, choice.logprobs);
        choices.set(choice.index, acc);
      }
    }
  } finally {
    if (stoppedEarly) {
      cursor.discard();
    }
  }

  const result: OpenAICompletionsResult = {
    id,
    object: 'text_completion',
    created,
    model,
    choices: [...choices.entries()]
      .toSorted(([a], [b]) => a - b)
      .map(([index, acc]): OpenAICompletionsChoice => ({
        index,
        text: acc.text,
        finish_reason: acc.finishReason,
        ...(acc.logprobs !== undefined ? { logprobs: acc.logprobs } : {}),
      })),
    ...(lastUsage !== undefined ? { usage: lastUsage } : {}),
    ...(systemFingerprint !== undefined ? { system_fingerprint: systemFingerprint } : {}),
  };

  return { kind: 'ok', value: result };
};
