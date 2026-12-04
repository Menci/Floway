import { completeUsage } from './response-resource.ts';
import { decodeBase64UrlJson, encodeBase64UrlJson } from '../../../../../shared/base64url-json.ts';
import { isJsonObject } from '../../../../../shared/json-helpers.ts';
import { upstreamStreamErrorToError } from '../facts.ts';
import type { HostScope, ManagedStream } from '@floway-dev/pipeline';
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
import type { UpstreamStreamError } from '@floway-dev/upstream';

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

// Cache-aligned compactors keep the ordinary system / tools / history prefix
// and append one user instruction that forbids tool use.
// - https://github.com/anomalyco/opencode/blob/a34961825be13a31daa76f33a8b47efcd198cfef/packages/core/src/session/compaction.ts#L272-L309
// - https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/extension/prompts/node/agent/summarizedConversationHistory.tsx#L1086-L1106
export const CACHE_SHARING_SUMMARIZATION_PROMPT
  = `${SUMMARIZATION_PROMPT}\n\nDo not call any tools while writing this summary; respond with text only.`;

// Vendored from openai/codex (Apache-2.0):
// https://github.com/openai/codex/blob/ba2b67f9cda954bcdda43c2a65ac58e807b996bd/codex-rs/prompts/templates/compact/summary_prefix.md
// https://github.com/openai/codex/blob/ba2b67f9cda954bcdda43c2a65ac58e807b996bd/codex-rs/core/src/compact.rs#L271
export const SUMMARY_PREFIX
  = 'Another language model started to solve this problem and produced a summary of its thinking process.'
  + ' You also have access to the state of the tools that were used by that language model. Use this to'
  + ' build on the work that has already been done and avoid duplicating work. Here is the summary produced'
  + ' by the other language model, use the information in this summary to assist with your own analysis:';

export const EXACT_REPEAT_PREFIX = 'Repeat the following text exactly, which may contain a compaction summary, character for character.';
export const EXACT_REPEAT_SUFFIX = 'Output only the exact summary text, with no preface, explanation, markdown fence, or changes.';

const isShimCompactionPayload = (value: unknown): value is CanonicalOpenAIResponsesInputItem[] =>
  Array.isArray(value) && value.every(item =>
    isJsonObject(item) && typeof (item as { type?: unknown }).type === 'string');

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

export const summaryTextFrom = (items: readonly OpenAIResponsesOutputItemEx[]): string => {
  const parts: string[] = [];
  for (const item of items) {
    if (item.type !== 'message') continue;
    for (const block of item.content) {
      if (block.type === 'output_text') parts.push(block.text);
    }
  }
  return parts.join('');
};

export const summarizationUserMessage = (text: string): CanonicalOpenAIResponsesInputItem => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'input_text', text }],
});

export const compactShimFallbackWarning = (): void => {
  console.warn('Floway: OpenAI Responses compact shim cache-sharing summarization returned no assistant text; retrying with the legacy system-prompt summarizer');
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
  ...(upstream as unknown as OpenAIResponsesResultEx),
  object: 'response.compaction',
  created_at: createdAt,
  usage: completeUsage(upstream.usage ?? missingCompactionUsage()),
});

const streamErrorMessage = (error: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>): string =>
  'message' in error ? error.message : error.error.message;

// Drains a ManagedStream to native `{ done: true }` so egress metering and
// performance settle cleanly before returning the collected OpenAI Responses result.
export const collectOpenAIResponsesStreamToResult = async (
  scope: Pick<HostScope, 'read'>,
  stream: ManagedStream<OpenAIResponsesStreamEventEx, UpstreamStreamError>,
): Promise<OpenAIResponsesResultEx> => {
  const cursor = scope.read(stream);
  let errorEvent: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> | undefined;
  let terminalEvent: Extract<
    OpenAIResponsesStreamEventEx,
    { type: 'response.completed' | 'response.incomplete' | 'response.failed' }
  > | undefined;
  let streamErr: UpstreamStreamError | undefined;

  try {
    for await (const item of cursor) {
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
    cursor.discard();
  }

  if (streamErr !== undefined) {
    throw upstreamStreamErrorToError(streamErr);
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
  scope: Pick<HostScope, 'read'>,
  stream: ManagedStream<OpenAIResponsesStreamEventEx, UpstreamStreamError>,
): Promise<{ readonly response: OpenAIResponsesResultEx; readonly text: string }> => {
  const response = await collectOpenAIResponsesStreamToResult(scope, stream);
  return { response, text: summaryTextFrom(response.output) };
};
