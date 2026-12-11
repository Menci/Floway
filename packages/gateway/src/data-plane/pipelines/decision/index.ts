import { decisionUsageOptions } from './lib/usage.ts';
import { createParseDecisionHttpStage } from './stages/parse-http.ts';
import { createTranslateDecisionStage } from './stages/translate-response.ts';
import {
  createDispatchUpstreamStage,
  createEncodeJsonHttpStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  internalDebugPanicResponse,
  localApiError,
  openaiPanicResponse,
  openaiUnsupportedUpstreamError,
  runFailoverStage,
} from '../common/index.ts';
import {
  compile,
  compose,
  defineSpace,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import type { CanonicalDecisionRequest } from '@floway-dev/protocols/decision';
import {
  protocolOpSpaces,
  type OperationOk,
  type ProtocolOperationError,
} from '@floway-dev/upstream';

const decisionRenderedSpace = defineSpace<
  { payload: CanonicalDecisionRequest },
  { response: Result<OperationOk<Record<string, unknown>>, ProtocolOperationError<'decision'>> }
>();

const DECISION_TARGET_REQUEST = {
  'inbound.http.headers': required,
  upstream: required,
  model: required,
  payload: required,
  decisionTarget: required,
} as const;

const createDecisionTarget = () =>
  compose({
    name: 'gateway:decision:target',
    spaces: [gatewaySpace, protocolOpSpaces.decision],
    request: DECISION_TARGET_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createRecordMeteringStage('decision', {
        operation: 'decision',
        usage: decisionUsageOptions,
      }),
      createDispatchUpstreamStage('decision', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('decision'),
      }),
    ],
  });

export const createDecisionEntry = (sourceProtocol: DecisionProtocol) => ({
  entry: compile(compose({
    name: `gateway:decision:${sourceProtocol}`,
    spaces: [gatewaySpace, decisionRenderedSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      createParseDecisionHttpStage(sourceProtocol),
      createEncodeJsonHttpStage({
        name: `gateway:decision:${sourceProtocol}:encode-http`,
      }),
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
      createTranslateDecisionStage(sourceProtocol).to({
        target: createDecisionTarget(),
      }),
    ],
  })),
  panicResponse: sourceProtocol === 'openai-decisions'
    ? openaiPanicResponse
    : internalDebugPanicResponse,
});
