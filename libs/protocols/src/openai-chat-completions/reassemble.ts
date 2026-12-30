import { captureExtras } from '../common/reassemble-extras.ts';
import { isOpenAIChatCompletionsErrorEvent, openaiChatCompletionsErrorPayloadMessage } from './errors.ts';
import type { OpenAIChatCompletionsChoiceNonStreaming, OpenAIChatCompletionsChoiceNonStreamingEx, OpenAIChatCompletionsDelta, OpenAIChatCompletionsAssistantDeltaEx, OpenAIChatCompletionsAssistantOutputMessageEx, OpenAIChatCompletionsFinishReason, OpenAIChatCompletionsResultEx, OpenAIChatCompletionsStreamEventEx, OpenAIChatCompletionsToolCall, OpenAIChatCompletionsAudio, OpenAIChatCompletionsLogprobs } from './index.ts';
import {
  isJsonNumber,
  isJsonObject,
  jsonNumberText,
  readFiniteJsonNumber,
  readSafeJsonInteger,
  requireNonNegativeSafeJsonInteger,
  type MaybeRaw,
} from '@floway-dev/json-shared';

// OpenAI-compatible relays (e.g. SenseNova) can serialize an unset streaming
// `finish_reason` as `""` instead of `null`; official SDKs and gateways treat
// only non-empty strings as terminal.
// https://github.com/QoderAI/qoder-community/issues/11
// https://github.com/openai/openai-node/blob/1799f19552d40e49df09d6114ee77a1779bab37c/src/lib/ChatCompletionStream.ts#L1961-L1962
// https://github.com/BerriAI/litellm/blob/018104fa406415f8d0a9b84634aa5a708a998aa3/litellm/litellm_core_utils/streaming_handler.py#L241-L246
// https://github.com/QuantumNous/new-api/blob/080997bf237508908ceac2f95b4721daa5c06b4e/relay/channel/openai/relay-openai.go#L209
export const isOpenAIChatCompletionsTerminalFinishReason = (
  reason: OpenAIChatCompletionsFinishReason | null | undefined,
): reason is OpenAIChatCompletionsFinishReason =>
  typeof reason === 'string' && reason !== '';

// Field-fidelity contract: every field an upstream emits must reach the
// non-streaming result. Known streaming fields use their protocol semantics;
// unknown fields fall through to captureExtras so future extensions survive.
const KNOWN_DELTA_KEYS = new Set(['audio', 'function_call', 'content', 'role', 'reasoning_text', 'reasoning_content', 'reasoning', 'reasoning_opaque', 'reasoning_items', 'reasoning_details', 'thinking_blocks', 'refusal', 'tool_calls']);
const KNOWN_TOOL_CALL_KEYS = new Set(['index', 'id', 'type', 'function', 'custom']);
const KNOWN_CHOICE_KEYS = new Set(['index', 'delta', 'finish_reason', 'logprobs']);
const KNOWN_CHUNK_KEYS = new Set(['id', 'object', 'created', 'model', 'choices', 'usage', 'system_fingerprint', 'service_tier']);

interface ToolCallAccumulator {
  id: string;
  name: string;
  arguments: string;
  type: 'function' | 'custom';
  extras: Record<string, unknown>;
  thoughtSignature?: string;
}

interface ChoiceAccumulator {
  readonly index: number;
  content: string;
  reasoningText: string;
  reasoningContent: string;
  reasoning: string;
  audio?: Partial<OpenAIChatCompletionsAudio>;
  functionCall?: { name: string; arguments: string };
  logprobs?: OpenAIChatCompletionsLogprobs;
  reasoningOpaque?: string;
  refusal?: string;
  readonly reasoningItems: unknown[];
  reasoningDetails?: unknown;
  thinkingBlocks?: unknown;
  finishReason: OpenAIChatCompletionsChoiceNonStreaming['finish_reason'];
  readonly toolCalls: Map<number, ToolCallAccumulator>;
  readonly choiceExtras: Record<string, unknown>;
  readonly messageExtras: Record<string, unknown>;
}

const createChoiceAccumulator = (index: number): ChoiceAccumulator => ({
  index,
  content: '',
  reasoningText: '',
  reasoningContent: '',
  reasoning: '',
  reasoningItems: [],
  finishReason: 'stop',
  toolCalls: new Map(),
  choiceExtras: {},
  messageExtras: {},
});

const accumulateToolCalls = (choice: ChoiceAccumulator, value: OpenAIChatCompletionsDelta['tool_calls']): void => {
  if (value == null) return;

  for (const toolCall of value) {
    const toolIndex = requireNonNegativeSafeJsonInteger(toolCall.index, 'Chat Completions tool call index');
    const fn = toolCall.function;
    const custom = toolCall.custom;
    const current: ToolCallAccumulator = choice.toolCalls.get(toolIndex) ?? { id: '', name: '', arguments: '', type: 'function', extras: {} };
    if (toolCall.id !== undefined) current.id = toolCall.id;
    // A later fragment may repeat `name: ""`; an empty name never renames an open call.
    if (fn?.name !== undefined && fn.name !== '') current.name = fn.name;
    if (fn?.arguments !== undefined) current.arguments += fn.arguments;
    if (custom?.name !== undefined && custom.name !== '') current.name = custom.name;
    if (custom?.input !== undefined) current.arguments += custom.input;
    if (toolCall.type !== undefined) current.type = toolCall.type;
    const previousProviderFields = current.extras.provider_specific_fields;
    for (const [key, value] of Object.entries(toolCall)) {
      if (!KNOWN_TOOL_CALL_KEYS.has(key)) current.extras[key] = value;
    }
    const providerFields = current.extras.provider_specific_fields;
    if (previousProviderFields !== providerFields && isJsonObject(previousProviderFields) && isJsonObject(providerFields)) current.extras.provider_specific_fields = { ...previousProviderFields, ...providerFields };
    const extraContent = current.extras.extra_content;
    if (isJsonObject(extraContent) && isJsonObject(extraContent.google) && typeof extraContent.google.thought_signature === 'string' && extraContent.google.thought_signature !== '') current.thoughtSignature ??= extraContent.google.thought_signature;
    choice.toolCalls.set(toolIndex, current);
  }
};

const isNonZeroCreated = (value: unknown): value is MaybeRaw<number> => {
  const numeric = readFiniteJsonNumber(value);
  return numeric !== undefined && numeric !== 0;
};

const sameReasoningDetailKey = (key: 'id' | 'index' | 'format', left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (key === 'index' && isJsonNumber(left) && isJsonNumber(right)) {
    const leftInt = readSafeJsonInteger(left);
    const rightInt = readSafeJsonInteger(right);
    if (leftInt !== undefined && rightInt !== undefined) return leftInt === rightInt;
    return jsonNumberText(left) === jsonNumberText(right);
  }
  return false;
};

// OpenRouter streams text/summary fragments with repeated indices; encrypted
// entries are complete opaque blocks and must remain separate.
// https://github.com/OpenRouterTeam/ai-sdk-provider/blob/e96af18b188cd2df507a2ecdc8b0976856e1f3a0/src/chat/index.ts#L774-L819
const accumulateReasoningDetails = (current: unknown, incoming: unknown): unknown => {
  if (!Array.isArray(incoming)) return incoming;
  const details: unknown[] = Array.isArray(current) ? current : [];
  for (const detail of incoming) {
    const previous = details.at(-1);
    if (!isJsonObject(previous) || !isJsonObject(detail)
      || previous.type !== detail.type
      || detail.type !== 'reasoning.text' && detail.type !== 'reasoning.summary'
      || (['id', 'index', 'format'] as const).some(key => previous[key] != null && detail[key] != null && !sameReasoningDetailKey(key, previous[key], detail[key]))) {
      details.push(detail);
      continue;
    }
    const field = detail.type === 'reasoning.text' ? 'text' : 'summary';
    const previousText = previous[field];
    const text = detail[field];
    if (previousText != null && typeof previousText !== 'string' || text != null && typeof text !== 'string') {
      details.push(detail);
      continue;
    }
    const merged = { ...previous, ...detail };
    if (typeof previousText === 'string') merged[field] = typeof text === 'string' ? previousText + text : previousText;
    for (const key of ['id', 'index', 'format']) if (previous[key] != null && detail[key] == null) merged[key] = previous[key];
    if (detail.type === 'reasoning.text' && typeof previous.signature === 'string' && previous.signature !== '') merged.signature = previous.signature;
    details[details.length - 1] = merged;
  }
  return details;
};

// LiteLLM/Anthropic `thinking_blocks` stream text deltas in `thinking` blocks
// while `redacted_thinking` entries are opaque blocks that must stay separate.
// https://github.com/BerriAI/litellm/blob/cad87a900fbe8b99eba258e6ebb23f58225a8002/litellm/types/llms/openai.py#L646-L651
const accumulateThinkingBlocks = (current: unknown, incoming: unknown): unknown => {
  if (!Array.isArray(incoming)) return incoming;
  const blocks: unknown[] = Array.isArray(current) ? current : [];
  for (const block of incoming) {
    const previous = blocks.at(-1);
    if (
      !isJsonObject(previous)
      || !isJsonObject(block)
      || previous.type !== 'thinking'
      || block.type !== 'thinking'
      || (previous.index != null && block.index != null && !sameReasoningDetailKey('index', previous.index, block.index))
    ) {
      blocks.push(block);
      continue;
    }
    const previousText = previous.thinking;
    const text = block.thinking;
    if ((previousText != null && typeof previousText !== 'string') || (text != null && typeof text !== 'string')) {
      blocks.push(block);
      continue;
    }
    const merged = { ...previous, ...block };
    if (typeof previousText === 'string') merged.thinking = typeof text === 'string' ? previousText + text : previousText;
    if (previous.index != null && block.index == null) merged.index = previous.index;
    if (typeof previous.signature === 'string' && previous.signature !== '') merged.signature = previous.signature;
    blocks[blocks.length - 1] = merged;
  }
  return blocks;
};

const finalizedToolCalls = (choice: ChoiceAccumulator): OpenAIChatCompletionsToolCall[] =>
  [...choice.toolCalls.entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([, toolCall]): OpenAIChatCompletionsToolCall => {
      // The proxy retains the first complete signature; LiteLLM provider fields merge by key.
      // https://github.com/john-raymon/gemini-thought-signature-proxy/blob/5db2d9dc50f18bd4381f4032da9ec5df3de93611/src/extract.ts#L193-L215
      // https://github.com/BerriAI/litellm/blob/cad87a900fbe8b99eba258e6ebb23f58225a8002/litellm/litellm_core_utils/streaming_chunk_builder_utils.py#L572-L598
      const extraContent = toolCall.extras.extra_content;
      if (toolCall.thoughtSignature !== undefined && isJsonObject(extraContent)) {
        toolCall.extras.extra_content = { ...extraContent, google: { ...(isJsonObject(extraContent.google) ? extraContent.google : {}), thought_signature: toolCall.thoughtSignature } };
      }
      return {
        ...toolCall.extras,
        id: toolCall.id,
        ...(toolCall.type === 'custom'
          ? { type: 'custom', custom: { name: toolCall.name, input: toolCall.arguments } }
          : { type: 'function', function: { name: toolCall.name, arguments: toolCall.arguments } }),
      };
    });

// Native audio chunks concatenate data/transcript and finish with an expiry-only delta.
// https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/lib/ChatCompletionStream.ts#L1975-L2020
const accumulateAudio = (choice: ChoiceAccumulator, delta: OpenAIChatCompletionsDelta['audio']): void => {
  if (delta == null) return;
  const audio = choice.audio ??= {};
  if (delta.id !== undefined) audio.id = delta.id;
  if (delta.expires_at !== undefined) audio.expires_at = delta.expires_at;
  if (delta.data !== undefined) audio.data = (audio.data ?? '') + delta.data;
  if (delta.transcript !== undefined) audio.transcript = (audio.transcript ?? '') + delta.transcript;
};

const completeAudio = (audio: Partial<OpenAIChatCompletionsAudio>): OpenAIChatCompletionsAudio => {
  if (audio.id === undefined || audio.data === undefined || audio.transcript === undefined || audio.expires_at === undefined) throw new TypeError('Upstream Chat Completions audio ended without its complete metadata.');
  return audio as OpenAIChatCompletionsAudio;
};

const finalizeChoice = (choice: ChoiceAccumulator): OpenAIChatCompletionsChoiceNonStreamingEx => {
  const toolCalls = finalizedToolCalls(choice);
  const message: OpenAIChatCompletionsAssistantOutputMessageEx = {
    role: 'assistant',
    content: choice.content || null,
    refusal: choice.refusal ?? null,
    ...(choice.audio === undefined ? {} : { audio: completeAudio(choice.audio) }),
    ...(choice.functionCall === undefined ? {} : { function_call: choice.functionCall }),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    ...(choice.reasoningText ? { reasoning_text: choice.reasoningText } : {}),
    ...(choice.reasoningContent ? { reasoning_content: choice.reasoningContent } : {}),
    ...(choice.reasoning ? { reasoning: choice.reasoning } : {}),
    ...(choice.reasoningOpaque !== undefined ? { reasoning_opaque: choice.reasoningOpaque } : {}),
    ...(choice.reasoningItems.length > 0 ? { reasoning_items: choice.reasoningItems } : {}),
    ...(choice.reasoningDetails === undefined ? {} : { reasoning_details: choice.reasoningDetails }),
    ...(choice.thinkingBlocks === undefined ? {} : { thinking_blocks: choice.thinkingBlocks }),
    ...choice.messageExtras,
  };
  return {
    index: choice.index,
    logprobs: choice.logprobs ?? null,
    message,
    finish_reason: choice.finishReason,
    ...choice.choiceExtras,
  };
};

export async function reassembleOpenAIChatCompletionsEvents(chunks: AsyncIterable<OpenAIChatCompletionsStreamEventEx>): Promise<OpenAIChatCompletionsResultEx> {
  const accumulator = createOpenAIChatCompletionsEventAccumulator();
  for await (const chunk of chunks) accumulator.accept(chunk);
  return accumulator.result();
}

export interface OpenAIChatCompletionsEventAccumulator {
  accept: (chunk: OpenAIChatCompletionsStreamEventEx) => void;
  result: () => OpenAIChatCompletionsResultEx;
}

export const createOpenAIChatCompletionsEventAccumulator = (): OpenAIChatCompletionsEventAccumulator => {
  let id = '';
  let model = '';
  let hasCreated = false;
  let created: MaybeRaw<number> = 0;
  let systemFingerprint: string | undefined;
  let serviceTier: OpenAIChatCompletionsResultEx['service_tier'];
  let lastUsage: OpenAIChatCompletionsResultEx['usage'] | undefined;
  const choices = new Map<number, ChoiceAccumulator>();
  const chunkExtras: Record<string, unknown> = {};

  const accept = (chunk: OpenAIChatCompletionsStreamEventEx): void => {
    if (isOpenAIChatCompletionsErrorEvent(chunk)) {
      throw new Error(`Upstream OpenAI Chat Completions SSE error: ${openaiChatCompletionsErrorPayloadMessage(chunk)}`);
    }

    if (!id && chunk.id) id = chunk.id;
    if (!model && chunk.model) model = chunk.model;
    if (!hasCreated && isNonZeroCreated(chunk.created)) {
      created = chunk.created;
      hasCreated = true;
    }
    if (!systemFingerprint && typeof chunk.system_fingerprint === 'string' && chunk.system_fingerprint) {
      systemFingerprint = chunk.system_fingerprint;
    }
    if (!serviceTier && typeof chunk.service_tier === 'string' && chunk.service_tier) {
      serviceTier = chunk.service_tier;
    }
    if (chunk.usage) lastUsage = chunk.usage;
    captureExtras(chunk, KNOWN_CHUNK_KEYS, chunkExtras);

    for (const streamed of chunk.choices) {
      const choiceIndex = requireNonNegativeSafeJsonInteger(streamed.index, 'Chat Completions choice index');
      const choice = choices.get(choiceIndex) ?? createChoiceAccumulator(choiceIndex);
      choices.set(choiceIndex, choice);
      captureExtras(streamed, KNOWN_CHOICE_KEYS, choice.choiceExtras);

      const delta = streamed.delta as OpenAIChatCompletionsAssistantDeltaEx;
      captureExtras(delta, KNOWN_DELTA_KEYS, choice.messageExtras);
      if (typeof delta.content === 'string') choice.content += delta.content;
      if (typeof delta.reasoning_text === 'string') choice.reasoningText += delta.reasoning_text;
      if (typeof delta.reasoning_content === 'string') choice.reasoningContent += delta.reasoning_content;
      if (typeof delta.reasoning === 'string') choice.reasoning += delta.reasoning;
      if (typeof delta.reasoning_opaque === 'string') choice.reasoningOpaque = delta.reasoning_opaque;
      if (typeof delta.refusal === 'string') choice.refusal = (choice.refusal ?? '') + delta.refusal;
      if (Array.isArray(delta.reasoning_items)) choice.reasoningItems.push(...delta.reasoning_items);
      if (delta.reasoning_details != null) choice.reasoningDetails = accumulateReasoningDetails(choice.reasoningDetails, delta.reasoning_details);
      if (delta.thinking_blocks != null) choice.thinkingBlocks = accumulateThinkingBlocks(choice.thinkingBlocks, delta.thinking_blocks);
      if (delta.function_call !== undefined) {
        const call = choice.functionCall ??= { name: '', arguments: '' };
        if (delta.function_call.name !== undefined) call.name = delta.function_call.name;
        if (delta.function_call.arguments !== undefined) call.arguments += delta.function_call.arguments;
      }
      if (streamed.logprobs != null) {
        const logprobs = choice.logprobs ??= { content: null, refusal: null };
        if (streamed.logprobs.content != null) (logprobs.content ??= []).push(...streamed.logprobs.content);
        if (streamed.logprobs.refusal != null) (logprobs.refusal ??= []).push(...streamed.logprobs.refusal);
      }
      accumulateToolCalls(choice, delta.tool_calls);
      accumulateAudio(choice, delta.audio);
      if (isOpenAIChatCompletionsTerminalFinishReason(streamed.finish_reason)) choice.finishReason = streamed.finish_reason;
    }
  };

  const result = (): OpenAIChatCompletionsResultEx => ({
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [...choices.values()].toSorted((left, right) => left.index - right.index).map(finalizeChoice),
    ...(systemFingerprint ? { system_fingerprint: systemFingerprint } : {}),
    ...(serviceTier ? { service_tier: serviceTier } : {}),
    ...(lastUsage ? { usage: lastUsage } : {}),
    ...chunkExtras,
  });

  return { accept, result };
};
