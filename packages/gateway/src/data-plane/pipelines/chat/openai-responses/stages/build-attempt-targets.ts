import type { CandidateEntry } from '../../../common/facts.ts';
import { noViableCandidateFailure } from '../../../common/lib/errors.ts';
import { pluginsByKind } from '../../../common/lib/plugins.ts';
import { chatFactsFor, type ChatAttemptTarget } from '../../common/facts.ts';
import { buildChatAttemptTargets } from '../../common/lib/attempt-targets.ts';
import { analyzeOpenAIResponsesAffinity } from '../lib/affinity/ingress.ts';
import { renderOpenAIResponsesFailure } from '../lib/errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const createBuildOpenAIResponsesAttemptTargetsStage = (
  plugins: readonly UpstreamPlugin[],
) => {
  const byKind = pluginsByKind(plugins);
  return defineStage({
    name: 'openaiResponses.build-attempt-targets',
    through: {
      request: {
        needs: {
          payload: required<CanonicalOpenAIResponsesPayload>(),
          candidates: required<readonly CandidateEntry[]>(),
          modelExists: required<boolean>(),
          requestedModel: required<string>(),
        },
        provides: {
          targets: required<readonly ChatAttemptTarget<'openaiResponses'>[]>(),
        },
        consumes: ['candidates', 'modelExists'],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
    },
    execute(facts, scope) {
      const { candidates, modelExists, ...rest } = facts;
      return analyzeOpenAIResponsesAffinity(rest.payload, scope.services.affinity).then(analysis => {
        const targets = buildChatAttemptTargets(
          'openaiResponses',
          candidates,
          analysis,
          byKind,
          (payload, candidate) => ({ ...payload, model: candidate.model.id }),
        );
        if ('kind' in targets || targets.length === 0) {
          const failure = 'kind' in targets ? targets : noViableCandidateFailure(modelExists, rest.requestedModel);
          return renderOpenAIResponsesFailure(failure);
        }
        return scope.next({ ...rest, targets });
      });
    },
  });
};
