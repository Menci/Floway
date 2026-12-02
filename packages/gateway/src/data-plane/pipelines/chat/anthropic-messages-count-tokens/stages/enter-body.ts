import type {
  ChatTargetApi,
  SelectedCandidate,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const enterAnthropicMessagesCountTokensBodyStage = chatOperationFacts<'anthropicMessagesCountTokens'>().defineStage({
  name: 'anthropic-messages-count-tokens:enter-body',
  into: {
    body: {
      target: chatOperationFacts<'anthropicMessagesCountTokens'>(),
      request: {
        provides: {
          targetApi: optional<ChatTargetApi>(),
        },
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
        },
      },
    },
  },
  execute: async (facts, scope) => await scope.into.body(facts),
});
