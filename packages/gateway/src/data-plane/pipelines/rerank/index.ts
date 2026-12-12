import {
  renderRerankHostError,
  rerankGatewayError,
  rerankUnsupportedUpstreamError,
  rerankWrapNonJsonError,
} from './lib/errors.ts';
import { createFilterRerankCandidatesStage } from './stages/filter-candidates.ts';
import { createParseRerankHttpStage } from './stages/parse-http.ts';
import { createTranslateRerankStage } from './stages/translate-response.ts';
import type { UsageQuantities } from '../../../repo/types.ts';
import {
  createDispatchUpstreamStage,
  createEncodeJsonHttpStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_RESPONSE,
  GATEWAY_TARGET_REQUEST,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../common/index.ts';
import {
  compile,
  compose,
  defineSpace,
  type Result,
} from '@floway-dev/pipeline';
import {
  parseDecimalString,
  type RerankSourceProtocol,
} from '@floway-dev/protocols/common';
import type { CanonicalRerankRequest } from '@floway-dev/protocols/rerank';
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

const createRerankEntry = (sourceProtocol: RerankSourceProtocol) => ({
  entry: compile(compose({
    name: `gateway:rerank:${sourceProtocol}`,
    spaces: [gatewaySpace, rerankRenderedSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      createParseRerankHttpStage(sourceProtocol),
      createEncodeJsonHttpStage({
        name: `gateway:rerank:${sourceProtocol}:encode-http`,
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
      runFailoverStage,
      createTranslateRerankStage(sourceProtocol).to({
        target: createRerankTarget(sourceProtocol),
      }),
    ],
  })),
  renderHostError: renderRerankHostError(sourceProtocol),
});

export const cohereV1RerankEntry = createRerankEntry('cohere-v1');
export const cohereV2RerankEntry = createRerankEntry('cohere-v2');
export const jinaV1RerankEntry = createRerankEntry('jina-v1');
export const voyageV1RerankEntry = createRerankEntry('voyage-v1');
