import { dialOpenAICompletions } from './stages/dial.ts';
import { ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../common/facts.ts';
import type { OllamaRefreshProbesStage } from '../../common/stages/refresh-probes.ts';
import { createStripHeaders } from '../../common/stages/strip-headers.ts';
import { httpTerminal, type UpstreamPipeline, type UpstreamServices } from '@floway-dev/upstream';

const { compose } = ollamaFactsFor<'openaiCompletions'>();

const stripHeaders = createStripHeaders([], 'ollama.openaiCompletions.strip-headers');

export const createOpenAICompletionsPipeline = (
  refreshProbes: OllamaRefreshProbesStage,
): UpstreamPipeline<'openaiCompletions', UpstreamServices> => compose('ollama.openaiCompletions', {
  entry: ollamaEntryFor<'openaiCompletions'>(),
  exit: ollamaExitFor<'openaiCompletions'>(),
  stages: [stripHeaders, dialOpenAICompletions, refreshProbes],
  ending: httpTerminal,
});
