import { openAIResponsesCollectionError, standaloneOpenAIResponsesFailedEvent } from './errors.ts';
import { mergeUsageObservations } from '../../../../../dump/selected-usage.ts';
import { decodeBase64UrlJson, encodeBase64UrlJson } from '../../../../../shared/base64url-json.ts';
import type { UsageObservation } from '../../../common/facts.ts';
import type { GatewayServices } from '../../../common/services.ts';
import { collectChatStream, MAX_CHAT_COLLECTION_BYTES } from '../../common/lib/collect.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import type { Deferred, ProducerScope } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import {
  createRandomOpenAIResponsesItemId,
  isOpenAIResponsesCompactionItem,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStoredItem,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { ProtocolError, ProtocolResult, UpstreamOutcome } from '@floway-dev/upstream';

// Vendored from openai/codex (Apache-2.0):
// https://github.com/openai/codex/blob/ba2b67f9cda954bcdda43c2a65ac58e807b996bd/codex-rs/prompts/templates/compact/prompt.md
const SUMMARIZATION_PROMPT
  = 'You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.\n\n'
  + 'Include:\n'
  + '- Current progress and key decisions made\n'
  + '- Important context, constraints, or user preferences\n'
  + '- What remains to be done (clear next steps)\n'
  + '- Any critical data, examples, or references needed to continue\n\n'
  + 'Be concise, structured, and focused on helping the next LLM seamlessly continue the work.';

// Keep the ordinary system / tools / history prefix intact for prompt-cache sharing.
// https://github.com/anomalyco/opencode/blob/a34961825be13a31daa76f33a8b47efcd198cfef/packages/core/src/session/compaction.ts#L272-L309
const CACHE_SHARING_SUMMARIZATION_PROMPT
  = `${SUMMARIZATION_PROMPT}\n\nDo not call any tools while writing this summary; respond with text only.`;

// Vendored from openai/codex (Apache-2.0):
// https://github.com/openai/codex/blob/ba2b67f9cda954bcdda43c2a65ac58e807b996bd/codex-rs/prompts/templates/compact/summary_prefix.md
export const SUMMARY_PREFIX
  = 'Another language model started to solve this problem and produced a summary of its thinking process.'
  + ' You also have access to the state of the tools that were used by that language model. Use this to'
  + ' build on the work that has already been done and avoid duplicating work. Here is the summary produced'
  + ' by the other language model, use the information in this summary to assist with your own analysis:';

const EXACT_REPEAT_PREFIX = 'Repeat the following text exactly, which may contain a compaction summary, character for character.';
const EXACT_REPEAT_SUFFIX = 'Output only the exact summary text, with no preface, explanation, markdown fence, or changes.';

const isShimCompactionPayload = (value: unknown): value is CanonicalOpenAIResponsesInputItem[] =>
  Array.isArray(value) && value.every(item => isJsonObject(item) && typeof item.type === 'string');

export const isOpenAIResponsesCompactShimItem = (
  item: { readonly type: string; readonly encrypted_content?: unknown },
): boolean =>
  isOpenAIResponsesCompactionItem(item)
  && typeof item.encrypted_content === 'string'
  && isShimCompactionPayload(decodeBase64UrlJson(item.encrypted_content));

const userMessage = (text: string): CanonicalOpenAIResponsesInputItem => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'input_text', text }],
});

const encodeShimCompactionPayload = (text: string): string => encodeBase64UrlJson([userMessage(text)]);

const encodeBoundedSummary = (text: string): string => {
  const content = encodeShimCompactionPayload(text);
  if (content.length > MAX_CHAT_COLLECTION_BYTES) {
    throw new RangeError(`OpenAI Responses compaction summary exceeds the ${MAX_CHAT_COLLECTION_BYTES}-byte limit`);
  }
  return content;
};

export const expandShimCompactionItems = <Payload extends { input: CanonicalOpenAIResponsesInputItem[] }>(
  payload: Payload,
): Payload => {
  let changed = false;
  const input = payload.input.flatMap(item => {
    if (!isOpenAIResponsesCompactionItem(item) || typeof item.encrypted_content !== 'string') return [item];
    const decoded = decodeBase64UrlJson(item.encrypted_content);
    if (!isShimCompactionPayload(decoded)) return [item];
    changed = true;
    return decoded;
  });
  return changed ? { ...payload, input } : payload;
};

export const containsCompactionTrigger = (input: readonly CanonicalOpenAIResponsesInputItem[]): boolean =>
  input.some(item => item.type === 'compaction_trigger');

type Usage = OpenAIResponsesCompactionResultEx['usage'];

const sumResponseUsage = (left: Usage, right: Usage): Usage => {
  if (left == null) return right ?? undefined;
  if (right == null) return left;
  const oldInput = left.input_tokens_details;
  const newInput = right.input_tokens_details;
  const oldOutput = left.output_tokens_details;
  const newOutput = right.output_tokens_details;
  const oldWrite = oldInput?.cache_write_tokens;
  const newWrite = newInput?.cache_write_tokens;
  return {
    input_tokens: left.input_tokens + right.input_tokens,
    output_tokens: left.output_tokens + right.output_tokens,
    total_tokens: left.total_tokens + right.total_tokens,
    ...(oldInput !== undefined || newInput !== undefined
      ? {
          input_tokens_details: {
            cached_tokens: (oldInput?.cached_tokens ?? 0) + (newInput?.cached_tokens ?? 0),
            ...(oldWrite !== undefined || newWrite !== undefined
              ? { cache_write_tokens: (oldWrite ?? 0) + (newWrite ?? 0) }
              : {}),
          },
        }
      : {}),
    ...(oldOutput !== undefined || newOutput !== undefined
      ? {
          output_tokens_details: {
            reasoning_tokens: (oldOutput?.reasoning_tokens ?? 0) + (newOutput?.reasoning_tokens ?? 0),
          },
        }
      : {}),
  };
};

const summaryTextFrom = (items: readonly OpenAIResponsesStoredItem[]): string => {
  const parts: string[] = [];
  for (const item of items) {
    if (item.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const block of item.content) {
      if (block.type === 'output_text') parts.push(block.text);
    }
  }
  return parts.join('');
};

const buildCompactionEnvelope = (
  summary: string,
  upstream: OpenAIResponsesResultEx,
): OpenAIResponsesResultEx => {
  const compactionItem: OpenAIResponsesOutputItemEx = {
    type: 'compaction',
    id: createRandomOpenAIResponsesItemId('compaction'),
    encrypted_content: encodeBoundedSummary(`${SUMMARY_PREFIX}\n${summary}`),
  };
  return {
    ...upstream,
    id: `resp_compact_shim_${crypto.randomUUID()}`,
    object: 'response.compaction',
    output: [compactionItem],
  };
};

export interface CompactionAnswerBase {
  readonly http: HttpResponseFact | null;
  readonly usage?: Deferred<UsageObservation>;
}

export interface OpenAIResponsesCompactionTurn<
  Answer extends CompactionAnswerBase,
  Result extends OpenAIResponsesCompactionResultEx = OpenAIResponsesResultEx,
> {
  readonly call: Promise<unknown>;
  readonly answer: Answer;
  readonly http: HttpResponseFact | null;
  readonly outcome: ProtocolResult<Result> | ProtocolError;
}

export type CompactionScope = Pick<
  ProducerScope<GatewayServices>,
  'read' | 'signal' | 'services' | 'abort' | 'wrapDeferred' | 'createDeferred' | 'detach'
>;

export const collectOpenAIResponsesCompactionTurn = async <
  Answer extends CompactionAnswerBase & { readonly outcome: UpstreamOutcome<'openaiResponses'> },
>(
  call: Promise<unknown>,
  answer: Answer,
  scope: Pick<ProducerScope<GatewayServices>, 'read' | 'signal' | 'services'>,
): Promise<OpenAIResponsesCompactionTurn<Answer, OpenAIResponsesResultEx>> => {
  if (answer.outcome.kind === 'error') {
    return { call, answer, http: answer.http, outcome: answer.outcome };
  }
  let result: OpenAIResponsesResultEx | undefined;
  let errorNotification: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> | undefined;
  const collected = await collectChatStream<OpenAIResponsesStreamEventEx, OpenAIResponsesResultEx>(
    'OpenAI Responses',
    answer.http,
    answer.outcome.stream,
    scope,
    {
      accept(event) {
        if (event.type === 'error') {
          errorNotification = event;
          return;
        }
        if (event.type === 'response.completed' || event.type === 'response.incomplete') {
          result = event.response;
          return;
        }
        if (event.type === 'response.failed') {
          if (errorNotification !== undefined) {
            return openAIResponsesCollectionError(
              {
                kind: 'protocol',
                cause: new Error('OpenAI Responses compaction stream failed'),
                event: { notification: errorNotification, failed: event },
              },
              false,
              undefined,
            );
          }
          result = event.response;
        }
      },
      finish() {
        if (result !== undefined) return { kind: 'result', result };
        if (errorNotification !== undefined) {
          return openAIResponsesCollectionError(
            {
              kind: 'protocol',
              cause: new Error('OpenAI Responses compaction stream failed'),
              event: { notification: errorNotification },
            },
            false,
            undefined,
          );
        }
        return openAIResponsesCollectionError(
          { kind: 'protocol', cause: new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE) },
          false,
          undefined,
        );
      },
    },
    (error, aborted) => {
      if (!aborted) {
        const standaloneFailed = standaloneOpenAIResponsesFailedEvent(error, errorNotification);
        if (standaloneFailed !== undefined) {
          return { kind: 'result', result: standaloneFailed.response };
        }
      }
      return openAIResponsesCollectionError(
        errorNotification !== undefined && !aborted
          ? {
              kind: 'protocol',
              cause: error.cause,
              event: { notification: errorNotification },
            }
          : error,
        aborted,
        scope.signal.reason,
      );
    },
    { recordClientFrames: false },
  );
  return { call, answer, http: collected.http, outcome: collected.outcome };
};

export interface CompactionTurnTracker {
  drop<Answer extends CompactionAnswerBase, Result extends OpenAIResponsesCompactionResultEx>(
    turn: OpenAIResponsesCompactionTurn<Answer, Result>,
  ): void;
  mergeUsage<Answer extends CompactionAnswerBase, Result extends OpenAIResponsesCompactionResultEx>(
    winner: OpenAIResponsesCompactionTurn<Answer, Result>,
  ): Deferred<UsageObservation> | undefined;
  flush(): void;
}

const combineSettledUsage = (
  settled: readonly PromiseSettledResult<UsageObservation>[],
): UsageObservation => {
  const fulfilled: UsageObservation[] = [];
  for (const item of settled) {
    if (item.status === 'rejected') throw item.reason;
    fulfilled.push(item.value);
  }
  return mergeUsageObservations(fulfilled);
};

export const createCompactionTurnTracker = (scope: CompactionScope): CompactionTurnTracker => {
  const priorUsagePromises: Promise<UsageObservation>[] = [];
  let merged = false;
  return {
    drop(turn) {
      if (turn.answer.usage !== undefined) {
        const readUsage = scope.read(turn.answer.usage);
        // Guard against transient unhandledRejection until mergeUsage() or flush() rethrows it.
        void readUsage.then(() => undefined, () => undefined);
        priorUsagePromises.push(readUsage);
      }
      scope.abort(turn.call).discard();
    },
    mergeUsage(winner) {
      merged = true;
      if (priorUsagePromises.length === 0) return winner.answer.usage;
      const captured = [...priorUsagePromises];
      if (winner.answer.usage !== undefined) {
        return scope.wrapDeferred(winner.answer.usage, async (inner, producer) => {
          const settled = await Promise.allSettled([...captured, producer.read(inner)]);
          return combineSettledUsage(settled);
        });
      }
      return scope.createDeferred(async () => {
        const settled = await Promise.allSettled(captured);
        return combineSettledUsage(settled);
      });
    },
    flush() {
      if (merged || priorUsagePromises.length === 0) return;
      merged = true;
      const captured = [...priorUsagePromises];
      scope.detach(async () => {
        const settled = await Promise.allSettled(captured);
        combineSettledUsage(settled);
      });
    },
  };
};

export const simulateOpenAIResponsesCompaction = async <Answer extends CompactionAnswerBase>(
  payload: CanonicalOpenAIResponsesPayload,
  generate: (request: CanonicalOpenAIResponsesPayload) => Promise<OpenAIResponsesCompactionTurn<Answer, OpenAIResponsesResultEx>>,
  tracker: CompactionTurnTracker,
  warn: () => void,
): Promise<{
  readonly turn: OpenAIResponsesCompactionTurn<Answer, OpenAIResponsesResultEx>;
  readonly usage: Deferred<UsageObservation> | undefined;
}> => {
  try {
    const history = payload.input.filter(item => item.type !== 'compaction_trigger');
    const first = await generate({
      ...payload,
      store: false,
      input: [...history, userMessage(CACHE_SHARING_SUMMARIZATION_PROMPT)],
    });
    if (first.outcome.kind === 'error') {
      return { turn: first, usage: tracker.mergeUsage(first) };
    }
    const firstResult = first.outcome.result;
    const firstSummary = summaryTextFrom(firstResult.output);
    if (firstSummary.trim() !== '') {
      const turn: OpenAIResponsesCompactionTurn<Answer, OpenAIResponsesResultEx> = {
        ...first,
        outcome: { kind: 'result', result: buildCompactionEnvelope(firstSummary, firstResult) },
      };
      return { turn, usage: tracker.mergeUsage(turn) };
    }

    tracker.drop(first);
    warn();

    const fallback = await generate({
      ...payload,
      store: false,
      input: [
        { type: 'message', role: 'system', content: [{ type: 'input_text', text: SUMMARIZATION_PROMPT }] },
        ...history,
        userMessage('<system-reminder>Produce the handoff summary now per the instructions above.</system-reminder>'),
      ],
    });
    if (fallback.outcome.kind === 'error') {
      return { turn: fallback, usage: tracker.mergeUsage(fallback) };
    }
    const fallbackResult = fallback.outcome.result;
    const summary = summaryTextFrom(fallbackResult.output);
    if (summary.trim() === '') {
      tracker.drop(fallback);
      throw new Error('OpenAI Responses compact shim: the summarization turn closed no assistant text to summarize');
    }
    const combinedUsage = sumResponseUsage(firstResult.usage, fallbackResult.usage);
    const result = buildCompactionEnvelope(summary, {
      ...fallbackResult,
      ...(combinedUsage === undefined ? {} : { usage: combinedUsage }),
    });
    const turn: OpenAIResponsesCompactionTurn<Answer, OpenAIResponsesResultEx> = {
      ...fallback,
      outcome: { kind: 'result', result },
    };
    return { turn, usage: tracker.mergeUsage(turn) };
  } finally {
    tracker.flush();
  }
};

export const decryptOpenAIResponsesCompaction = async <
  NativeAnswer extends CompactionAnswerBase,
  ReplayAnswer extends CompactionAnswerBase,
  Item extends OpenAIResponsesStoredItem,
  Result extends Omit<OpenAIResponsesCompactionResultEx, 'output'> & { output: Item[] },
>(
  native: OpenAIResponsesCompactionTurn<NativeAnswer, Result>,
  model: string,
  generate: (request: CanonicalOpenAIResponsesPayload) => Promise<OpenAIResponsesCompactionTurn<ReplayAnswer, OpenAIResponsesResultEx>>,
  tracker: CompactionTurnTracker,
): Promise<
  | { readonly kind: 'native'; readonly turn: OpenAIResponsesCompactionTurn<NativeAnswer, Result>; readonly usage: Deferred<UsageObservation> | undefined }
  | { readonly kind: 'replay-error'; readonly turn: OpenAIResponsesCompactionTurn<ReplayAnswer, OpenAIResponsesResultEx>; readonly usage: Deferred<UsageObservation> | undefined }
> => {
  try {
    if (native.outcome.kind === 'error') {
      return { kind: 'native', turn: native, usage: tracker.mergeUsage(native) };
    }
    const original = native.outcome.result;
    let usage = original.usage;
    let sawCompaction = false;
    const output: Item[] = [];
    const encoder = new TextEncoder();
    let bytes = 0;

    const append = (item: Item): void => {
      bytes += encoder.encode(JSON.stringify(item)).byteLength;
      if (bytes > MAX_CHAT_COLLECTION_BYTES) {
        throw new RangeError(`OpenAI Responses compact decryption output exceeds the ${MAX_CHAT_COLLECTION_BYTES}-byte limit`);
      }
      output.push(item);
    };

    for (const item of original.output) {
      if (!isOpenAIResponsesCompactionItem(item) || typeof item.encrypted_content !== 'string') {
        append(item);
        continue;
      }
      sawCompaction = true;
      const replay = await generate({
        model,
        input: [
          { type: 'message', role: 'system', content: [{ type: 'input_text', text: EXACT_REPEAT_PREFIX }] },
          item,
          { type: 'message', role: 'system', content: [{ type: 'input_text', text: EXACT_REPEAT_SUFFIX }] },
        ],
        store: false,
      });
      if (replay.outcome.kind === 'error') {
        tracker.drop(native);
        return { kind: 'replay-error', turn: replay, usage: tracker.mergeUsage(replay) };
      }
      const replayResult = replay.outcome.result;
      tracker.drop(replay);
      const text = summaryTextFrom(replayResult.output);
      if (text.length === 0) {
        tracker.drop(native);
        throw new Error('OpenAI Responses compact decryption: the replay turn closed no assistant text');
      }
      usage = sumResponseUsage(usage, replayResult.usage);
      append({ ...item, encrypted_content: encodeBoundedSummary(text) });
    }

    if (!sawCompaction) {
      tracker.drop(native);
      throw new Error('OpenAI Responses compact decryption: native compaction returned no compaction output item');
    }

    const decrypted: Result = {
      ...original,
      output,
      ...(usage === undefined ? {} : { usage }),
    };
    const turn: OpenAIResponsesCompactionTurn<NativeAnswer, Result> = {
      ...native,
      outcome: { kind: 'result', result: decrypted },
    };
    return { kind: 'native', turn, usage: tracker.mergeUsage(turn) };
  } finally {
    tracker.flush();
  }
};
