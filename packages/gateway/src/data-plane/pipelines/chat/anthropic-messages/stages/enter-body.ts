import type {
  ChatTargetApi,
  SelectedCandidate,
  UsageEntry,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const enterAnthropicMessagesBodyStage = chatOperationFacts<'anthropicMessages'>().defineStage({
  name: 'anthropic-messages:enter-body',
  into: {
    body: {
      target: chatOperationFacts<'anthropicMessages'>(),
      request: {
        provides: {
          targetApi: optional<ChatTargetApi>(),
        },
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
  },
  execute: async (facts, scope) => await scope.into.body(facts),
});
