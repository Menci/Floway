import { createOpenAIImagesGenerationsCore } from './lib/core.ts';
import { parseOpenAIImagesGenerations } from './stages/parse.ts';
import {
  gatewayFactsFor,
  type GatewayHttpRequestFacts,
  type HttpResponseExit,
  type SelectedCandidate,
  type UsageObservation,
} from '../../common/facts.ts';
import { createOpenAISseWireEncoder } from '../../common/lib/streaming.ts';
import type { GatewayServices } from '../../common/services.ts';
import { createEncodeSseStage } from '../../common/stages/encode-sse.ts';
import { createUnsupportedProviderStage } from '../../common/stages/unsupported-provider.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

const { compose } = gatewayFactsFor<'openaiImagesGenerations'>();

export const createOpenAIImagesGenerationsHttpPipeline = (
  plugins: readonly UpstreamPlugin[],
): Pipeline<GatewayHttpRequestFacts, HttpResponseExit, GatewayServices> => {
  const { stages, ending, targets } = createOpenAIImagesGenerationsCore(plugins);
  const entry = {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
    'serve.startedAt': required<number>(),
  };
  const exit = {
    http: required<HttpResponseFact | null>(),
    usage: optional<Deferred<UsageObservation>>(),
    candidate: optional<SelectedCandidate>(),
  };
  const allStages = [
    parseOpenAIImagesGenerations,
    createEncodeSseStage<'openaiImagesGenerations'>({
      name: 'openaiImagesGenerations.encode',
      stream: createOpenAISseWireEncoder,
    }),
    ...stages,
  ] as const;
  return Object.keys(targets).length > 0
    ? compose('openaiImagesGenerations.http', {
        entry,
        exit,
        stages: allStages,
        ending,
        targets,
      })
    : compose('openaiImagesGenerations.http', {
        entry,
        exit,
        stages: allStages,
        ending: createUnsupportedProviderStage('openaiImagesGenerations'),
      });
};
