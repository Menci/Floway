import { dialAnthropicMessagesCountTokens } from './stages/dial.ts';
import { ollamaEntryFor, ollamaExitFor, ollamaFactsFor } from '../../common/facts.ts';
import { createStripHeaders } from '../../common/stages/strip-headers.ts';
import { httpTerminal, type UpstreamPipeline, type UpstreamServices } from '@floway-dev/upstream';

const { compose } = ollamaFactsFor<'anthropicMessagesCountTokens'>();

// https://github.com/anthropics/anthropic-sdk-typescript/blob/3b45cd3b69c956ac63384fdb09ce1d8109f3fa80/src/resources/beta/beta.ts#L622-L635
const stripAnthropicHeaders = createStripHeaders(['anthropic-beta'], 'ollama.anthropicMessagesCountTokens.strip-headers');

export const anthropicMessagesCountTokensPipeline: UpstreamPipeline<'anthropicMessagesCountTokens', UpstreamServices> = compose('ollama.anthropicMessagesCountTokens', {
  entry: ollamaEntryFor<'anthropicMessagesCountTokens'>(),
  exit: ollamaExitFor<'anthropicMessagesCountTokens'>(),
  stages: [stripAnthropicHeaders, dialAnthropicMessagesCountTokens],
  ending: httpTerminal,
});
