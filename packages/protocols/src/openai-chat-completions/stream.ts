import type { OpenAIChatCompletionsStreamEvent } from './index.ts';
import {
  decodeOpenAISseWireEvents,
  protocolDecodeError,
  type ProtocolByteStream,
  type ProtocolEventStream,
} from '../common/decode-sse-events.ts';
import { isJsonObject, type JsonObject } from '../common/json.ts';

export const decodeOpenAIChatCompletionsStream = async function* <TransportError = unknown>(
  body: ProtocolByteStream<TransportError>,
): ProtocolEventStream<OpenAIChatCompletionsStreamEvent, TransportError> {
  for await (const item of decodeOpenAISseWireEvents<OpenAIChatCompletionsStreamEvent & JsonObject, TransportError>(
    body,
    'OpenAI Chat Completions',
    { doneSentinel: true },
  )) {
    if (!item.ok) {
      yield item;
      return;
    }
    const { data, eventName } = item.value;
    const invalid = (field: string, expected: string, value: unknown) =>
      protocolDecodeError(`Expected OpenAI Chat Completions SSE ${field} to be ${expected}`, value, data, eventName);
    if (!Array.isArray(data.choices)) {
      yield invalid('choices', 'an array', data.choices);
      return;
    }
    let choices: OpenAIChatCompletionsStreamEvent['choices'] | undefined;
    for (const [index, choice] of data.choices.entries()) {
      const field = `choices[${index}]`;
      if (!isJsonObject(choice)) {
        yield invalid(field, 'an object', choice);
        return;
      }
      if (choice.delta == null) {
        // Azure content-filter choices and usage-only placeholders can omit or nullify delta.
        // https://github.com/dotnet/extensions/issues/7790
        (choices ??= data.choices.slice())[index] = { ...choice, delta: {} };
      } else if (!isJsonObject(choice.delta)) {
        yield invalid(`${field}.delta`, 'an object', choice.delta);
        return;
      }
    }
    yield { ok: true, value: choices === undefined ? data : { ...data, choices } };
  }
};
