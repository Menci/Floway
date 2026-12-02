import type {
  ChatTargetApi,
  SelectedCandidate,
  UsageEntry,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const enterOpenAIResponsesBodyStage = chatOperationFacts<'openaiResponses'>().defineStage({
  name: 'openai-responses:enter-body',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
    },
  },
  into: {
    body: {
      target: chatOperationFacts<'openaiResponses'>(),
      request: {
        provides: {
          targetApi: optional<ChatTargetApi>(),
        },
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
  },
  execute: async (facts, scope) => await scope.into.body(facts),
});
