import { geminiGenerateContentTargetPicker } from './dispatch-body.ts';
import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../../common/facts.ts';
import { selectAffinityCandidates } from '../../common/lib/affinity.ts';
import { geminiServeFailureError } from '../../common/lib/protocol-errors.ts';
import { analyzeGeminiGenerateContentAffinity } from '../lib/affinity.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

export const geminiGenerateContentAffinityIngressStage = gatewayOperationFacts<'geminiGenerateContent'>().defineStage({
  name: 'affinity-ingress:gemini-generate-content',
  through: {
    request: {
      needs: {
        candidates: required<readonly ModelCandidate[]>(),
        payload: required<UpstreamPayload<'geminiGenerateContent'>>(),
      },
      provides: {
        candidates: required<readonly ModelCandidate[]>(),
      },
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
    },
  },
  execute: async (facts, scope) => {
    const viable = facts.candidates.filter(candidate =>
      geminiGenerateContentTargetPicker.canServe(candidate.model.endpoints));
    const affinity = await analyzeGeminiGenerateContentAffinity(facts.payload, scope.services.affinityCodec);
    const selection = selectAffinityCandidates(viable, affinity);
    if ('kind' in selection) {
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: geminiServeFailureError(selection, 'generate'),
        },
      };
    }

    return await scope.next({
      ...facts,
      candidates: selection.candidates,
    });
  },
});
