import { parseOpenAIImagesGenerationsHttpStage } from './stages/parse-http.ts';
import { tokenUsageFromOpenAIImagesBody } from '../../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  enterCoreStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayBodySpace,
  gatewayCandidatesSpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  inboundHttpSpace,
  localApiError,
  modelRoutedSpace,
  outboundHttpHeadSpace,
  runFailoverStage,
  usageEntryFromTokenUsage,
  type GatewayCoreOutput,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../../common/index.ts';
import { createOpenAIImagesStreamUsageAccumulator } from '../lib/usage.ts';
import { encodeOpenAIImagesHttpStage } from '../stages/encode-http.ts';
import {
  compile,
  compose,
  type CompiledPipeline,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  isOpenAIImagesErrorEvent,
  type OpenAIImagesGenerationsPayload,
} from '@floway-dev/protocols/openai-images';
import { protocolOpSpaces, type UpstreamPlugin } from '@floway-dev/upstream';

export interface OpenAIImagesGenerationsSubRequestInput {
  'inbound.http.headers': HttpHeaders;
  modelId: string;
  payload: OpenAIImagesGenerationsPayload;
}

export type OpenAIImagesGenerationsSubRequestOutput = GatewayCoreOutput<'openaiImagesGenerations'>;

const createGenerationsCorePipeline = (
  name: string,
  plugins: readonly UpstreamPlugin[],
) =>
  compose({
    name,
    spaces: [gatewayBodySpace, modelRoutedSpace, gatewayCandidatesSpace, protocolOpSpaces.openaiImagesGenerations],
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage({
        kind: 'image',
        supports: candidate => candidate.model.endpoints.openaiImagesGenerations !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`, { code: 'model_not_found' }),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the /images/generations endpoint.`, { code: 'model_not_supported' }),
      }),
      runFailoverStage,
      createRecordMeteringStage('openaiImagesGenerations', {
        operation: 'image_generation',
        isInBandError: item => isOpenAIImagesErrorEvent(item.event),
        usage: {
          extractFromResult: (result, ctx) => [
            usageEntryFromTokenUsage(ctx.identity, tokenUsageFromOpenAIImagesBody(result)),
          ],
          createStreamAccumulator: createOpenAIImagesStreamUsageAccumulator,
        },
      }),
      createDispatchUpstreamStage('openaiImagesGenerations').to(
        buildUpstreamTargetsForOp(plugins, 'openaiImagesGenerations'),
      ),
    ],
  });

export const createOpenAIImagesGenerationsSubRequestEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<OpenAIImagesGenerationsSubRequestInput, OpenAIImagesGenerationsSubRequestOutput, GatewayServices> =>
  compile(createGenerationsCorePipeline('gateway:openai-images-generations:sub-request', plugins));

export const createOpenAIImagesGenerationsEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> => {
  const core = createGenerationsCorePipeline('gateway:openai-images-generations:core', plugins);
  return compile(compose({
    name: 'gateway:openai-images-generations:http',
    spaces: [inboundHttpSpace, outboundHttpHeadSpace, modelRoutedSpace, protocolOpSpaces.openaiImagesGenerations],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIImagesGenerationsHttpStage,
      encodeOpenAIImagesHttpStage,
      enterCoreStage.to({ core }),
    ],
  }));
};
