import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts, type GatewayAuth, type UsageEntry } from '../../../common/facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Deferred } from '@floway-dev/pipeline';
import type { OpenAIAudioTranscriptionsPayload } from '@floway-dev/protocols/openai-audio';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const openaiAudioTranscriptionsEnterEgressStage = gatewayOperationFacts<'openaiAudioTranscriptions'>().defineStage({
  name: 'openai-audio-transcriptions:enter-egress',
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      candidate: required<ModelCandidate>(),
      payload: required<OpenAIAudioTranscriptionsPayload>(),
    },
  },
  into: {
    egress: {
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiAudioTranscriptions'>>(),
          usage: required<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
  },
  execute: async (facts, scope) => await scope.into.egress(facts),
});
