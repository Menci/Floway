import {
  isOpenAIAudioTranscriptionDoneEvent,
  type OpenAIAudioTranscriptionStreamEvent,
  type OpenAIAudioTranscriptionStreamItem,
} from './index.ts';
import {
  decodeOpenAISseWireEvents,
  protocolDecodeError,
  type ProtocolByteStream,
  type ProtocolEventStream,
} from '../common/decode-sse-events.ts';

export const decodeOpenAIAudioTranscriptionsStream = async function* <TransportError = unknown>(
  body: ProtocolByteStream<TransportError>,
): ProtocolEventStream<OpenAIAudioTranscriptionStreamItem, TransportError> {
  for await (const item of decodeOpenAISseWireEvents<OpenAIAudioTranscriptionStreamEvent, TransportError>(
    body,
    'OpenAI Audio Transcriptions',
  )) {
    if (!item.ok) {
      yield item;
      return;
    }
    const { data, eventName } = item.value;
    if (data.type !== undefined && typeof data.type !== 'string') {
      yield protocolDecodeError('Expected an OpenAI Audio Transcriptions SSE event type', data.type, data, eventName);
      return;
    }
    yield item;
    if (isOpenAIAudioTranscriptionDoneEvent(data)) return;
  }
  yield protocolDecodeError('OpenAI Transcriptions stream ended without a transcript.text.done event.');
};
