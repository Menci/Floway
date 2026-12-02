import type { OpenAIImagesStreamEvent, OpenAIImagesStreamItem } from './index.ts';
import {
  decodeOpenAISseWireEvents,
  protocolDecodeError,
  type ProtocolByteStream,
  type ProtocolEventStream,
} from '../common/decode-sse-events.ts';

export const decodeOpenAIImagesStream = async function* <TransportError = unknown>(
  body: ProtocolByteStream<TransportError>,
): ProtocolEventStream<OpenAIImagesStreamItem, TransportError> {
  for await (const item of decodeOpenAISseWireEvents<OpenAIImagesStreamEvent, TransportError>(body, 'OpenAI Images')) {
    if (!item.ok) {
      yield item;
      return;
    }
    const { data, eventName } = item.value;
    const { type } = data;
    if (type !== undefined && typeof type !== 'string') {
      yield protocolDecodeError('Expected upstream OpenAI Images SSE type to be a string', type, data, eventName);
      return;
    }
    yield item;
  }
};
