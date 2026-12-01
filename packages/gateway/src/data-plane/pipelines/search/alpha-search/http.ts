import { createAlphaSearchOperationPipeline } from './operation.ts';
import { alphaSearchDispatchStage } from './stages/dispatch.ts';
import { alphaSearchEncodeStage } from './stages/encode.ts';
import { alphaSearchParseStage } from './stages/parse.ts';
import type { HttpPipelineEntryInput, HttpPipelineEntryOutput } from '../../../http/serve-pipeline-http.ts';
import { gatewayOperationFacts, type GatewayAuth } from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type Pipeline } from '@floway-dev/pipeline';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export const createAlphaSearchHttpPipeline = (
  plugins: Readonly<Partial<Record<UpstreamKind, UpstreamPlugin>>>,
): Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
> => gatewayOperationFacts<'alphaSearch'>().compose('alpha-search:http', {
  entry: {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
    'serve.startedAt': required<number>(),
    auth: required<GatewayAuth>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
  },
  stages: [
    alphaSearchParseStage,
    alphaSearchEncodeStage,
  ],
  ending: alphaSearchDispatchStage,
  targets: {
    passthrough: createAlphaSearchOperationPipeline(plugins),
  },
});
