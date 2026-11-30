import { upstreamFactsFor } from '@floway-dev/upstream';

export interface ClaudeCodeMessagesExtraRequestFacts {
  'claudeCode.shaped': boolean;
}

export const claudeCodeMessagesFacts = upstreamFactsFor<'anthropicMessages'>().extend<ClaudeCodeMessagesExtraRequestFacts>();
