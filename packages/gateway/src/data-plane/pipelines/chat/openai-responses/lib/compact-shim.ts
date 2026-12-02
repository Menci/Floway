import { completeUsage } from './response-resource.ts';
import { decodeBase64UrlJson, encodeBase64UrlJson } from '../../../../../shared/base64url-json.ts';
import { isJsonObject } from '../../../../../shared/json-helpers.ts';
import type { UsageEntry } from '../../../common/facts.ts';
import {
  DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
  estimateJsonValueBytes,
} from '../../common/lib/json-bytes.ts';
import type { HttpStreamError } from '@floway-dev/http';
import type { Result } from '@floway-dev/pipeline';
import {
  sumBillableUsage,
  type JsonObject,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesCompactionItem,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type ClientOpenAIResponsesCompaction,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

// Vendored from openai/codex (Apache-2.0):
// https://github.com/openai/codex/blob/ba2b67f9cda954bcdda43c2a65ac58e807b996bd/codex-rs/prompts/templates/compact/prompt.md
export const SUMMARIZATION_PROMPT
  = 'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n\n'
  + 'Include:\n'
  + '- Current progress and key decisions made\n'
  + '- Important context, constraints, or user preferences\n'
  + '- What remains to be done (clear next steps)\n'
  + '- Any critical data, examples, or references needed to continue\n\n'
  + 'Be concise, structured, and focused on helping the next LLM seamlessly continue the work.';

// Cache-aligned compaction keeps the ordinary system / tools / history prefix
// and appends one user instruction forbidding tool calls.
// https://github.com/anomalyco/opencode/blob/a34961825be13a31daa76f33a8b47efcd198cfef/packages/core/src/session/compaction.ts#L272-L309
// https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/extension/prompts/node/agent/summarizedConversationHistory.tsx#L1086-L1106
export const CACHE_SHARING_SUMMARIZATION_PROMPT
  = `${SUMMARIZATION_PROMPT}\n\nDo not call any tools while writing this summary; respond with text only.`;

// Vendored from openai/codex (Apache-2.0):
// https://github.com/openai/codex/blob/ba2b67f9cda954bcdda43c2a65ac58e807b996bd/codex-rs/prompts/templates/compact/summary_prefix.md
export const SUMMARY_PREFIX
  = 'Another language model started to solve this problem and produced a summary of its thinking process.'
  + ' You also have access to the state of the tools that were used by that language model. Use this to'
  + ' build on the work that has already been done and avoid duplicating work. Here is the summary produced'
  + ' by the other language model, use the information in this summary to assist with your own analysis:';

export const EXACT_REPEAT_PREFIX = 'Repeat the following text exactly, which may contain a compaction summary, character for character.';
export const EXACT_REPEAT_SUFFIX = 'Output only the exact summary text, with no preface, explanation, markdown fence, or changes.';

const isShimCompactionPayload = (value: unknown): value is CanonicalOpenAIResponsesInputItem[] =>
  Array.isArray(value) && value.every(item =>
    isJsonObject(item) && typeof item.type === 'string');

export const isOpenAIResponsesCompactShimItem = (
  item: { readonly type: string; readonly encrypted_content?: unknown },
): boolean =>
  isOpenAIResponsesCompactionItem(item)
  && typeof item.encrypted_content === 'string'
  && isShimCompactionPayload(decodeBase64UrlJson(item.encrypted_content));

export const encodeShimCompactionPayload = (text: string): string =>
  encodeBase64UrlJson([{
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text }],
  } satisfies CanonicalOpenAIResponsesInputItem]);

export const expandShimCompactionItems = (
  payload: CanonicalOpenAIResponsesPayload,
): CanonicalOpenAIResponsesPayload => {
  const rewritten: CanonicalOpenAIResponsesInputItem[] = [];
  let changed = false;
  for (const item of payload.input) {
    if (!isOpenAIResponsesCompactionItem(item)) {
      rewritten.push(item);
      continue;
    }
    const encryptedContent = (item as { readonly encrypted_content?: unknown }).encrypted_content;
    if (typeof encryptedContent !== 'string') {
      rewritten.push(item);
      continue;
    }
    const decoded = decodeBase64UrlJson(encryptedContent);
    if (!isShimCompactionPayload(decoded)) {
      rewritten.push(item);
      continue;
    }
    rewritten.push(...decoded);
    changed = true;
  }
  return changed ? { ...payload, input: rewritten } : payload;
};

export const containsCompactionTrigger = (
  input: readonly CanonicalOpenAIResponsesInputItem[],
): boolean => input.some(item => item.type === 'compaction_trigger');

export const summarizationUserMessage = (text: string): CanonicalOpenAIResponsesInputItem => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'input_text', text }],
});

export const compactorSystemMessage = (): CanonicalOpenAIResponsesInputItem => ({
  type: 'message',
  role: 'system',
  content: [{ type: 'input_text', text: SUMMARIZATION_PROMPT }],
});

export const summaryTextFromOutput = (items: readonly OpenAIResponsesOutputItemEx[]): string => {
  const parts: string[] = [];
  for (const item of items) {
    if (item.type !== 'message') continue;
    for (const block of item.content) {
      if (block.type === 'output_text') parts.push(block.text);
    }
  }
  return parts.join('');
};

export type ResponseUsage = NonNullable<OpenAIResponsesResultEx['usage']>;

export const sumResponseUsage = (
  left: ResponseUsage | null | undefined,
  right: ResponseUsage | null | undefined,
): ResponseUsage | undefined => {
  if (left == null) return right ?? undefined;
  if (right == null) return left;
  return {
    input_tokens: left.input_tokens + right.input_tokens,
    output_tokens: left.output_tokens + right.output_tokens,
    total_tokens: left.total_tokens + right.total_tokens,
    ...(left.input_tokens_details !== undefined || right.input_tokens_details !== undefined
      ? {
          input_tokens_details: {
            cached_tokens: (left.input_tokens_details?.cached_tokens ?? 0) + (right.input_tokens_details?.cached_tokens ?? 0),
            ...(
              left.input_tokens_details?.cache_write_tokens !== undefined
              || right.input_tokens_details?.cache_write_tokens !== undefined
                ? { cache_write_tokens: (left.input_tokens_details?.cache_write_tokens ?? 0) + (right.input_tokens_details?.cache_write_tokens ?? 0) }
                : {}
            ),
          },
        }
      : {}),
    ...(left.output_tokens_details !== undefined || right.output_tokens_details !== undefined
      ? {
          output_tokens_details: {
            reasoning_tokens: (left.output_tokens_details?.reasoning_tokens ?? 0) + (right.output_tokens_details?.reasoning_tokens ?? 0),
          },
        }
      : {}),
  };
};

export const combineUsageEntries = (
  allEntries: readonly UsageEntry[],
): readonly UsageEntry[] => {
  if (allEntries.length <= 1) return allEntries;
  let combined = allEntries[0]!.billableUsage ?? undefined;
  for (let i = 1; i < allEntries.length; i += 1) {
    combined = sumBillableUsage(combined, allEntries[i]!.billableUsage ?? undefined);
  }
  const last = allEntries.at(-1)!;
  return [{
    modelIdentity: last.modelIdentity,
    billableUsage: combined ?? null,
  }];
};

export const buildCompactionEnvelope = (
  cmpId: string,
  summaryText: string,
  upstream: OpenAIResponsesResultEx,
): OpenAIResponsesResultEx => {
  const encryptedContent = encodeShimCompactionPayload(`${SUMMARY_PREFIX}\n${summaryText}`);
  return {
    ...upstream,
    id: `resp_compact_shim_${crypto.randomUUID()}`,
    object: 'response.compaction',
    output: [
      {
        type: 'compaction',
        id: cmpId,
        encrypted_content: encryptedContent,
      },
    ] as unknown as OpenAIResponsesResultEx['output'],
  };
};

const missingCompactionUsage = (): never => {
  throw new TypeError('OpenAI Responses compaction upstream reported no token usage; the compaction resource requires it');
};

// Completes the five required `CompactResource` fields while preserving any
// extra keys returned by upstream.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L3935-L4008
export const completeOpenAIResponsesCompaction = (
  upstream: OpenAIResponsesCompactionResultEx | OpenAIResponsesResultEx,
  createdAt: number,
): ClientOpenAIResponsesCompaction => ({
  ...upstream,
  object: 'response.compaction',
  created_at: createdAt,
  usage: completeUsage(upstream.usage ?? missingCompactionUsage()),
});

export type CollectOpenAIResponsesStreamResult =
  | { readonly ok: true; readonly response: OpenAIResponsesResultEx }
  | { readonly ok: false; readonly error: ProtocolStreamError<HttpStreamError> };

// Collects an OpenAI Responses event stream incrementally into its terminal
// response resource, releasing intermediate deltas and enforcing a cheap byte
// bound without per-event JSON.stringify serialization.
export const collectOpenAIResponsesEventStream = async (
  source: AsyncIterable<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>> & {
    readonly discard?: () => void;
  },
  maxBytes = DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
): Promise<CollectOpenAIResponsesStreamResult> => {
  let errorEvent: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> | undefined;
  let bufferedBytes = 0;

  try {
    for await (const item of source) {
      if (!item.ok) {
        return { ok: false, error: item.error };
      }
      const event = item.value;
      if (event.type === 'error') {
        errorEvent = event;
        continue;
      }
      if (event.type === 'response.output_item.done') {
        bufferedBytes += estimateJsonValueBytes(event.item, maxBytes - bufferedBytes + 1);
        if (bufferedBytes > maxBytes) {
          return {
            ok: false,
            error: {
              kind: 'protocol',
              cause: new Error(`OpenAI Responses stream exceeded maximum buffer size (${maxBytes} bytes).`),
            },
          };
        }
        continue;
      }
      if (
        event.type === 'response.completed'
        || event.type === 'response.incomplete'
        || event.type === 'response.failed'
      ) {
        const terminalBytes = estimateJsonValueBytes(event.response, maxBytes + 1);
        if (terminalBytes > maxBytes) {
          return {
            ok: false,
            error: {
              kind: 'protocol',
              cause: new Error(`OpenAI Responses terminal response exceeded maximum buffer size (${maxBytes} bytes).`),
            },
          };
        }
        if (event.type === 'response.failed' && errorEvent !== undefined) {
          return {
            ok: false,
            error: {
              kind: 'protocol',
              cause: new Error('Upstream OpenAI Responses SSE error'),
              event: {
                notification: errorEvent as unknown as JsonObject,
                failed: event as unknown as JsonObject,
              },
            },
          };
        }
        return { ok: true, response: event.response };
      }
    }
  } finally {
    source.discard?.();
  }

  if (errorEvent !== undefined) {
    return {
      ok: false,
      error: {
        kind: 'protocol',
        cause: new Error('Upstream OpenAI Responses SSE error'),
        event: {
          notification: errorEvent as unknown as JsonObject,
        },
      },
    };
  }
  return {
    ok: false,
    error: {
      kind: 'protocol',
      cause: new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE),
    },
  };
};
