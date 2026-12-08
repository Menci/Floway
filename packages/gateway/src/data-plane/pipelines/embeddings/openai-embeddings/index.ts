import { parseOpenAIEmbeddingsHttpStage } from './stages/parse-http.ts';
import type { TokenUsage } from '../../../../repo/types.ts';
import { tokenUsage } from '../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEncodeScalarHttpStage,
  createEnterCoreStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRunFailoverStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  localApiError,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../../common/index.ts';
import {
  compile,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export const tokenUsageFromOpenAIEmbeddingsBody = (body: unknown): TokenUsage | null => {
  if (!body || typeof body !== 'object') return null;
  const { usage } = body as { usage?: unknown };
  if (!usage || typeof usage !== 'object') return null;
  const promptTokens = (usage as { prompt_tokens?: unknown }).prompt_tokens;
  return typeof promptTokens === 'number' ? tokenUsage({ input: promptTokens }) : null;
};

const encodeOpenAIEmbeddingsHttpStage = createEncodeScalarHttpStage('openaiEmbeddings', {
  bodyEncoding: 'json',
});

export const createOpenAIEmbeddingsEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices> => {
  const core = gatewayCoreSpaces.openaiEmbeddings.compose('gateway:openai-embeddings:core', {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('openaiEmbeddings', {
        kind: 'embedding',
        supports: candidate => candidate.model.endpoints.openaiEmbeddings !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the /embeddings endpoint.`),
      }),
      createRunFailoverStage('openaiEmbeddings'),
      createRecordMeteringStage('openaiEmbeddings', {
        operation: 'embeddings',
        usage: {
          extractFromResult: (result, ctx) => [
            usageEntryFromTokenUsage(ctx.identity, tokenUsageFromOpenAIEmbeddingsBody(result)),
          ],
        },
      }),
      createDispatchUpstreamStage('openaiEmbeddings', {
        billable: true,
      }).to(buildUpstreamTargetsForOp(plugins, 'openaiEmbeddings')),
    ],
  });

  return compile(gatewayHttpSpaces.openaiEmbeddings.compose('gateway:openai-embeddings:http', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseOpenAIEmbeddingsHttpStage,
      encodeOpenAIEmbeddingsHttpStage,
      createEnterCoreStage('openaiEmbeddings').to({ core }),
    ],
  }));
};
