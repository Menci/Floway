import { parseAnthropicMessagesCountTokensHttpStage } from './stages/parse-http.ts';
import {
  anthropicMessagesCountTokensTargetPicker,
  routeAnthropicMessagesCountTokensTargetStage,
} from './stages/route-target.ts';
import {
  createEncodeJsonHttpStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../../common/index.ts';
import {
  affinityCodecFor,
  applyChatTranslationDumpStage,
  chatTranslationSpace,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
} from '../../common/index.ts';
import { geminiGenerateContentCountTokensTarget } from '../../gemini-generate-content/target.ts';
import {
  projectAnthropicMessagesAffinityIngress,
  unwrapAnthropicMessagesAffinity,
} from '../lib/affinity.ts';
import {
  renderAnthropicMessagesHostError,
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
import { stripAnthropicMessagesBillingAttributionStage } from '../stages/strip-billing-attribution.ts';
import { anthropicMessagesCountTokensTarget } from '../target.ts';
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

export const anthropicMessagesCountTokensEntry = {
  entry: compile(compose({
    name: 'gateway:anthropic-messages-count-tokens',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessagesCountTokens, chatTranslationSpace],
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
      applyChatTranslationDumpStage,
      runFailoverStage,
      createProjectAffinityIngressStage('anthropicMessagesCountTokens', {
        project: projectAnthropicMessagesAffinityIngress,
      }),
      prepareAnthropicMessagesCountTokensWebSearchStage,
      stripAnthropicMessagesBillingAttributionStage,
      routeAnthropicMessagesCountTokensTargetStage.to({
        self: anthropicMessagesCountTokensTarget,
        geminiGenerateContent: geminiGenerateContentCountTokensTarget,
      }),
    ],
  })),
  renderHostError: renderAnthropicMessagesHostError,
};
