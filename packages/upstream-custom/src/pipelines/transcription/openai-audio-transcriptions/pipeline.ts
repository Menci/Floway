import { openaiAudioTranscriptionsSpace } from './lib/facts.ts';
import { openaiAudioTranscriptionsDial } from './stages/dial.ts';
import { openaiAudioTranscriptionsHttp } from './stages/http.ts';
import { createFilterIngressHeadersStage } from '../../common/stages/filter-ingress-headers.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type {
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamPipeline,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const openaiAudioTranscriptions: UpstreamPipeline<'openaiAudioTranscriptions'> = openaiAudioTranscriptionsSpace.compose(
  'custom.openaiAudioTranscriptions',
  {
    entry: {
      'http.headers': required<HttpHeaders>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
      payload: required<UpstreamPayload<'openaiAudioTranscriptions'>>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiAudioTranscriptions'>>(),
    },
    stages: [
      createFilterIngressHeadersStage<'openaiAudioTranscriptions'>('bearer'),
      openaiAudioTranscriptionsDial,
    ],
    ending: openaiAudioTranscriptionsHttp,
  },
);
