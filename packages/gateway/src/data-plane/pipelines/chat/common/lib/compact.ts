import {
  DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
  estimateJsonValueBytes,
} from './json-bytes.ts';
import { decodeBase64UrlJson, encodeBase64UrlJson } from '../../../../../shared/base64url-json.ts';
import { isJsonObject } from '../../../../../shared/json-helpers.ts';
import type { SelectedCandidate, UsageEntry } from '../../../common/facts.ts';
import { openaiInternalErrorPayload } from '../../../common/lib/error-envelope.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import type { Deferred, ProducerScope, Result } from '@floway-dev/pipeline';
import {
  sumBillableUsage,
  type JsonObject,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import {
  createRandomOpenAIResponsesItemId,
  isOpenAIResponsesCompactionItem,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type ClientOpenAIResponsesCompaction,
  type ClientOpenAIResponsesUsage,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { toInternalDebugError, type ProtocolError, type UpstreamOutcome } from '@floway-dev/upstream';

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

// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2384-L2429
const completeClientCompactionUsage = (
  usage: OpenAIResponsesResultEx['usage'] | undefined,
): ClientOpenAIResponsesUsage => {
  if (usage == null) {
    return {
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    };
  }
  const inputTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
  const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;
  const totalTokens = typeof usage.total_tokens === 'number' ? usage.total_tokens : inputTokens + outputTokens;
  return {
    ...usage,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: totalTokens,
    input_tokens_details: usage.input_tokens_details ?? { cached_tokens: 0 },
    output_tokens_details: usage.output_tokens_details ?? { reasoning_tokens: 0 },
  };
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
  usage: completeClientCompactionUsage(upstream.usage),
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

// --- Shared Compaction Orchestration Engine (used by both `compact-trigger` & `dispatch-compact`) ---

const ERROR_HTTP_STATUS = new Map<string, number>([
  ['invalid_request_error', 400],
  ['invalid_prompt', 400],
  ['authentication_error', 401],
  ['invalid_api_key', 401],
  ['permission_error', 403],
  ['not_found_error', 404],
  ['conflict_error', 409],
  ['unprocessable_entity_error', 422],
  ['rate_limit_error', 429],
  ['rate_limit_exceeded', 429],
  ['insufficient_quota', 429],
  ['server_error', 500],
  ['internal_error', 500],
  ['api_error', 500],
  ['overloaded_error', 503],
]);

// https://github.com/openai/openai-node/blob/b579bcb3e586d22269ffe6fe504653a0e05acbe8/src/core/error.ts#L60-L94
export const openAIResponsesErrorHttpStatus = (notification: JsonObject): number => {
  const payload = isJsonObject(notification.error) ? notification.error : notification;
  const details = isJsonObject(payload.provider_specific_fields) ? payload.provider_specific_fields : undefined;
  for (const classification of [payload.code, payload.type, details?.code, details?.type]) {
    if (typeof classification !== 'string') continue;
    const status = ERROR_HTTP_STATUS.get(classification);
    if (status !== undefined) return status;
  }
  return 502;
};

export const protocolErrorFromOpenAIResponsesStreamError = (
  err: ProtocolStreamError<HttpStreamError>,
): ProtocolError => {
  if (err.kind === 'protocol' && err.event !== undefined) {
    const rawNotification = err.event.notification;
    if (isJsonObject(rawNotification) && rawNotification.type === 'error') {
      const { sequence_number: _seq, ...body } = rawNotification;
      return {
        source: 'upstream',
        status: openAIResponsesErrorHttpStatus(rawNotification),
        body,
      };
    }
    const rawFailed = err.event.failed;
    if (
      isJsonObject(rawFailed)
      && rawFailed.type === 'response.failed'
      && isJsonObject(rawFailed.response)
      && isJsonObject(rawFailed.response.error)
    ) {
      return {
        source: 'upstream',
        status: openAIResponsesErrorHttpStatus(rawFailed.response.error),
        body: { error: rawFailed.response.error },
      };
    }
  }

  const cause = err.kind === 'transport' ? new Error(err.message, { cause: err.cause }) : err.cause;
  return {
    source: 'upstream',
    status: 502,
    body: openaiInternalErrorPayload(toInternalDebugError(cause)),
  };
};

export const compactionAbortedError: ProtocolError = {
  source: 'local',
  status: 499,
  body: { error: { type: 'cancelled', message: 'Request aborted.' } },
};

const upstreamCompactionAnomalyError = (message: string): ProtocolError => ({
  source: 'upstream',
  status: 502,
  body: {
    error: {
      type: 'server_error',
      message,
    },
  },
});

export interface OpenAIResponsesChildAnswer {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiResponses'>;
  readonly selectedCandidate?: SelectedCandidate;
  readonly usage?: Deferred<readonly UsageEntry[]>;
}

export type CompactionTurnResult =
  | {
    readonly kind: 'ok';
    readonly http: HttpResponseFact | null;
    readonly selectedCandidate: SelectedCandidate | undefined;
    readonly response: OpenAIResponsesResultEx;
    readonly usageEntries: readonly UsageEntry[];
  }
  | {
    readonly kind: 'error';
    readonly http: HttpResponseFact | null;
    readonly selectedCandidate: SelectedCandidate | undefined;
    readonly error: ProtocolError;
    readonly usageEntries: readonly UsageEntry[];
  };

export type CompactionOrchestrationResult<T> =
  | {
    readonly kind: 'ok';
    readonly http: HttpResponseFact | null;
    readonly selectedCandidate: SelectedCandidate | undefined;
    readonly value: T;
    readonly usageEntries: readonly UsageEntry[];
  }
  | {
    readonly kind: 'error';
    readonly http: HttpResponseFact | null;
    readonly selectedCandidate: SelectedCandidate | undefined;
    readonly error: ProtocolError;
    readonly usageEntries: readonly UsageEntry[];
  };

type CompactionScope = Pick<ProducerScope<object>, 'signal' | 'log' | 'read' | 'abort'>;

// Awaits and collects a single inner OpenAI Responses turn, guaranteeing
// `scope.abort(call).discard()` runs on every exit path so the calling stage
// holds `N === 0` before retrying or returning an in-place answer.
export const collectOpenAIResponsesCompactionTurn = async (
  call: Promise<OpenAIResponsesChildAnswer>,
  scope: CompactionScope,
  maxBytes?: number,
): Promise<CompactionTurnResult> => {
  let answer: OpenAIResponsesChildAnswer;
  try {
    answer = await call;
  } catch (panic) {
    scope.abort(call, panic).discard();
    throw panic;
  }

  try {
    if (answer.outcome.kind === 'error') {
      const usageEntries = answer.usage !== undefined ? await scope.read(answer.usage) : [];
      return {
        kind: 'error',
        http: answer.http,
        selectedCandidate: answer.selectedCandidate,
        error: answer.outcome.error,
        usageEntries,
      };
    }

    if (answer.outcome.kind === 'result') {
      const usageEntries = answer.usage !== undefined ? await scope.read(answer.usage) : [];
      return {
        kind: 'ok',
        http: answer.http,
        selectedCandidate: answer.selectedCandidate,
        response: answer.outcome.value,
        usageEntries,
      };
    }

    const collected = await collectOpenAIResponsesEventStream(
      scope.read(answer.outcome.stream),
      maxBytes,
    );
    // Phase-1 abort fires the child turn's AbortSignal immediately after stream
    // collection stops (including early overflow on a hanging upstream) while
    // keeping `answer.usage` alive in custody until `scope.read` settles.
    scope.abort(call);
    const usageEntries = answer.usage !== undefined ? await scope.read(answer.usage) : [];
    if (!collected.ok) {
      return {
        kind: 'error',
        http: answer.http,
        selectedCandidate: answer.selectedCandidate,
        error: scope.signal.aborted
          ? compactionAbortedError
          : protocolErrorFromOpenAIResponsesStreamError(collected.error),
        usageEntries,
      };
    }

    return {
      kind: 'ok',
      http: answer.http,
      selectedCandidate: answer.selectedCandidate,
      response: collected.response,
      usageEntries,
    };
  } finally {
    scope.abort(call).discard();
  }
};

export interface RunCompactionShimOptions {
  readonly payload: CanonicalOpenAIResponsesPayload;
  readonly runTurn: (payload: CanonicalOpenAIResponsesPayload) => Promise<CompactionTurnResult>;
  readonly scope: CompactionScope;
}

// Summarizes conversation history via a cache-sharing user turn and retries
// once with the legacy system-prompt summarizer if the first turn closes with
// empty assistant text. Upstream anomalies become failover-able `ProtocolError`
// outcomes (`source: 'upstream'`, `status: 502`) rather than panicking.
export const runOpenAIResponsesCompactionShim = async (
  options: RunCompactionShimOptions,
): Promise<CompactionOrchestrationResult<OpenAIResponsesResultEx>> => {
  const { payload, runTurn, scope } = options;
  const historyItems = payload.input.filter(item => item.type !== 'compaction_trigger');
  const runGenerate = (input: CanonicalOpenAIResponsesInputItem[]) => runTurn({
    ...payload,
    input,
    store: false,
  });

  const first = await runGenerate([
    ...historyItems,
    summarizationUserMessage(CACHE_SHARING_SUMMARIZATION_PROMPT),
  ]);
  if (first.kind === 'error') {
    return {
      kind: 'error',
      http: first.http,
      selectedCandidate: first.selectedCandidate,
      error: first.error,
      usageEntries: combineUsageEntries(first.usageEntries),
    };
  }

  const firstText = summaryTextFromOutput(first.response.output);
  if (firstText.trim().length > 0) {
    return {
      kind: 'ok',
      http: first.http,
      selectedCandidate: first.selectedCandidate,
      value: buildCompactionEnvelope(
        createRandomOpenAIResponsesItemId('compaction'),
        firstText,
        first.response,
      ),
      usageEntries: combineUsageEntries(first.usageEntries),
    };
  }

  if (scope.signal.aborted) {
    return {
      kind: 'error',
      http: first.http,
      selectedCandidate: first.selectedCandidate,
      error: compactionAbortedError,
      usageEntries: combineUsageEntries(first.usageEntries),
    };
  }

  scope.log.warn('Floway: OpenAI Responses compact shim cache-sharing summarization returned no assistant text; retrying with the legacy system-prompt summarizer');

  const fallback = await runGenerate([
    compactorSystemMessage(),
    ...historyItems,
    summarizationUserMessage('<system-reminder>Produce the handoff summary now per the instructions above.</system-reminder>'),
  ]);
  const combinedEntries = combineUsageEntries([...first.usageEntries, ...fallback.usageEntries]);
  if (fallback.kind === 'error') {
    return {
      kind: 'error',
      http: fallback.http,
      selectedCandidate: fallback.selectedCandidate,
      error: fallback.error,
      usageEntries: combinedEntries,
    };
  }

  const fallbackText = summaryTextFromOutput(fallback.response.output);
  if (fallbackText.trim().length === 0) {
    return {
      kind: 'error',
      http: fallback.http,
      selectedCandidate: fallback.selectedCandidate,
      error: upstreamCompactionAnomalyError(
        'OpenAI Responses compact shim: the summarization turn closed with no assistant text to summarize.',
      ),
      usageEntries: combinedEntries,
    };
  }

  const combinedResponseUsage = sumResponseUsage(first.response.usage, fallback.response.usage);
  const combinedResponse: OpenAIResponsesResultEx = {
    ...fallback.response,
    ...(combinedResponseUsage === undefined ? {} : { usage: combinedResponseUsage }),
  };
  return {
    kind: 'ok',
    http: fallback.http,
    selectedCandidate: fallback.selectedCandidate,
    value: buildCompactionEnvelope(
      createRandomOpenAIResponsesItemId('compaction'),
      fallbackText,
      combinedResponse,
    ),
    usageEntries: combinedEntries,
  };
};

export interface RunCompactionDecryptOptions<
  TResult extends {
    readonly output: readonly OpenAIResponsesOutputItemEx[];
    readonly usage?: OpenAIResponsesResultEx['usage'];
  },
> {
  readonly model: string;
  readonly nativeResult: TResult;
  readonly nativeHttp: HttpResponseFact | null;
  readonly nativeSelectedCandidate: SelectedCandidate | undefined;
  readonly initialUsageEntries: readonly UsageEntry[];
  readonly runReplayTurn: (payload: CanonicalOpenAIResponsesPayload) => Promise<CompactionTurnResult>;
  readonly scope: CompactionScope;
}

// Replays every native encrypted compaction item to obtain plaintext handoff
// text encoded in Floway's portable shim payload format. Upstream anomalies
// (empty replay output or missing compaction items) return failover-able 502
// `ProtocolError` outcomes instead of throwing panics.
export const runOpenAIResponsesCompactionDecrypt = async <
  TResult extends {
    readonly output: readonly OpenAIResponsesOutputItemEx[];
    readonly usage?: OpenAIResponsesResultEx['usage'];
  },
>(
  options: RunCompactionDecryptOptions<TResult>,
): Promise<CompactionOrchestrationResult<TResult>> => {
  const {
    model,
    nativeResult,
    nativeHttp,
    nativeSelectedCandidate,
    initialUsageEntries,
    runReplayTurn,
    scope,
  } = options;

  let responseUsage = nativeResult.usage;
  const accumulatedUsage: UsageEntry[] = [...initialUsageEntries];
  let sawCompaction = false;
  const output: OpenAIResponsesOutputItemEx[] = [];

  for (const item of nativeResult.output) {
    if (!isOpenAIResponsesCompactionItem(item) || typeof item.encrypted_content !== 'string') {
      output.push(item);
      continue;
    }
    sawCompaction = true;
    if (scope.signal.aborted) {
      return {
        kind: 'error',
        http: nativeHttp,
        selectedCandidate: nativeSelectedCandidate,
        error: compactionAbortedError,
        usageEntries: combineUsageEntries(accumulatedUsage),
      };
    }

    const replay = await runReplayTurn({
      model,
      input: [
        {
          type: 'message',
          role: 'system',
          content: [{ type: 'input_text', text: EXACT_REPEAT_PREFIX }],
        },
        item as CanonicalOpenAIResponsesInputItem,
        {
          type: 'message',
          role: 'system',
          content: [{ type: 'input_text', text: EXACT_REPEAT_SUFFIX }],
        },
      ],
      store: false,
    });
    accumulatedUsage.push(...replay.usageEntries);
    if (replay.kind === 'error') {
      return {
        kind: 'error',
        http: replay.http,
        selectedCandidate: replay.selectedCandidate,
        error: replay.error,
        usageEntries: combineUsageEntries(accumulatedUsage),
      };
    }

    const text = summaryTextFromOutput(replay.response.output);
    if (text.length === 0) {
      return {
        kind: 'error',
        http: replay.http,
        selectedCandidate: replay.selectedCandidate,
        error: upstreamCompactionAnomalyError(
          'OpenAI Responses compact decryption: the replay turn closed with no assistant text.',
        ),
        usageEntries: combineUsageEntries(accumulatedUsage),
      };
    }

    responseUsage = sumResponseUsage(responseUsage, replay.response.usage);
    output.push({
      ...item,
      encrypted_content: encodeShimCompactionPayload(text),
    });
  }

  if (!sawCompaction) {
    return {
      kind: 'error',
      http: nativeHttp,
      selectedCandidate: nativeSelectedCandidate,
      error: upstreamCompactionAnomalyError(
        'OpenAI Responses compact decryption: native compaction returned no compaction output item.',
      ),
      usageEntries: combineUsageEntries(accumulatedUsage),
    };
  }

  return {
    kind: 'ok',
    http: nativeHttp,
    selectedCandidate: nativeSelectedCandidate,
    value: {
      ...nativeResult,
      output,
      ...(responseUsage === undefined ? {} : { usage: responseUsage }),
    },
    usageEntries: combineUsageEntries(accumulatedUsage),
  };
};
