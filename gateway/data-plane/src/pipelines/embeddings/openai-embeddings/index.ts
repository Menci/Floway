import { tokenUsage } from '../../../shared/metering/usage.ts';
import {
  createDispatchUpstreamStage,
  createEncodeProtocolResponseStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRetainOnClientDisconnectStage,
  defineHttpRoute,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  readHttpRequestStage,
  runFailoverStage,
  usageEntryFromTokenUsage,
} from '../../common/index.ts';
import {
  localApiError,
  renderOpenAIHostError,
  openaiUnsupportedUpstreamError,
  wrapNonJsonApiError,
} from '../../common/lib/openai-errors.ts';
import { parseOpenAIEmbeddingsHttpStage } from './stages/parse-http.ts';
import type { TokenUsage } from '@floway-dev/gateway-contracts';
import { readFiniteJsonNumber } from '@floway-dev/json-shared';
import { compose } from '@floway-dev/pipeline';
import type { OpenAIEmbeddingsResultEx } from '@floway-dev/protocols/openai-embeddings';
import { protocolOpSpaces } from '@floway-dev/upstream';

const tokenUsageFromOpenAIEmbeddingsBody = (body: OpenAIEmbeddingsResultEx): TokenUsage | null => {
  const promptTokens = readFiniteJsonNumber(body.usage?.prompt_tokens);
  return promptTokens !== undefined ? tokenUsage({ input: promptTokens }) : null;
};

const encodeOpenAIEmbeddingsResponseStage = createEncodeProtocolResponseStage({
  name: 'gateway:openai-embeddings:encode-protocol-response',
  wrapNonJson: wrapNonJsonApiError,
});

export const openaiEmbeddingsRoute = defineHttpRoute(
  anchors => compose({
    name: 'gateway:openai-embeddings',
    spaces: [gatewaySpace, protocolOpSpaces.openaiEmbeddings],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      ...anchors.beforeReadBody,
      readHttpRequestStage,
      parseOpenAIEmbeddingsHttpStage,
      ...anchors.afterParse,
      encodeOpenAIEmbeddingsResponseStage,
      createResolveCandidatesStage({
        kind: 'embedding',
        supports: candidate => candidate.model.endpoints.openaiEmbeddings !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the /embeddings endpoint.`),
      }),
      ...anchors.afterRouting,
      runFailoverStage,
      ...anchors.perAttempt,
      createRetainOnClientDisconnectStage('openaiEmbeddings'),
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
  }),
  renderOpenAIHostError,
);
