import { dialOpenAIAudioTranscriptions } from './stages/dial.ts';
import { ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../common/facts.ts';
import type { OllamaRefreshProbesStage } from '../../common/stages/refresh-probes.ts';
import { createStripHeaders } from '../../common/stages/strip-headers.ts';
import { httpTerminal, type UpstreamPipeline, type UpstreamServices } from '@floway-dev/upstream';

const { compose } = ollamaFactsFor<'openaiAudioTranscriptions'>();

const stripHeaders = createStripHeaders([], 'ollama.openaiAudioTranscriptions.strip-headers');

export const createOpenAIAudioTranscriptionsPipeline = (
  refreshProbes: OllamaRefreshProbesStage,
): UpstreamPipeline<'openaiAudioTranscriptions', UpstreamServices> => compose('ollama.openaiAudioTranscriptions', {
  entry: ollamaEntryFor<'openaiAudioTranscriptions'>(),
  exit: ollamaExitFor<'openaiAudioTranscriptions'>(),
  stages: [stripHeaders, dialOpenAIAudioTranscriptions, refreshProbes],
  ending: httpTerminal,
});
