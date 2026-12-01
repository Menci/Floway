import { dialDecision } from './stages/dial.ts';
import { ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../common/facts.ts';
import { createStripHeaders } from '../../common/stages/strip-headers.ts';
import { httpTerminal, type UpstreamPipeline, type UpstreamServices } from '@floway-dev/upstream';

const { compose } = ollamaFactsFor<'decision'>();

const stripHeaders = createStripHeaders([], 'ollama.decision.strip-headers');

export const decisionPipeline: UpstreamPipeline<'decision', UpstreamServices> = compose('ollama.decision', {
  entry: ollamaEntryFor<'decision'>(),
  exit: ollamaExitFor<'decision'>(),
  stages: [stripHeaders, dialDecision],
  ending: httpTerminal,
});
