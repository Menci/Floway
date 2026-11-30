import { dialOpenAIResponses } from './stages/dial.ts';
import { normalizeResponses } from './stages/vendor-normalization.ts';
import { ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../common/facts.ts';
import type { OllamaRefreshProbesStage } from '../../common/stages/refresh-probes.ts';
import { createStripHeaders } from '../../common/stages/strip-headers.ts';
import { httpTerminal, type UpstreamPipeline, type UpstreamServices } from '@floway-dev/upstream';

const { compose } = ollamaFactsFor<'openaiResponses'>();

const stripHeaders = createStripHeaders([], 'ollama.openaiResponses.strip-headers');

export const createOpenAIResponsesPipeline = (
  refreshProbes: OllamaRefreshProbesStage,
): UpstreamPipeline<'openaiResponses', UpstreamServices> => compose('ollama.openaiResponses', {
  entry: ollamaEntryFor<'openaiResponses'>(),
  exit: ollamaExitFor<'openaiResponses'>(),
  stages: [stripHeaders, normalizeResponses, dialOpenAIResponses, refreshProbes],
  ending: httpTerminal,
});
