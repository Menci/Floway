import type { CandidateEntry } from '../../../common/facts.ts';
import { buildGeminiCountTokensAffinityTargets } from '../lib/affinity.ts';
import { geminiGenerateContentCountTokensSpace, type GeminiCountTokensAttemptTarget } from '../lib/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { GeminiGenerateContentCountTokensPayload } from '@floway-dev/protocols/gemini-generate-content';

const { defineStage } = geminiGenerateContentCountTokensSpace;

export const buildGeminiGenerateContentCountTokensTargets = defineStage({
  name: 'geminiGenerateContentCountTokens.build-targets',
  through: {
    request: {
      needs: {
        requestedModel: required<string>(),
        candidates: required<readonly CandidateEntry[]>(),
        payload: required<GeminiGenerateContentCountTokensPayload>(),
      },
      provides: {
        attemptTargets: required<readonly GeminiCountTokensAttemptTarget[]>(),
      },
      consumes: ['requestedModel', 'candidates', 'payload'],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const { requestedModel: _requestedModel, candidates, payload, ...rest } = facts;
    const attemptTargets = await buildGeminiCountTokensAffinityTargets(
      payload,
      candidates,
      scope.services.affinity,
    );
    return await scope.next({ ...rest, attemptTargets });
  },
});
