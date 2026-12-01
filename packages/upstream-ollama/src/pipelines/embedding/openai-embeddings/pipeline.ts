import { dialOpenAIEmbeddings } from './stages/dial.ts';
import { ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../common/facts.ts';
import type { OllamaRefreshProbesStage } from '../../common/stages/refresh-probes.ts';
import { createStripHeaders } from '../../common/stages/strip-headers.ts';
import { httpTerminal, type UpstreamPipeline, type UpstreamServices } from '@floway-dev/upstream';

const { compose } = ollamaFactsFor<'openaiEmbeddings'>();

const stripHeaders = createStripHeaders([], 'ollama.openaiEmbeddings.strip-headers');

export const createOpenAIEmbeddingsPipeline = (
  refreshProbes: OllamaRefreshProbesStage,
): UpstreamPipeline<'openaiEmbeddings', UpstreamServices> => compose('ollama.openaiEmbeddings', {
  entry: ollamaEntryFor<'openaiEmbeddings'>(),
  exit: ollamaExitFor<'openaiEmbeddings'>(),
  stages: [stripHeaders, dialOpenAIEmbeddings, refreshProbes],
  ending: httpTerminal,
});
