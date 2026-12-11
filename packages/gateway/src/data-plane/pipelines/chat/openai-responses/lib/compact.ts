import { openaiResponsesInputError } from './encode-http.ts';
import {
  lowerAgentMessageContent,
  lowerStandaloneToolOutputContent,
} from './items.ts';
import { completeUsage } from './response-resource.ts';
import { sumOpenAIResponsesUsage } from './usage.ts';
import { decodeBase64UrlJson, encodeBase64UrlJson } from '../../../../../shared/base64url-json.ts';
import { isJsonObject } from '../../../../../shared/json-helpers.ts';
import {
  operationStreamErrorToError,
  type GatewayCoreOutput,
  type UpstreamTranslationMeta,
} from '../../../common/index.ts';
import {
  createStream,
  err,
  ok,
  type Result,
  type Scope,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import { isOpenAIErrorBody, type OpenAIErrorBody } from '@floway-dev/protocols/common';
import {
  createRandomOpenAIResponsesItemId,
  isOpenAIResponsesCompactionItem,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  openaiResponsesResultToEvents,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type ClientOpenAIResponsesCompaction,
  type OpenAIResponsesCompactionItem,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesErrorBody,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStoredItem,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  hasFlag,
  type FlagId,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationErrorResponse,
  type OperationStreamError,
} from '@floway-dev/upstream';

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

// Cache-aligned compactors keep the ordinary system / tools / history prefix
// and append one user instruction that forbids tool use.
// - https://github.com/anomalyco/opencode/blob/a34961825be13a31daa76f33a8b47efcd198cfef/packages/core/src/session/compaction.ts#L272-L309
// - https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/extension/prompts/node/agent/summarizedConversationHistory.tsx#L1086-L1106
const CACHE_SHARING_SUMMARIZATION_PROMPT
  = `${SUMMARIZATION_PROMPT}\n\nDo not call any tools while writing this summary; respond with text only.`;

// Vendored from openai/codex (Apache-2.0):
// https://github.com/openai/codex/blob/ba2b67f9cda954bcdda43c2a65ac58e807b996bd/codex-rs/prompts/templates/compact/summary_prefix.md
// https://github.com/openai/codex/blob/ba2b67f9cda954bcdda43c2a65ac58e807b996bd/codex-rs/core/src/compact.rs#L271
const SUMMARY_PREFIX
  = 'Another language model started to solve this problem and produced a summary of its thinking process.'
  + ' You also have access to the state of the tools that were used by that language model. Use this to'
  + ' build on the work that has already been done and avoid duplicating work. Here is the summary produced'
  + ' by the other language model, use the information in this summary to assist with your own analysis:';

const EXACT_REPEAT_PREFIX = 'Repeat the following text exactly, which may contain a compaction summary, character for character.';
const EXACT_REPEAT_SUFFIX = 'Output only the exact summary text, with no preface, explanation, markdown fence, or changes.';

const isShimCompactionPayload = (value: unknown): value is CanonicalOpenAIResponsesInputItem[] =>
  Array.isArray(value) && value.every(item =>
    isJsonObject(item) && typeof (item as { type?: unknown }).type === 'string');

export const isOpenAIResponsesCompactShimItem = (
  item: { readonly type: string; readonly encrypted_content?: unknown },
): boolean =>
  isOpenAIResponsesCompactionItem(item)
  && typeof item.encrypted_content === 'string'
  && isShimCompactionPayload(decodeBase64UrlJson(item.encrypted_content));

const encodeShimCompactionPayload = (text: string): string =>
  encodeBase64UrlJson([{
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text }],
  } satisfies CanonicalOpenAIResponsesInputItem]);

export const expandShimCompactionItems = <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload, 'input'>,
>(payload: TPayload): TPayload => {
  const rewritten: CanonicalOpenAIResponsesInputItem[] = [];
  let changed = false;
  for (const item of payload.input) {
    if (!isOpenAIResponsesCompactionItem(item)) {
      rewritten.push(item);
      continue;
    }
    const encryptedContent = (item as { encrypted_content?: unknown }).encrypted_content;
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

export const containsCompactionTrigger = (input: readonly CanonicalOpenAIResponsesInputItem[]): boolean =>
  input.some(item => item.type === 'compaction_trigger');

const summaryTextFrom = (items: readonly OpenAIResponsesOutputItemEx[]): string => {
  const parts: string[] = [];
  for (const item of items) {
    if (item.type !== 'message') continue;
    for (const block of item.content) {
      if (block.type === 'output_text') parts.push(block.text);
    }
  }
  return parts.join('');
};

const summarizationUserMessage = (text: string): CanonicalOpenAIResponsesInputItem => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'input_text', text }],
});

const compactShimFallbackWarning = (): void => {
  console.warn('Floway: OpenAI Responses compact shim cache-sharing summarization returned no assistant text; retrying with the legacy system-prompt summarizer');
};

const buildCompactionEnvelope = (
  cmpId: string,
  summaryText: string,
  upstream: OpenAIResponsesResultEx,
): OpenAIResponsesResultEx => {
  const encryptedContent = encodeShimCompactionPayload(`${SUMMARY_PREFIX}\n${summaryText}`);
  const compactionItem: OpenAIResponsesCompactionItem = {
    type: 'compaction',
    id: cmpId,
    encrypted_content: encryptedContent,
  };
  return {
    ...upstream,
    id: `resp_compact_shim_${crypto.randomUUID()}`,
    object: 'response.compaction',
    output: [compactionItem],
  };
};

// `Usage` requires the three totals, and `CompactResource.usage` has no `null`
// alternative. An upstream that states no usage leaves us unable to answer.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L2384-L2429
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L3935-L4008
const missingCompactionUsage = (): never => {
  throw new TypeError('OpenAI Responses compaction upstream reported no token usage; the compaction resource requires it');
};

export const completeOpenAIResponsesCompaction = (
  upstream: OpenAIResponsesCompactionResultEx,
  createdAt: number,
): ClientOpenAIResponsesCompaction => ({
  ...upstream,
  object: 'response.compaction',
  created_at: createdAt,
  usage: completeUsage(upstream.usage ?? missingCompactionUsage()),
});

const streamErrorMessage = (error: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>): string =>
  'message' in error ? error.message : error.error.message;

// Drains a Stream to native `{ done: true }` so target metering and
// performance settle cleanly before returning the collected OpenAI Responses result.
const collectOpenAIResponsesStreamToResult = async (
  scope: Pick<Scope, 'open'>,
  stream: Stream<OpenAIResponsesStreamEventEx, OperationStreamError>,
): Promise<OpenAIResponsesResultEx> => {
  const reader = scope.open(stream);
  let errorEvent: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> | undefined;
  let terminalEvent: Extract<
    OpenAIResponsesStreamEventEx,
    { type: 'response.completed' | 'response.incomplete' | 'response.failed' }
  > | undefined;
  let streamErr: OperationStreamError | undefined;

  try {
    for await (const item of reader) {
      if (!item.ok) {
        streamErr = item.error;
        break;
      }
      const event = item.value;
      if (event.type === 'error') {
        errorEvent = event;
      } else if (
        terminalEvent === undefined
        && (event.type === 'response.completed'
          || event.type === 'response.incomplete'
          || event.type === 'response.failed')
      ) {
        terminalEvent = event;
      }
    }
  } finally {
    reader.discard();
  }

  if (streamErr !== undefined) {
    throw operationStreamErrorToError(streamErr);
  }
  if (terminalEvent !== undefined) {
    if (terminalEvent.type === 'response.failed' && errorEvent !== undefined) {
      throw new Error(streamErrorMessage(errorEvent), { cause: errorEvent });
    }
    return terminalEvent.response;
  }
  if (errorEvent !== undefined) {
    throw new Error(streamErrorMessage(errorEvent), { cause: errorEvent });
  }
  throw new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE);
};

export const collectSummaryTurnFromStream = async (
  scope: Pick<Scope, 'open'>,
  stream: Stream<OpenAIResponsesStreamEventEx, OperationStreamError>,
): Promise<{ readonly response: OpenAIResponsesResultEx; readonly text: string }> => {
  const response = await collectOpenAIResponsesStreamToResult(scope, stream);
  return { response, text: summaryTextFrom(response.output) };
};

type OpenAIResponsesCompactAttemptOutput = GatewayCoreOutput<'openaiResponses'> & {
  readonly upstreamTranslation?: UpstreamTranslationMeta;
};

export const toCompactErrorOutcome = (
  outcome: OperationErrorResponse<OpenAIResponsesErrorBody> & {
    readonly upstreamTranslation?: UpstreamTranslationMeta;
  },
): OperationErrorResponse<OpenAIErrorBody> & {
  readonly upstreamTranslation?: UpstreamTranslationMeta;
} => {
  if (outcome.response.ok) {
    throw new Error('Invariant broken: OperationErrorResponse carried an ok Result');
  }
  const translation = outcome.upstreamTranslation === undefined
    ? {}
    : { upstreamTranslation: outcome.upstreamTranslation };
  const error = outcome.response.error;
  if (error.kind !== 'protocol') {
    return {
      'outbound.http.head': outcome['outbound.http.head'],
      response: err(error),
      ...translation,
    };
  }
  return {
    'outbound.http.head': outcome['outbound.http.head'],
    response: err(isOpenAIErrorBody(error.error)
      ? { kind: 'protocol', error: error.error }
      : { kind: 'raw', body: { kind: 'json', value: error.error } }),
    ...translation,
  };
};

export const syntheticStreamFromResult = <S>(
  scope: StageScope<S>,
  result: OpenAIResponsesResultEx,
  terminal?: 'response.completed',
): Stream<OpenAIResponsesStreamEventEx, OperationStreamError> =>
  createStream(scope, producer =>
    (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
      for (const frame of openaiResponsesResultToEvents(result, {
        genericOutputItems: true,
        ...(terminal !== undefined ? { terminal } : {}),
      })) {
        if (producer.signal.aborted) return;
        yield ok(frame.event);
      }
    })());

// Runs a generate-mode compaction simulation (cache-sharing prefix first,
// falling back once to the legacy system-prompt summarizer when textless).
// Explicitly cancels every child call so the caller owns zero lingering calls.
export const runSimulatedCompaction = async (args: {
  readonly originalPayload: CanonicalOpenAIResponsesPayload;
  readonly scope: Pick<Scope, 'open' | 'cancel'>;
  readonly runGenerate: (payload: CanonicalOpenAIResponsesPayload) => Promise<OpenAIResponsesCompactAttemptOutput>;
}): Promise<
  | {
    readonly kind: 'ok';
    readonly head: Result<HttpResponseHead, HttpTransportFailure>;
    readonly result: OpenAIResponsesResultEx;
    readonly upstreamTranslation?: UpstreamTranslationMeta;
  }
  | {
    readonly kind: 'error';
    readonly outcome: OperationErrorResponse<OpenAIResponsesErrorBody> & {
      readonly upstreamTranslation?: UpstreamTranslationMeta;
    };
  }
> => {
  const { originalPayload, scope, runGenerate } = args;
  const historyItems = originalPayload.input.filter(item => item.type !== 'compaction_trigger');

  const callGenerate = async (
    input: CanonicalOpenAIResponsesInputItem[],
  ): Promise<
    | {
      readonly kind: 'turn';
      readonly head: Result<HttpResponseHead, HttpTransportFailure>;
      readonly response: OpenAIResponsesResultEx;
      readonly text: string;
      readonly upstreamTranslation?: UpstreamTranslationMeta;
    }
    | {
      readonly kind: 'error';
      readonly outcome: OperationErrorResponse<OpenAIResponsesErrorBody> & {
        readonly upstreamTranslation?: UpstreamTranslationMeta;
      };
    }
  > => {
    const call = runGenerate({ ...originalPayload, input, store: false });
    try {
      const res = await call;
      const translation = res.upstreamTranslation === undefined
        ? {}
        : { upstreamTranslation: res.upstreamTranslation };
      if (!res.response.ok) {
        return {
          kind: 'error',
          outcome: {
            'outbound.http.head': res['outbound.http.head'],
            response: res.response,
            ...translation,
          },
        };
      }
      const turn = await collectSummaryTurnFromStream(scope, res.response.value);
      return {
        kind: 'turn',
        head: res['outbound.http.head'],
        response: turn.response,
        text: turn.text,
        ...translation,
      };
    } finally {
      scope.cancel(call);
    }
  };

  const turn1 = await callGenerate([
    ...historyItems,
    summarizationUserMessage(CACHE_SHARING_SUMMARIZATION_PROMPT),
  ]);
  if (turn1.kind === 'error') return turn1;
  if (turn1.text.trim().length > 0) {
    return {
      kind: 'ok',
      head: turn1.head,
      result: buildCompactionEnvelope(
        createRandomOpenAIResponsesItemId('compaction'),
        turn1.text,
        turn1.response,
      ),
      ...(turn1.upstreamTranslation === undefined ? {} : { upstreamTranslation: turn1.upstreamTranslation }),
    };
  }

  compactShimFallbackWarning();

  const compactorSystemMessage: CanonicalOpenAIResponsesInputItem = {
    type: 'message',
    role: 'system',
    content: [{ type: 'input_text', text: SUMMARIZATION_PROMPT }],
  };
  const turn2 = await callGenerate([
    compactorSystemMessage,
    ...historyItems,
    summarizationUserMessage('<system-reminder>Produce the handoff summary now per the instructions above.</system-reminder>'),
  ]);
  if (turn2.kind === 'error') return turn2;
  if (turn2.text.trim().length === 0) {
    throw new Error('OpenAI Responses compact shim: the summarization turn closed no assistant text to summarize');
  }

  const combinedUsage = sumOpenAIResponsesUsage(turn1.response.usage, turn2.response.usage);
  const combinedResponse: OpenAIResponsesResultEx = {
    ...turn2.response,
    ...(combinedUsage === undefined ? {} : { usage: combinedUsage }),
  };
  return {
    kind: 'ok',
    head: turn2.head,
    result: buildCompactionEnvelope(
      createRandomOpenAIResponsesItemId('compaction'),
      turn2.text,
      combinedResponse,
    ),
    ...(turn2.upstreamTranslation === undefined ? {} : { upstreamTranslation: turn2.upstreamTranslation }),
  };
};

// Replays every opaque compaction item from a native compaction response through
// the same model to recover plaintext and re-pack it into our portable base64url
// container. Cancels every replay child call cleanly before returning.
export const runDecryptCompactionOutput = async <
  TItem extends OpenAIResponsesStoredItem,
  TResult extends { readonly output: readonly TItem[]; readonly usage?: OpenAIResponsesResultEx['usage'] },
>(args: {
  readonly nativeResult: TResult & { readonly output: readonly TItem[] };
  readonly scope: Pick<Scope, 'open' | 'cancel'>;
  readonly runReplay: (payload: CanonicalOpenAIResponsesPayload) => Promise<OpenAIResponsesCompactAttemptOutput>;
}): Promise<
  | {
    readonly kind: 'ok';
    readonly result: Omit<TResult, 'output'> & { output: (TItem | OpenAIResponsesCompactionItem)[] };
    readonly upstreamTranslation?: UpstreamTranslationMeta;
  }
  | {
    readonly kind: 'error';
    readonly outcome: OperationErrorResponse<OpenAIResponsesErrorBody> & {
      readonly upstreamTranslation?: UpstreamTranslationMeta;
    };
  }
> => {
  const { nativeResult, scope, runReplay } = args;
  let usage = nativeResult.usage;
  let sawCompaction = false;
  let lastTranslation: UpstreamTranslationMeta | undefined;
  const output: (TItem | OpenAIResponsesCompactionItem)[] = [];

  for (const item of nativeResult.output) {
    if (!isOpenAIResponsesCompactionItem(item) || typeof item.encrypted_content !== 'string') {
      output.push(item);
      continue;
    }
    sawCompaction = true;
    const replayPayload: CanonicalOpenAIResponsesPayload = {
      input: [
        { type: 'message', role: 'system', content: [{ type: 'input_text', text: EXACT_REPEAT_PREFIX }] },
        item,
        { type: 'message', role: 'system', content: [{ type: 'input_text', text: EXACT_REPEAT_SUFFIX }] },
      ],
      store: false,
    };
    const call = runReplay(replayPayload);
    let replayResponse: OpenAIResponsesResultEx;
    let text: string;
    try {
      const res = await call;
      if (res.upstreamTranslation !== undefined) lastTranslation = res.upstreamTranslation;
      if (!res.response.ok) {
        return {
          kind: 'error',
          outcome: {
            'outbound.http.head': res['outbound.http.head'],
            response: res.response,
            ...(res.upstreamTranslation === undefined ? {} : { upstreamTranslation: res.upstreamTranslation }),
          },
        };
      }
      ({ response: replayResponse, text } = await collectSummaryTurnFromStream(scope, res.response.value));
    } finally {
      scope.cancel(call);
    }

    if (text.length === 0) {
      throw new Error('OpenAI Responses compact decryption: the replay turn closed no assistant text');
    }
    usage = sumOpenAIResponsesUsage(usage, replayResponse.usage);
    output.push({
      ...item,
      encrypted_content: encodeShimCompactionPayload(text),
    });
  }

  if (!sawCompaction) {
    throw new Error('OpenAI Responses compact decryption: native compaction returned no compaction output item');
  }

  return {
    kind: 'ok',
    result: {
      ...nativeResult,
      output,
      ...(usage === undefined ? {} : { usage }),
    },
    ...(lastTranslation === undefined ? {} : { upstreamTranslation: lastTranslation }),
  };
};

export const lowerCompactInputShims = (
  payload: CanonicalOpenAIResponsesPayload,
  model: { readonly enabledFlags: readonly FlagId[] },
): { readonly ok: true; readonly payload: CanonicalOpenAIResponsesPayload } | { readonly ok: false; readonly outcome: OperationErrorResponse<OpenAIErrorBody> } => {
  let input = payload.input;

  if (
    hasFlag(model, 'openai-responses-agent-message-shim')
    && input.some(item => item.type === 'agent_message')
  ) {
    const lowered: CanonicalOpenAIResponsesInputItem[] = [];
    for (const item of input) {
      if (item.type !== 'agent_message') {
        lowered.push(item);
        continue;
      }
      const result = lowerAgentMessageContent(item);
      if (!result.ok) {
        return { ok: false, outcome: openaiResponsesInputError({ message: result.message, param: result.param }) };
      }
      lowered.push({ type: 'message', role: 'user', content: result.content });
    }
    input = lowered;
  }

  if (
    hasFlag(model, 'openai-responses-standalone-tool-output-shim')
    && input.some(item => item.type === 'function_call_output' && item.call_id == null)
  ) {
    const lowered: CanonicalOpenAIResponsesInputItem[] = [];
    for (const [index, item] of input.entries()) {
      if (item.type !== 'function_call_output' || item.call_id != null) {
        lowered.push(item);
        continue;
      }
      const result = lowerStandaloneToolOutputContent(item, index);
      if (!result.ok) {
        return { ok: false, outcome: openaiResponsesInputError({ message: result.message, param: result.param }) };
      }
      lowered.push({ type: 'message', role: 'user', content: result.content });
    }
    input = lowered;
  }

  const nextPayload = input === payload.input ? payload : { ...payload, input };
  const expanded = expandShimCompactionItems(nextPayload);
  return { ok: true, payload: expanded };
};
