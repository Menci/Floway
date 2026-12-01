import { isOpenAIAudioTranscriptionDoneEvent, type OpenAIAudioTranscriptionStreamEvent, type OpenAIAudioTranscriptionStreamItem } from './index.ts';
import { decodeOpenAISseWireEvents, type ProtocolByteStream, type ProtocolEventStream } from '../common/decode-sse-events.ts';
import { protocolDecodeError } from '../common/parse-events.ts';

export const decodeOpenAIAudioTranscriptionsStream = async function* <Failure>(
  body: ProtocolByteStream<Failure>,
): ProtocolEventStream<OpenAIAudioTranscriptionStreamItem, Failure> {
  for await (const item of decodeOpenAISseWireEvents<OpenAIAudioTranscriptionStreamEvent, Failure>(body, 'OpenAI Audio Transcriptions', {
    event: isOpenAIAudioTranscriptionDoneEvent,
    missing: 'OpenAI Transcriptions stream ended without a transcript.text.done event.',
  })) {
    if (!item.ok) {
      yield item;
      return;
    }
    const { data, eventName } = item.value;
    if (typeof data.type !== 'string' || data.type.length === 0) {
      yield protocolDecodeError('Expected an OpenAI Audio Transcriptions SSE event type', data.type, data, eventName);
      return;
    }
    yield item;
  }
};
