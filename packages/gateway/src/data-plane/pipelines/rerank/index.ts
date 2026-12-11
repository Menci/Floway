import { rerankUsageOptions, type RerankUsage } from './lib/usage.ts';
import { rerankSpace } from './space.ts';
import { createDecodeRerankResponseStage } from './stages/decode-response.ts';
import { filterRerankCandidatesStage } from './stages/filter-candidates.ts';
import { createParseRerankHttpStage } from './stages/parse-http.ts';
import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  encodeBufferedHttpStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  localApiError,
  openaiUnsupportedUpstreamError,
  runFailoverStage,
} from '../common/index.ts';
import { compile, compose, optional } from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const createRerankEntry = (sourceProtocol: RerankSourceProtocol) =>
  compile(compose({
    name: `gateway:rerank:${sourceProtocol}`,
    spaces: [gatewaySpace, protocolOpSpaces.rerank, rerankSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      createParseRerankHttpStage(sourceProtocol),
      encodeBufferedHttpStage,
      createResolveCandidatesStage({
        kind: 'rerank',
        supports: candidate =>
          candidate.model.endpoints.rerank !== undefined
          && candidate.model.rerankTarget !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support rerank.`),
      }),
      filterRerankCandidatesStage,
      runFailoverStage,
      createRecordMeteringStage('rerank', {
        operation: 'rerank',
        responseNeeds: { 'rerank.usage': optional<RerankUsage>() },
        responseConsumes: ['rerank.usage'],
        usage: rerankUsageOptions,
      }),
      createDecodeRerankResponseStage(sourceProtocol),
      createDispatchUpstreamStage('rerank', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('rerank'),
      }),
    ],
  }));
