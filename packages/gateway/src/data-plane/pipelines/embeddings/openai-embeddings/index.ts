import { parseOpenAIEmbeddingsHttpStage } from './stages/parse-http.ts';
import type { TokenUsage } from '../../../../repo/types.ts';
import { tokenUsage } from '../../../shared/telemetry/usage.ts';
import {
  createDispatchUpstreamStage,
  createEncodeJsonHttpStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
  usageEntryFromTokenUsage,
} from '../../common/index.ts';
import {
  localApiError,
  renderOpenAIHostError,
  openaiUnsupportedUpstreamError,
  wrapNonJsonApiError,
} from '../../common/lib/openai-errors.ts';
import { compile, compose } from '@floway-dev/pipeline';
import type { OpenAIEmbeddingsResultEx } from '@floway-dev/protocols/openai-embeddings';
import { protocolOpSpaces } from '@floway-dev/upstream';

const tokenUsageFromOpenAIEmbeddingsBody = (body: OpenAIEmbeddingsResultEx): TokenUsage | null => {
  const promptTokens = body.usage?.prompt_tokens;
  return typeof promptTokens === 'number' ? tokenUsage({ input: promptTokens }) : null;
};

const encodeOpenAIEmbeddingsHttpStage = createEncodeJsonHttpStage({
  name: 'gateway:openai-embeddings:encode-http',
  wrapNonJson: wrapNonJsonApiError,
});

export const openaiEmbeddingsEntry = {
  entry: compile(compose({
    name: 'gateway:openai-embeddings',
    spaces: [gatewaySpace, protocolOpSpaces.openaiEmbeddings],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIEmbeddingsHttpStage,
      encodeOpenAIEmbeddingsHttpStage,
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
      createDispatchUpstreamStage('openaiEmbeddings', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiEmbeddings'),
      }),
    ],
  })),
  renderHostError: renderOpenAIHostError,
};
