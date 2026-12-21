import type { ControlPlaneModel } from '../../api/types';
import { ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS, type AnthropicMessagesResult } from '@floway-dev/protocols/anthropic-messages';
import { isEventStreamMediaType } from '@floway-dev/protocols/common';
import { type GeminiGenerateContentPart } from '@floway-dev/protocols/gemini-generate-content';
import { type OpenAIChatCompletionsResultEx } from '@floway-dev/protocols/openai-chat-completions';
import { type OpenAIResponsesOutputItemEx } from '@floway-dev/protocols/openai-responses';
import { modelSupportsTextChat } from '@floway-dev/upstream-shared';

export type PlaygroundApi = 'openaiResponses' | 'openaiChatCompletions' | 'anthropicMessages' | 'geminiGenerateContent';

export type PlaygroundAssistantOutput =
  | { api: 'openaiResponses'; items: OpenAIResponsesOutputItemEx[] }
  | { api: 'openaiChatCompletions'; message: OpenAIChatCompletionsResultEx['choices'][number]['message'] }
  | { api: 'anthropicMessages'; content: AnthropicMessagesResult['content'] }
  // The collected GenerateContent result. Kept whole so a follow-up turn can
  // replay the model turn, signature included, exactly as the client saw it.
  | { api: 'geminiGenerateContent'; parts: GeminiGenerateContentPart[] };

export interface PlaygroundMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  imageUrl?: string;
  assistantOutput?: PlaygroundAssistantOutput;
}

export const playgroundApis: PlaygroundApi[] = ['openaiResponses', 'openaiChatCompletions', 'anthropicMessages', 'geminiGenerateContent'];

// Every text-chat generation model is reachable over every chat protocol: the
// gateway translates, so the caller's choice of protocol never depends on what
// the upstream speaks.
export const playgroundApisFor = (model: ControlPlaneModel): PlaygroundApi[] =>
  modelSupportsTextChat(model) ? playgroundApis : [];

export const supportsImageInput = (model: ControlPlaneModel | null): boolean => {
  const modalities = model?.generation?.modalities?.input;
  return modalities === undefined || modalities.includes('image');
};

export const defaultMaxOutputTokens = (model: ControlPlaneModel | null): number => {
  const advertised = model?.limits.max_output_tokens;
  return advertised === undefined
    ? ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS
    : Math.min(advertised, ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS);
};

const reservedFields: Record<PlaygroundApi, readonly string[]> = {
  openaiChatCompletions: ['model', 'messages', 'stream'],
  openaiResponses: ['model', 'input', 'instructions', 'stream'],
  anthropicMessages: ['model', 'messages', 'system', 'stream'],
  // The model travels in the URL for GenerateContent, so only the body remains
  // the client's to supply.
  geminiGenerateContent: ['contents', 'systemInstruction', 'generationConfig'],
};

export type CustomJsonResult =
  | { value: Record<string, unknown>; error: null }
  | { value: null; error: 'invalid' | 'object' }
  | { value: null; error: 'reserved'; fields: string[] };

export const parseCustomJson = (api: PlaygroundApi, source: string): CustomJsonResult => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return { value: null, error: 'invalid' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { value: null, error: 'object' };
  }
  const fields = reservedFields[api].filter(field => Object.hasOwn(parsed, field));
  if (fields.length) return { value: null, error: 'reserved', fields };
  return { value: parsed as Record<string, unknown>, error: null };
};

export const mergeWireBody = (body: BodyInit | null | undefined, custom: Record<string, unknown>): string => {
  if (typeof body !== 'string') throw new Error('Playground provider produced a non-JSON request body.');
  const generated = JSON.parse(body) as unknown;
  if (!generated || typeof generated !== 'object' || Array.isArray(generated)) {
    throw new Error('Playground provider produced an invalid request body.');
  }
  return JSON.stringify({ ...(generated as Record<string, unknown>), ...custom });
};

const normalizeAnthropicMessagesSseLine = (line: string): string => {
  if (!line.startsWith('data:')) return line;
  const source = line.slice(5).trimStart();
  try {
    const event = JSON.parse(source) as {
      type?: string;
      message?: { usage?: Record<string, unknown> };
    };
    if (event.type !== 'message_start' || !event.message) return line;
    const usage = event.message.usage ?? {};
    if (typeof usage.input_tokens !== 'number') usage.input_tokens = 0;
    event.message.usage = usage;
    return `data: ${JSON.stringify(event)}`;
  } catch {
    return line;
  }
};

const normalizeAnthropicMessagesStream = (response: Response): Response => {
  if (!response.body || !isEventStreamMediaType(response.headers.get('content-type'))) return response;
  let pending = '';
  const stream = response.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new TransformStream<string, string>({
      transform(chunk, controller) {
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) controller.enqueue(`${normalizeAnthropicMessagesSseLine(line)}\n`);
      },
      flush(controller) {
        if (pending) controller.enqueue(normalizeAnthropicMessagesSseLine(pending));
      },
    }))
    .pipeThrough(new TextEncoderStream());
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
};

const normalizeOpenAIResponsesBody = (body: BodyInit | null | undefined): BodyInit | null | undefined => {
  if (typeof body !== 'string') return body;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return body;
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.input)) return body;
    obj.input = (obj.input as unknown[]).map((item: unknown) => {
      if (item && typeof item === 'object' && 'role' in item && !('type' in item)) {
        return { type: 'message', ...(item as Record<string, unknown>) };
      }
      return item;
    });
    return JSON.stringify(obj);
  } catch {
    return body;
  }
};

export const createWireFetch = (custom: Record<string, unknown>, api?: PlaygroundApi): typeof fetch => {
  return async (input, init) => {
    const normalized = api === 'openaiResponses' ? normalizeOpenAIResponsesBody(init?.body) : init?.body;
    const response = await fetch(input, { ...init, body: mergeWireBody(normalized, custom) });
    return api === 'anthropicMessages' ? normalizeAnthropicMessagesStream(response) : response;
  };
};

export const generationOptions = (
  api: PlaygroundApi,
  reasoningEffort: string | undefined,
  anthropicMessagesMaxTokens = ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS,
): Record<string, unknown> => {
  if (api === 'anthropicMessages') {
    return {
      max_tokens: anthropicMessagesMaxTokens,
      ...(reasoningEffort && (reasoningEffort.toLowerCase() === 'none'
        ? { thinking: { type: 'disabled' } }
        : {
            thinking: { type: 'enabled' },
            output_config: { effort: reasoningEffort },
          })),
    };
  }

  if (api === 'openaiResponses') {
    return { ...(reasoningEffort && { reasoning: { effort: reasoningEffort } }) };
  }

  if (api === 'geminiGenerateContent') {
    // Gemini names the level on generationConfig, in the uppercase spelling its
    // wire uses; the translator reads the same casing. "none" disables thinking
    // via a zero budget.
    return reasoningEffort
      ? reasoningEffort.toLowerCase() === 'none'
        ? { generationConfig: { thinkingConfig: { thinkingBudget: 0 } } }
        : { generationConfig: { thinkingConfig: { thinkingLevel: reasoningEffort.toUpperCase() } } }
      : {};
  }

  return { ...(reasoningEffort && { reasoning_effort: reasoningEffort }) };
};
