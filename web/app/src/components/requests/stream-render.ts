import type { DumpStreamEvent, DumpTargetApi } from '@floway-dev/gateway-contracts';
import { collectAnthropicMessagesProtocolEventsToResult, anthropicMessagesProtocolFrameToSSEFrame } from '@floway-dev/protocols/anthropic-messages';
import { type ProtocolFrame, type SseFrame, type SseRawFrame } from '@floway-dev/protocols/common';
import { collectGeminiGenerateContentProtocolEventsToResult, geminiGenerateContentProtocolFrameToSSEFrame, type GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import { openaiChatCompletionsProtocolFrameToSSEFrame, collectOpenAIChatCompletionsProtocolEventsToResult } from '@floway-dev/protocols/openai-chat-completions';
import { openaiCompletionsProtocolFrameToSSEFrame, reassembleOpenAICompletionsEvents, type OpenAICompletionsStreamEvent } from '@floway-dev/protocols/openai-completions';
import { collectOpenAIImagesProtocolEventsToResult, openaiImagesProtocolFrameToSSEFrame, type OpenAIImagesStreamEvent } from '@floway-dev/protocols/openai-images';
import { collectOpenAIResponsesProtocolEventsToResult, openaiResponsesProtocolFrameToSSEFrame } from '@floway-dev/protocols/openai-responses';
import { errorMessage } from '@floway-dev/web-lib';

export type CollectKind =
  | 'openai-completions'
  | 'openai-chat-completions'
  | 'anthropic-messages'
  | 'openai-responses'
  | 'gemini-generate-content'
  | 'openai-images';

export interface CollectedStream {
  result: unknown | null;
  error: string | null;
  truncated: boolean;
}

export interface RenderedStreamEvent {
  event: string | null;
  text: string;
  parseError: string | null;
  timestamp: number;
}

export const detectCollectKind = (path: string): CollectKind | null => {
  if (path.includes('/messages')) return 'anthropic-messages';
  if (path.includes('/responses')) return 'openai-responses';
  if (path.includes('/chat/completions')) return 'openai-chat-completions';
  if (path.includes('/completions')) return 'openai-completions';
  if (path.includes('/images/generations') || path.includes('/images/edits')) return 'openai-images';
  // A Gemini turn carries its action in the model path segment
  // (`…:generateContent`), optionally followed by `?alt=sse`. The listing
  // paths end at `/models`, so the action name discriminates regardless of
  // whether the turn arrived under `v1` or `v1beta`.
  if (/:(?:generateContent|streamGenerateContent|countTokens)(?:\?|$)/.test(path)) return 'gemini-generate-content';
  return null;
};

// The upstream view uses meta.targetApi, stamped by captureFromDump, because meta.path identifies the client protocol.
export const collectKindFromTargetApi = (api: DumpTargetApi | null | undefined): CollectKind | null => {
  if (api == null) return null;
  switch (api) {
  case 'anthropicMessages': return 'anthropic-messages';
  case 'geminiGenerateContent': return 'gemini-generate-content';
  case 'openaiResponses': return 'openai-responses';
  case 'openaiChatCompletions': return 'openai-chat-completions';
  case 'openaiImagesGenerations':
  case 'openaiImagesEdits':
    return 'openai-images';
  }
  const exhaustive: never = api;
  return exhaustive;
};

export const streamEndedCleanly = (events: DumpStreamEvent[]): boolean =>
  events.at(-1)?.frame.type === 'done';

const complete = (result: unknown, events: DumpStreamEvent[]): CollectedStream =>
  ({ result, error: null, truncated: !streamEndedCleanly(events) });

export const collectStream = async (kind: CollectKind, events: DumpStreamEvent[]): Promise<CollectedStream> => {
  try {
    switch (kind) {
    case 'openai-chat-completions':
      return complete(await collectOpenAIChatCompletionsProtocolEventsToResult(frames(events) as never), events);
    case 'anthropic-messages':
      return complete(await collectAnthropicMessagesProtocolEventsToResult(frames(events) as never), events);
    case 'openai-responses':
      return complete(await collectOpenAIResponsesProtocolEventsToResult(frames(events) as never), events);
    case 'gemini-generate-content':
      return complete(await collectGeminiGenerateContentProtocolEventsToResult(frames(events) as AsyncIterable<ProtocolFrame<GeminiGenerateContentStreamEvent>>), events);
    case 'openai-images':
      return complete(await collectOpenAIImagesProtocolEventsToResult(frames(events) as AsyncIterable<ProtocolFrame<OpenAIImagesStreamEvent>>), events);
    case 'openai-completions': {
      const stream = (async function* () {
        for (const { frame } of events) {
          const typed = frame as ProtocolFrame<OpenAICompletionsStreamEvent>;
          if (typed.type === 'event') yield typed.event;
        }
      })();
      return complete(await reassembleOpenAICompletionsEvents(stream), events);
    }
    }
  } catch (error) {
    return { result: null, error: errorMessage(error), truncated: true };
  }
};

export const renderStreamEvents = (kind: CollectKind | null, events: DumpStreamEvent[]): RenderedStreamEvent[] => {
  return events.map(({ frame, ts }) => {
    const sse = frameToSse(kind, frame);
    if (!sse) return { event: null, text: '', parseError: null, timestamp: ts };
    const event = sse.type === 'sse' ? sse.event ?? null : null;
    if (frame.type === 'done') return { event: event ?? '[DONE]', text: sse.data, parseError: null, timestamp: ts };
    try {
      return { event, text: JSON.stringify(JSON.parse(sse.data) as unknown, null, 2), parseError: null, timestamp: ts };
    } catch (error) {
      return { event, text: sse.data, parseError: errorMessage(error), timestamp: ts };
    }
  });
};

export const streamEventsCopyText = (kind: CollectKind | null, events: DumpStreamEvent[]): string => {
  return events.map(({ frame }) => {
    const sse = frameToSse(kind, frame);
    if (!sse) return '';
    if (sse.type === 'sse-raw') return sse.data;
    return `${sse.event ? `event: ${sse.event}\n` : ''}data: ${sse.data}\n`;
  }).filter(Boolean).join('\n');
};

async function* frames(events: DumpStreamEvent[]) {
  for (const event of events) yield event.frame;
}

const frameToSse = (kind: CollectKind | null, frame: ProtocolFrame<unknown>): SseFrame | SseRawFrame | null => {
  try {
    switch (kind) {
    case 'openai-chat-completions': return openaiChatCompletionsProtocolFrameToSSEFrame(frame as never, { includeUsageChunk: true });
    case 'openai-completions': return openaiCompletionsProtocolFrameToSSEFrame(frame as never);
    case 'anthropic-messages': return anthropicMessagesProtocolFrameToSSEFrame(frame as never);
    case 'openai-responses': return openaiResponsesProtocolFrameToSSEFrame(frame as never);
    case 'gemini-generate-content': return geminiGenerateContentProtocolFrameToSSEFrame(frame as never);
    case 'openai-images': return openaiImagesProtocolFrameToSSEFrame(frame as never);
    default: return null;
    }
  } catch (error) {
    return { type: 'sse', event: 'serialize_error', data: errorMessage(error) };
  }
};
