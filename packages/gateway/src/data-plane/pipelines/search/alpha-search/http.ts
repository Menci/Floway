import { createAlphaSearchOperationPipeline } from './operation.ts';
import { alphaSearchDispatchStage } from './stages/dispatch.ts';
import { alphaSearchEncodeStage } from './stages/encode.ts';
import { alphaSearchParseStage } from './stages/parse.ts';
import {
  gatewayOperationFacts,
  type HttpPipelineEntryInput,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required, type ComposedPipeline } from '@floway-dev/pipeline';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export const createAlphaSearchHttpPipeline = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): ComposedPipeline<
  HttpPipelineEntryInput,
  { readonly http: HttpResponseFact | null },
  GatewayServices
> => gatewayOperationFacts<'alphaSearch'>().compose('search:alpha-search:http', {
  entry: {
    'http.url': required<string>(),
    'http.method': required<string>(),
    'http.headers': required<HttpHeaders>(),
    'http.body': required<Uint8Array | null>(),
    'serve.startedAt': required<number>(),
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
