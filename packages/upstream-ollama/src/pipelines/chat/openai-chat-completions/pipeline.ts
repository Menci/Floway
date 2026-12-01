import { dialOpenAIChatCompletions } from './stages/dial.ts';
import { renameOutputCap } from './stages/rename-output-cap.ts';
import { normalizeChatCompletions } from './stages/vendor-normalization.ts';
import { ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../common/facts.ts';
import type { OllamaRefreshProbesStage } from '../../common/stages/refresh-probes.ts';
import { createStripHeaders } from '../../common/stages/strip-headers.ts';
import { httpTerminal, type UpstreamPipeline, type UpstreamServices } from '@floway-dev/upstream';

const { compose } = ollamaFactsFor<'openaiChatCompletions'>();

const stripHeaders = createStripHeaders([], 'ollama.openaiChatCompletions.strip-headers');

export const createOpenAIChatCompletionsPipeline = (
  refreshProbes: OllamaRefreshProbesStage,
): UpstreamPipeline<'openaiChatCompletions', UpstreamServices> => compose('ollama.openaiChatCompletions', {
  entry: ollamaEntryFor<'openaiChatCompletions'>(),
  exit: ollamaExitFor<'openaiChatCompletions'>(),
  stages: [stripHeaders, normalizeChatCompletions, renameOutputCap, dialOpenAIChatCompletions, refreshProbes],
  ending: httpTerminal,
});
