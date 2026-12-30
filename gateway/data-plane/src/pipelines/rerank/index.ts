import {
  createDispatchUpstreamStage,
  createEncodeProtocolResponseStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  createRetainOnClientDisconnectStage,
  defineHttpRoute,
  GATEWAY_CORE_RESPONSE,
  GATEWAY_TARGET_REQUEST,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  readHttpRequestStage,
  runFailoverStage,
} from '../common/index.ts';
import {
  renderRerankHostError,
  rerankGatewayError,
  rerankUnsupportedUpstreamError,
  rerankWrapNonJsonError,
} from './lib/errors.ts';
import { createFilterRerankCandidatesStage } from './stages/filter-candidates.ts';
import { createParseRerankHttpStage } from './stages/parse-http.ts';
import { createTranslateRerankStage } from './stages/translate-response.ts';
import type { UsageQuantities } from '@floway-dev/gateway-contracts';
import {
  compose,
  defineSpace,
  type Result,
} from '@floway-dev/pipeline';
import { parseDecimalString } from '@floway-dev/pricing';
import type { RerankSourceProtocol } from '@floway-dev/protocols/rerank';
import type { CanonicalRerankRequest } from '@floway-dev/translate/rerank';
import {
  protocolOpSpaces,
  type OperationOk,
  type ProtocolOperationError,
} from '@floway-dev/upstream';

const rerankRenderedSpace = defineSpace<
  { payload: CanonicalRerankRequest },
  { response: Result<OperationOk<Record<string, unknown>>, ProtocolOperationError<'rerank'>> }
>();

const createRerankTarget = (sourceProtocol: RerankSourceProtocol) =>
  compose({
    name: `gateway:rerank:${sourceProtocol}:target`,
    spaces: [gatewaySpace, protocolOpSpaces.rerank],
    request: GATEWAY_TARGET_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createRetainOnClientDisconnectStage('rerank'),
      createRecordMeteringStage('rerank', {
        operation: 'rerank',
        usage: {
          extractFromResult: (result, ctx) => {
            const quantities: UsageQuantities = {};
            if (result.searchUnits !== undefined) {
              quantities.rerank_searches = parseDecimalString(String(result.searchUnits));
            }
            if (result.totalTokens !== undefined) {
              quantities.input_tokens = parseDecimalString(String(result.totalTokens));
            }
            return [{
              identity: ctx.identity,
              quantities,
            }];
          },
        },
      }),
      createDispatchUpstreamStage('rerank', {
        unsupportedUpstreamError: rerankUnsupportedUpstreamError(sourceProtocol),
      }),
    ],
  });

const createRerankRoute = (sourceProtocol: RerankSourceProtocol) => {
  const target = createRerankTarget(sourceProtocol);
  return defineHttpRoute(
    anchors => compose({
      name: `gateway:rerank:${sourceProtocol}`,
      spaces: [gatewaySpace, rerankRenderedSpace],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [
        ...anchors.beforeReadBody,
        readHttpRequestStage,
        createParseRerankHttpStage(sourceProtocol),
        ...anchors.afterParse,
        createEncodeProtocolResponseStage({
          name: `gateway:rerank:${sourceProtocol}:encode-protocol-response`,
          wrapNonJson: rerankWrapNonJsonError(sourceProtocol),
        }),
        createResolveCandidatesStage({
          kind: 'rerank',
          supports: candidate =>
            candidate.model.endpoints.rerank !== undefined
            && candidate.model.rerankTarget !== undefined,
          missingModelError: modelId =>
            rerankGatewayError(sourceProtocol, 404, `Model ${modelId} is not available on any configured upstream.`),
          unsupportedModelError: modelId =>
            rerankGatewayError(sourceProtocol, 400, `Model ${modelId} does not support rerank.`),
        }),
        createFilterRerankCandidatesStage(sourceProtocol),
        ...anchors.afterRouting,
        runFailoverStage,
        ...anchors.perAttempt,
        createTranslateRerankStage(sourceProtocol).to({
          target,
        }),
      ],
    }),
    renderRerankHostError(sourceProtocol),
  );
};

export const cohereV1RerankRoute = createRerankRoute('cohere-v1');
export const cohereV2RerankRoute = createRerankRoute('cohere-v2');
export const jinaV1RerankRoute = createRerankRoute('jina-v1');
export const voyageV1RerankRoute = createRerankRoute('voyage-v1');
