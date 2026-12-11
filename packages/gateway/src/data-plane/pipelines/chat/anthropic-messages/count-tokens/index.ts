import { parseAnthropicMessagesCountTokensHttpStage } from './stages/parse-http.ts';
import {
  anthropicMessagesCountTokensTargetPicker,
  routeAnthropicMessagesCountTokensTargetStage,
} from './stages/route-target.ts';
import {
  createDispatchUpstreamStage,
  createEncodeJsonHttpStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../../common/index.ts';
import {
  affinityCodecFor,
  CHAT_ANTHROPIC_TARGET_REQUEST,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
  type ChatCountTokensTargetPipelines,
} from '../../common/index.ts';
import {
  projectAnthropicMessagesAffinityIngress,
  unwrapAnthropicMessagesAffinity,
} from '../lib/affinity.ts';
import {
  anthropicMessagesGatewayError,
  anthropicMessagesMissingModelError,
  anthropicMessagesRoutingUnavailableError,
  anthropicMessagesUnsupportedModelError,
  wrapNonJsonAnthropicMessagesError,
} from '../lib/encode-http.ts';
import {
  buildWebSearchInvalidRequestError,
  prepareAnthropicMessagesWebSearchShimRequest,
  shouldRunWebSearchShim,
} from '../lib/web-search-shim.ts';
import { shapeAnthropicMessagesRequestStage } from '../stages/shape-request.ts';
import { stripAnthropicMessagesBillingAttributionStage } from '../stages/strip-billing-attribution.ts';
import { compile, compose, defineStep, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import {
  protocolOpSpaces,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

const encodeAnthropicMessagesCountTokensHttpStage = createEncodeJsonHttpStage({
  name: 'gateway:anthropic-messages-count-tokens:encode-http',
  wrapNonJson: wrapNonJsonAnthropicMessagesError,
});

const prepareAnthropicMessagesCountTokensWebSearchStage = defineStep({
  name: 'gateway:anthropic-messages-count-tokens:prepare-web-search',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayloadEx>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayloadEx>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'anthropicMessagesCountTokens'>>(),
  },
  execute: async (req, scope) => {
    const targetApi = anthropicMessagesCountTokensTargetPicker.pick(req.model.endpoints);
    if (!shouldRunWebSearchShim(targetApi, req.model.enabledFlags)) {
      return await scope.next(req);
    }
    const prepared = prepareAnthropicMessagesWebSearchShimRequest(req.payload);
    if (prepared.type === 'invalid-request') {
      return { response: buildWebSearchInvalidRequestError(prepared.message) };
    }
    return await scope.next(
      prepared.payload === req.payload
        ? req
        : { ...req, payload: prepared.payload },
    );
  },
});

export const createAnthropicMessagesCountTokensTarget = () =>
  compose({
    name: 'gateway:anthropic-messages-count-tokens:target',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: CHAT_ANTHROPIC_TARGET_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createRecordMeteringStage('anthropicMessagesCountTokens', {
        operation: 'chat',
      }),
      shapeAnthropicMessagesRequestStage,
      createDispatchUpstreamStage('anthropicMessagesCountTokens', {
        unsupportedUpstreamError: upstreamKind =>
          anthropicMessagesGatewayError(
            400,
            'invalid_request_error',
            `Upstream kind '${upstreamKind}' does not support operation 'anthropicMessagesCountTokens'.`,
          ),
      }),
    ],
  });

export const createAnthropicMessagesCountTokensEntry = (
  countTokensTargets: ChatCountTokensTargetPipelines,
) =>
  compile(compose({
    name: 'gateway:anthropic-messages-count-tokens',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAnthropicMessagesCountTokensHttpStage,
      encodeAnthropicMessagesCountTokensHttpStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => anthropicMessagesCountTokensTargetPicker.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages/count_tokens'),
      }),
      createUnwrapAffinityStage('anthropicMessagesCountTokens', {
        unwrap: (payload, scope) => unwrapAnthropicMessagesAffinity(payload, affinityCodecFor(scope.services)),
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      runFailoverStage,
      createProjectAffinityIngressStage('anthropicMessagesCountTokens', {
        project: projectAnthropicMessagesAffinityIngress,
      }),
      prepareAnthropicMessagesCountTokensWebSearchStage,
      stripAnthropicMessagesBillingAttributionStage,
      routeAnthropicMessagesCountTokensTargetStage.to({
        self: countTokensTargets.anthropicMessages,
        geminiGenerateContent: countTokensTargets.geminiGenerateContent,
      }),
    ],
  }));
