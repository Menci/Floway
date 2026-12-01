import type { CandidateEntry } from '../../../common/facts.ts';
import { noViableCandidateFailure } from '../../../common/lib/errors.ts';
import { pluginsByKind } from '../../../common/lib/plugins.ts';
import { chatFactsFor, type ChatAttemptTarget } from '../../common/facts.ts';
import { buildChatAttemptTargets } from '../../common/lib/attempt-targets.ts';
import { analyzeOpenAIChatCompletionsAffinity } from '../lib/affinity/ingress.ts';
import { openaiChatCompletionsRoutingError } from '../lib/errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamOutcome, UpstreamPlugin } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiChatCompletions'>();

export const createBuildOpenAIChatCompletionsAttemptTargetsStage = (
  plugins: readonly UpstreamPlugin[],
) => {
  const byKind = pluginsByKind(plugins);
  return defineStage({
    name: 'openaiChatCompletions.build-attempt-targets',
    through: {
      request: {
        needs: {
          payload: required<OpenAIChatCompletionsPayloadEx>(),
          candidates: required<readonly CandidateEntry[]>(),
          modelExists: required<boolean>(),
          requestedModel: required<string>(),
        },
        provides: {
          targets: required<readonly ChatAttemptTarget<'openaiChatCompletions'>[]>(),
        },
        consumes: ['candidates', 'modelExists'],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
    async execute(facts, scope) {
      const { candidates, modelExists, ...rest } = facts;
      const analysis = await analyzeOpenAIChatCompletionsAffinity(rest.payload, scope.services.affinity);
      const targets = buildChatAttemptTargets(
        'openaiChatCompletions',
        candidates,
        analysis,
        byKind,
        (payload, candidate) => ({ ...payload, model: candidate.model.id }),
      );
      if ('kind' in targets || targets.length === 0) {
        const failure = 'kind' in targets ? targets : noViableCandidateFailure(modelExists, rest.requestedModel);
        return openaiChatCompletionsRoutingError(failure);
      }
      return await scope.next({ ...rest, targets });
    },
  });
};
