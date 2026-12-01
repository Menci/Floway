import type { CandidateEntry } from '../../../common/facts.ts';
import { noViableCandidateFailure } from '../../../common/lib/errors.ts';
import { pluginsByKind } from '../../../common/lib/plugins.ts';
import { buildChatAttemptTargets } from '../../common/lib/attempt-targets.ts';
import { analyzeOpenAIResponsesAffinity } from '../../openai-responses/lib/affinity/ingress.ts';
import { renderOpenAIResponsesFailure } from '../../openai-responses/lib/errors.ts';
import {
  compactGenerationPayload,
  openaiResponsesCompactSpace,
  type CompactAttemptTarget,
} from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesCompactPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

const { defineStage } = openaiResponsesCompactSpace;

export const createBuildOpenAIResponsesCompactTargetsStage = (
  plugins: readonly UpstreamPlugin[],
) => {
  const byKind = pluginsByKind(plugins);
  return defineStage({
    name: 'openaiResponsesCompact.build-attempt-targets',
    through: {
      request: {
        needs: {
          payload: required<CanonicalOpenAIResponsesCompactPayload>(),
          candidates: required<readonly CandidateEntry[]>(),
          modelExists: required<boolean>(),
          requestedModel: required<string>(),
        },
        provides: {
          compactTargets: required<readonly CompactAttemptTarget[]>(),
        },
        consumes: ['candidates', 'modelExists', 'payload'],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
      },
    },
    async execute(facts, scope) {
      const { payload, candidates, modelExists, ...rest } = facts;
      const analysis = await analyzeOpenAIResponsesAffinity(
        compactGenerationPayload(payload),
        scope.services.affinity,
      );
      const targets = buildChatAttemptTargets(
        'openaiResponses',
        candidates,
        analysis,
        byKind,
        (projected, candidate) => ({ ...projected, model: candidate.model.id }),
      );
      if ('kind' in targets || targets.length === 0) {
        const failure = 'kind' in targets ? targets : noViableCandidateFailure(modelExists, rest.requestedModel);
        return renderOpenAIResponsesFailure(failure);
      }

      const compactTargets: readonly CompactAttemptTarget[] = targets.map(({ payload: projected, ...target }) => ({
        ...target,
        payload: {
          ...projected,
          ...(payload.prompt_cache_options === null ? { prompt_cache_options: null } : {}),
        },
      }));
      return await scope.next({ ...rest, compactTargets });
    },
  });
};
