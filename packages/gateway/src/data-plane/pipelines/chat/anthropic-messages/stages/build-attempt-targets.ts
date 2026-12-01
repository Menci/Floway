import type { CandidateEntry } from '../../../common/facts.ts';
import { noViableCandidateFailure } from '../../../common/lib/errors.ts';
import { pluginsByKind } from '../../../common/lib/plugins.ts';
import { chatFactsFor, type ChatAttemptTarget } from '../../common/facts.ts';
import { buildChatAttemptTargets } from '../../common/lib/attempt-targets.ts';
import { analyzeAnthropicMessagesAffinity } from '../lib/affinity/ingress.ts';
import { anthropicMessagesRoutingError } from '../lib/errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'anthropicMessages'>();

export const createBuildAnthropicMessagesAttemptTargetsStage = (
  plugins: readonly UpstreamPlugin[],
) => {
  const byKind = pluginsByKind(plugins);
  return defineStage({
    name: 'anthropicMessages.build-attempt-targets',
    through: {
      request: {
        needs: {
          payload: required<AnthropicMessagesPayload>(),
          candidates: required<readonly CandidateEntry[]>(),
          modelExists: required<boolean>(),
          requestedModel: required<string>(),
        },
        provides: {
          targets: required<readonly ChatAttemptTarget<'anthropicMessages'>[]>(),
        },
        consumes: ['candidates', 'modelExists'],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
    },
    async execute(facts, scope) {
      const { candidates, modelExists, ...rest } = facts;
      const analysis = await analyzeAnthropicMessagesAffinity(rest.payload, scope.services.affinity);
      const targets = buildChatAttemptTargets(
        'anthropicMessages',
        candidates,
        analysis,
        byKind,
        (payload, candidate) => ({ ...payload, model: candidate.model.id }),
      );
      if ('kind' in targets || targets.length === 0) {
        const failure = 'kind' in targets ? targets : noViableCandidateFailure(modelExists, rest.requestedModel);
        return anthropicMessagesRoutingError(failure, 'generate');
      }
      return await scope.next({ ...rest, targets });
    },
  });
};
