import type { OpenAICompletionsStreamEvent } from './index.ts';
import {
  decodeOpenAISseWireEvents,
  protocolDecodeError,
  type ProtocolByteStream,
  type ProtocolEventStream,
} from '../common/decode-sse-events.ts';
import { isJsonObject, type JsonObject } from '../common/json.ts';

export const decodeOpenAICompletionsStream = async function* <TransportError = unknown>(
  body: ProtocolByteStream<TransportError>,
): ProtocolEventStream<OpenAICompletionsStreamEvent, TransportError> {
  for await (const item of decodeOpenAISseWireEvents<OpenAICompletionsStreamEvent & JsonObject, TransportError>(
    body,
    'OpenAI Completions',
    {
      doneSentinel: true,
      missingTerminalMessage: 'OpenAI Completions stream ended without a [DONE] sentinel.',
    },
  )) {
    if (!item.ok) {
      yield item;
      return;
    }
    const { data, eventName } = item.value;
    if (data.choices == null) {
      yield { ok: true, value: { ...data, choices: [] } };
      continue;
    }
    if (!Array.isArray(data.choices)) {
      yield protocolDecodeError('Expected OpenAI Completions SSE choices to be an array', data.choices, data, eventName);
      return;
    }
    for (const [index, choice] of data.choices.entries()) {
      if (!isJsonObject(choice)) {
        yield protocolDecodeError(`Expected OpenAI Completions SSE choices[${index}] to be an object`, choice, data, eventName);
        return;
      }
    }
    yield { ok: true, value: data };
  }
};
