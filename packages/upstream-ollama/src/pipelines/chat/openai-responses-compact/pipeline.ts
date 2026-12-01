import { dialOpenAIResponsesCompact } from './stages/dial.ts';
import { ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../common/facts.ts';
import type { OllamaRefreshProbesStage } from '../../common/stages/refresh-probes.ts';
import { createStripHeaders } from '../../common/stages/strip-headers.ts';
import { httpTerminal, type UpstreamPipeline, type UpstreamServices } from '@floway-dev/upstream';

const { compose } = ollamaFactsFor<'openaiResponsesCompact'>();

const stripHeaders = createStripHeaders([], 'ollama.openaiResponsesCompact.strip-headers');

export const createOpenAIResponsesCompactPipeline = (
  refreshProbes: OllamaRefreshProbesStage,
): UpstreamPipeline<'openaiResponsesCompact', UpstreamServices> => compose('ollama.openaiResponsesCompact', {
  entry: ollamaEntryFor<'openaiResponsesCompact'>(),
  exit: ollamaExitFor<'openaiResponsesCompact'>(),
  stages: [stripHeaders, dialOpenAIResponsesCompact, refreshProbes],
  ending: httpTerminal,
});
