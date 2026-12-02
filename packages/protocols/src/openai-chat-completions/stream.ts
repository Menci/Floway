import type { OpenAIChatCompletionsStreamEvent } from './index.ts';
import {
  decodeSseEvents,
  protocolDecodeError,
  protocolSseError,
  type ProtocolByteStream,
  type ProtocolEventStream,
} from '../common/decode-sse-events.ts';
import { isJsonObject, type JsonObject } from '../common/json.ts';

export const decodeOpenAIChatCompletionsStream = async function* <TransportError = unknown>(
  body: ProtocolByteStream<TransportError>,
  options?: { readonly expectedChoices?: number },
): ProtocolEventStream<OpenAIChatCompletionsStreamEvent, TransportError> {
  const rawExpected = options?.expectedChoices;
  const expectedChoices = rawExpected !== undefined && Number.isInteger(rawExpected) && rawExpected > 0
    ? rawExpected
    : 1;
  let sawDone = false;
  const finishedChoices = new Set<number>();

  for await (const item of decodeSseEvents<OpenAIChatCompletionsStreamEvent & JsonObject, TransportError>(body, {
    protocol: 'OpenAI Chat Completions',
    doneSentinel: true,
    onDone: () => { sawDone = true; },
  })) {
    if (!item.ok) {
      yield item;
      return;
    }
    const { data, eventName } = item.value;
    if (eventName === 'error' || data.type === 'error' || isJsonObject(data.error)) {
      yield protocolSseError('OpenAI Chat Completions', data, eventName);
      return;
    }
    const invalid = (field: string, expected: string, value: unknown) =>
      protocolDecodeError(`Expected OpenAI Chat Completions SSE ${field} to be ${expected}`, value, data, eventName);
    if (data.choices == null) {
      yield { ok: true, value: { ...data, choices: [] } };
      continue;
    }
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
      if (
        choice.finish_reason != null
        && typeof choice.index === 'number'
        && Number.isInteger(choice.index)
        && choice.index >= 0
        && choice.index < expectedChoices
      ) {
        finishedChoices.add(choice.index);
      }
    }
    yield { ok: true, value: choices === undefined ? data : { ...data, choices } };
  }

  if (!sawDone && finishedChoices.size !== expectedChoices) {
    yield protocolDecodeError('OpenAI Chat Completions stream ended before all choices finished.');
  }
};
