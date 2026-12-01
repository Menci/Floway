import type { OpenAICompletionsStreamEvent } from './index.ts';
import { decodeOpenAISseWireEvents, type ProtocolByteStream, type ProtocolEventStream } from '../common/decode-sse-events.ts';
import { isJsonObject, type JsonObject } from '../common/json.ts';
import { protocolDecodeError } from '../common/parse-events.ts';

export const decodeOpenAICompletionsStream = async function* <Failure>(
  body: ProtocolByteStream<Failure>,
): ProtocolEventStream<OpenAICompletionsStreamEvent, Failure> {
  for await (const item of decodeOpenAISseWireEvents<OpenAICompletionsStreamEvent & JsonObject, Failure>(body, 'OpenAI Completions', {
    done: true,
    missing: 'OpenAI Completions stream ended without a [DONE] sentinel.',
  })) {
    if (!item.ok) {
      yield item;
      return;
    }
    const { data, eventName } = item.value;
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
