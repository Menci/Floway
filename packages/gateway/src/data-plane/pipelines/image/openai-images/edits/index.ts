import { parseOpenAIImagesEditsHttpStage } from './stages/parse-http.ts';
import { tokenUsageFromOpenAIImagesBody } from '../../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEnterCoreStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRunFailoverStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  localApiError,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../../common/index.ts';
import { createOpenAIImagesStreamUsageAccumulator } from '../lib/usage.ts';
import { createEncodeOpenAIImagesHttpStage } from '../stages/encode-http.ts';
import {
  compile,
  type CompiledPipeline,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import {
  isOpenAIImagesErrorEvent,
  type OpenAIImagesEditsRequest,
} from '@floway-dev/protocols/openai-images';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamPlugin,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export interface OpenAIImagesEditsSubRequestInput {
  'inbound.http.headers': HttpHeaders;
  modelId: string;
  payload: OpenAIImagesEditsRequest;
}

export interface OpenAIImagesEditsSubRequestOutput {
  'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  response: Result<
    UpstreamProtocolResponse<'openaiImagesEdits'>,
    UpstreamOperationError<'openaiImagesEdits'>
  >;
}

const encodeOpenAIImagesEditsHttpStage = createEncodeOpenAIImagesHttpStage('openaiImagesEdits');

const createEditsCorePipeline = (
  name: string,
  plugins: readonly UpstreamPlugin[],
) =>
  gatewayCoreSpaces.openaiImagesEdits.compose(name, {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('openaiImagesEdits', {
        kind: 'image',
        supports: candidate => candidate.model.endpoints.openaiImagesEdits !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`, { code: 'model_not_found' }),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the /images/edits endpoint.`, { code: 'model_not_supported' }),
      }),
      createRunFailoverStage('openaiImagesEdits'),
      createRecordMeteringStage('openaiImagesEdits', {
        operation: 'image_edit',
        isInBandError: item => isOpenAIImagesErrorEvent(item.event),
        usage: {
          extractFromResult: (result, ctx) => [
            usageEntryFromTokenUsage(ctx.identity, tokenUsageFromOpenAIImagesBody(result)),
          ],
          createStreamAccumulator: createOpenAIImagesStreamUsageAccumulator,
        },
      }),
      createDispatchUpstreamStage('openaiImagesEdits').to(
        buildUpstreamTargetsForOp(plugins, 'openaiImagesEdits'),
      ),
    ],
  });

export const createOpenAIImagesEditsSubRequestEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<OpenAIImagesEditsSubRequestInput, OpenAIImagesEditsSubRequestOutput, GatewayServices> =>
  compile(createEditsCorePipeline('gateway:openai-images-edits:sub-request', plugins));

export const createOpenAIImagesEditsEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> => {
  const core = createEditsCorePipeline('gateway:openai-images-edits:core', plugins);
  return compile(gatewayHttpSpaces.openaiImagesEdits.compose('gateway:openai-images-edits:http', {
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIImagesEditsHttpStage,
      encodeOpenAIImagesEditsHttpStage,
      createEnterCoreStage('openaiImagesEdits').to({ core }),
    ],
  }));
};
