import { dialAnthropicMessages } from './stages/dial.ts';
import { ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../common/facts.ts';
import type { OllamaRefreshProbesStage } from '../../common/stages/refresh-probes.ts';
import { createStripHeaders } from '../../common/stages/strip-headers.ts';
import { httpTerminal, type UpstreamPipeline, type UpstreamServices } from '@floway-dev/upstream';

const { compose } = ollamaFactsFor<'anthropicMessages'>();

// https://github.com/anthropics/anthropic-sdk-typescript/blob/3b45cd3b69c956ac63384fdb09ce1d8109f3fa80/src/resources/beta/beta.ts#L622-L635
const stripAnthropicHeaders = createStripHeaders(['anthropic-beta'], 'ollama.anthropicMessages.strip-headers');

export const createAnthropicMessagesPipeline = (
  refreshProbes: OllamaRefreshProbesStage,
): UpstreamPipeline<'anthropicMessages', UpstreamServices> => compose('ollama.anthropicMessages', {
  entry: ollamaEntryFor<'anthropicMessages'>(),
  exit: ollamaExitFor<'anthropicMessages'>(),
  stages: [stripAnthropicHeaders, dialAnthropicMessages, refreshProbes],
  ending: httpTerminal,
});
