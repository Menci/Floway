import { upstreamFactsFor, type ProtocolStream, type UpstreamEvent } from '@floway-dev/upstream';

export const openaiAudioTranscriptionsSpace = upstreamFactsFor<'openaiAudioTranscriptions'>().extend<
  { stream: boolean },
  { stream: ProtocolStream<UpstreamEvent<'openaiAudioTranscriptions'>> }
>();
