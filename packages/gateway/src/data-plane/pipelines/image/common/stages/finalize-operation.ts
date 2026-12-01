import type { OpenAIImagesOperation } from './compute-usage.ts';
import { gatewayOperationFacts, type SelectedCandidate, type UsageEntry } from '../../../common/facts.ts';
import { optional, type Deferred } from '@floway-dev/pipeline';

// Releases the operation's `usage` deferred into background drain (after
// `recordUsageStage` inside egress has already attached persistence) and strips
// `selectedCandidate` so checked sub-request entries exit with `{ http, outcome }`.
export const createOpenAIImagesFinalizeOperationStage = <Op extends OpenAIImagesOperation>(name: string) =>
  gatewayOperationFacts<Op>().defineStage({
    name,
    through: {
      response: {
        needs: {
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
        consumes: ['selectedCandidate', 'usage'],
      },
    },
    execute: async (facts, scope) => {
      const back = await scope.next(facts);
      if (back.usage !== undefined) {
        scope.discard(back.usage);
      }
      const { selectedCandidate: _selectedCandidate, usage: _usage, ...rest } = back;
      return rest;
    },
  });
