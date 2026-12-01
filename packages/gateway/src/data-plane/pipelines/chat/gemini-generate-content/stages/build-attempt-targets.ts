import type { CandidateEntry } from '../../../common/facts.ts';
import { noViableCandidateFailure } from '../../../common/lib/errors.ts';
import { pluginsByKind } from '../../../common/lib/plugins.ts';
import { chatFactsFor, type ChatAttemptTarget } from '../../common/facts.ts';
import { buildChatAttemptTargets } from '../../common/lib/attempt-targets.ts';
import { analyzeGeminiGenerateContentAffinity } from '../lib/affinity/ingress.ts';
import { geminiGenerateContentRoutingError } from '../lib/errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'geminiGenerateContent'>();

export const createBuildGeminiGenerateContentAttemptTargetsStage = (
  plugins: readonly UpstreamPlugin[],
) => {
  const byKind = pluginsByKind(plugins);
  return defineStage({
    name: 'geminiGenerateContent.build-attempt-targets',
    through: {
      request: {
        needs: {
          payload: required<GeminiGenerateContentPayload>(),
          candidates: required<readonly CandidateEntry[]>(),
          modelExists: required<boolean>(),
          requestedModel: required<string>(),
        },
        provides: {
          targets: required<readonly ChatAttemptTarget<'geminiGenerateContent'>[]>(),
        },
        consumes: ['candidates', 'modelExists'],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
      },
    },
    async execute(facts, scope) {
      const { candidates, modelExists, ...rest } = facts;
      const analysis = await analyzeGeminiGenerateContentAffinity(rest.payload, scope.services.affinity);
      const targets = buildChatAttemptTargets('geminiGenerateContent', candidates, analysis, byKind);
      if ('kind' in targets || targets.length === 0) {
        const failure = 'kind' in targets ? targets : noViableCandidateFailure(modelExists, rest.requestedModel);
        return geminiGenerateContentRoutingError(failure, 'generate');
      }
      return await scope.next({ ...rest, targets });
    },
  });
};
