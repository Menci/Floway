import { parseOpenAIEmbeddingsHttpStage } from './stages/parse-http.ts';
import type { TokenUsage } from '../../../../repo/types.ts';
import { tokenUsage } from '../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEncodeJsonHttpStage,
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
  type GatewayServices,
  type InboundHttpRequest,
  type InboundHttpResponse,
} from '../../common/index.ts';
import {
  compile,
  compose,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import { protocolOpSpaces, type UpstreamPlugin } from '@floway-dev/upstream';

const tokenUsageFromOpenAIEmbeddingsBody = (body: unknown): TokenUsage | null => {
  if (!body || typeof body !== 'object') return null;
  const { usage } = body as { usage?: unknown };
  if (!usage || typeof usage !== 'object') return null;
  const promptTokens = (usage as { prompt_tokens?: unknown }).prompt_tokens;
  return typeof promptTokens === 'number' ? tokenUsage({ input: promptTokens }) : null;
};

const encodeOpenAIEmbeddingsHttpStage = createEncodeJsonHttpStage({
  name: 'gateway:openai-embeddings:encode-http',
});

export const createOpenAIEmbeddingsEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<InboundHttpRequest, InboundHttpResponse, GatewayServices> => {
  const core = compose({
    name: 'gateway:openai-embeddings:core',
    spaces: [gatewayBodySpace, modelRoutedSpace, gatewayCandidatesSpace, protocolOpSpaces.openaiEmbeddings],
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage({
        kind: 'embedding',
        supports: candidate => candidate.model.endpoints.openaiEmbeddings !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the /embeddings endpoint.`),
      }),
      runFailoverStage,
      createRecordMeteringStage('openaiEmbeddings', {
        operation: 'embeddings',
        usage: {
          extractFromResult: (result, ctx) => [
            usageEntryFromTokenUsage(ctx.identity, tokenUsageFromOpenAIEmbeddingsBody(result)),
          ],
        },
      }),
      createDispatchUpstreamStage('openaiEmbeddings').to(
        buildUpstreamTargetsForOp(plugins, 'openaiEmbeddings'),
      ),
    ],
  });

  return compile(compose({
    name: 'gateway:openai-embeddings:http',
    spaces: [inboundHttpSpace, outboundHttpHeadSpace, modelRoutedSpace, protocolOpSpaces.openaiEmbeddings],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIEmbeddingsHttpStage,
      encodeOpenAIEmbeddingsHttpStage,
      enterCoreStage.to({ core }),
    ],
  }));
};
