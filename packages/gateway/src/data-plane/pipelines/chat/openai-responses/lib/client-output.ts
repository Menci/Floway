import { mapOpenAIResponsesFailedResource } from './errors.ts';
import { OpenAIResponsesInterruption, trackOpenAIResponsesOutput } from './interruption.ts';
import { wrapOpenAIResponsesClientOutput } from './items/output.ts';
import { createOpenAIResponsesResponseId } from './response-id.ts';
import { completeResponseResource, wrapResponseResourceCompletion } from './response-resource.ts';
import type { GatewayServices } from '../../../common/services.ts';
import { MAX_CHAT_COLLECTION_BYTES } from '../../common/lib/collect.ts';
import type { ManagedStream, ProducerScope } from '@floway-dev/pipeline';
import { eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesTerminalEvent,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { ProtocolStreamError } from '@floway-dev/upstream';

const encoder = new TextEncoder();

const hasInterruptionCause = (value: unknown): boolean => {
  const seen = new Set<unknown>();
  let current: unknown = value;
  while (current !== undefined && current !== null && !seen.has(current)) {
    if (current instanceof OpenAIResponsesInterruption) return true;
    seen.add(current);
    current = typeof current === 'object' && 'cause' in current
      ? (current as { readonly cause?: unknown }).cause
      : undefined;
  }
  return false;
};

export const wrapOpenAIResponsesClientOutputStream = (
  sourceStream: ManagedStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>,
  scope: Pick<ProducerScope<GatewayServices>, 'services' | 'wrapStream'>,
  request: Omit<CanonicalOpenAIResponsesPayload, 'input'>,
  createdAt: number,
  storePreference: boolean | undefined,
  websocketId: string | undefined,
): ManagedStream<OpenAIResponsesStreamEventEx, ProtocolStreamError> => {
  const store = scope.services.responsesStore(createdAt * 1000, storePreference);
  const responseId = websocketId ?? createOpenAIResponsesResponseId();
  const sources = { request, stored: store.writesState, createdAt };

  return scope.wrapStream(sourceStream, async function* (source, producer) {
    const cursor = producer.read(source);
    let sourceState: 'open' | 'done' | 'err' = 'open';
    const progress = websocketId === undefined ? undefined : trackOpenAIResponsesOutput(websocketId);
    let failure: ProtocolStreamError | undefined;

    const frames = async function* (): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>> {
      let terminal: OpenAIResponsesStreamEventEx | undefined;
      for await (const item of cursor) {
        if (!item.ok) {
          sourceState = 'err';
          if (terminal !== undefined) {
            yield eventFrame(terminal);
            return;
          }
          if (
            progress !== undefined
            && producer.signal.aborted
            && hasInterruptionCause(producer.signal.reason)
          ) {
            for (const event of progress.interrupt()) yield eventFrame(event);
          } else {
            failure = producer.signal.aborted
              ? { kind: 'abort', cause: producer.signal.reason }
              : item.error;
          }
          return;
        }
        if (isOpenAIResponsesTerminalEvent(item.value)) {
          if (encoder.encode(JSON.stringify(item.value)).byteLength > MAX_CHAT_COLLECTION_BYTES) {
            cursor.discard();
            sourceState = 'done';
            throw new RangeError(`OpenAI Responses terminal resource exceeds the ${MAX_CHAT_COLLECTION_BYTES}-byte limit`);
          }
          progress?.observe(item.value);
          terminal = item.value;
        } else {
          progress?.observe(item.value);
          yield eventFrame(item.value);
        }
      }
      sourceState = 'done';
      if (terminal !== undefined) yield eventFrame(terminal);
    };

    const stored = wrapOpenAIResponsesClientOutput(frames(), { store, responseId });
    for await (const frame of wrapResponseResourceCompletion(stored, sources)) {
      if (frame.type === 'event') yield { ok: true, value: frame.event };
    }

    if (failure !== undefined) {
      const error = await mapOpenAIResponsesFailedResource(failure, event => {
        if (event.type !== 'response.failed') return event;
        const response = completeResponseResource({ ...event.response, id: responseId }, sources, true);
        return { ...event, response };
      });
      yield { ok: false, error };
      return;
    }

    if (sourceState === 'open') {
      cursor.discard();
    }
  });
};
