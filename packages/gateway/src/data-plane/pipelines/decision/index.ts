import { createDecodeDecisionResponseStage } from './stages/decode-response.ts';
import { createParseDecisionHttpStage } from './stages/parse-http.ts';
import {
  createDispatchUpstreamStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  encodeBufferedHttpStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  localApiError,
  runFailoverStage,
} from '../common/index.ts';
import { compile, compose } from '@floway-dev/pipeline';
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const createDecisionEntry = (sourceProtocol: DecisionProtocol) =>
  compile(compose({
    name: `gateway:decision:${sourceProtocol}`,
    spaces: [gatewaySpace, protocolOpSpaces.decision],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      createParseDecisionHttpStage(sourceProtocol),
      encodeBufferedHttpStage,
      createResolveCandidatesStage({
        kind: 'decision',
        supports: candidate =>
          candidate.model.endpoints.decision !== undefined
          && candidate.model.decisionTarget !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support decision.`),
      }),
      runFailoverStage,
      createRecordMeteringStage('decision', { operation: 'decision' }),
      createDecodeDecisionResponseStage(sourceProtocol),
      createDispatchUpstreamStage('decision'),
    ],
  }));
