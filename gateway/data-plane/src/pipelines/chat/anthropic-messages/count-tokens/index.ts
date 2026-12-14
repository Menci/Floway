import { parseAnthropicMessagesCountTokensHttpStage } from './stages/parse-http.ts';
import {
  anthropicMessagesCountTokensTargetPicker,
  routeAnthropicMessagesCountTokensTargetStage,
} from './stages/route-target.ts';
import {
  createEncodeProtocolResponseStage,
  createResolveCandidatesStage,
  defineHttpRoute,
  encodeHttpStage,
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
} from '../lib/errors.ts';
import {
  buildWebSearchInvalidRequestError,
  prepareAnthropicMessagesWebSearchShimRequest,
  shouldRunWebSearchShim,
} from '../lib/web-search-shim.ts';
import { stripAnthropicMessagesBillingAttributionStage } from '../stages/strip-billing-attribution.ts';
import { anthropicMessagesCountTokensTarget } from '../target.ts';
import { compose, defineStep, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';
import {
  protocolOpSpaces,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

const encodeAnthropicMessagesCountTokensResponseStage = createEncodeProtocolResponseStage({
  name: 'gateway:anthropic-messages-count-tokens:encode-protocol-response',
  wrapNonJson: wrapNonJsonAnthropicMessagesError,
});

const prepareAnthropicMessagesCountTokensWebSearchStage = defineStep({
  name: 'gateway:anthropic-messages-count-tokens:prepare-web-search',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayloadEx<TextValue>>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayloadEx<TextValue>>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'anthropicMessagesCountTokens'>>(),
  },
  execute: async (req, scope) => {
    const targetApi = anthropicMessagesCountTokensTargetPicker.pick(req.model.endpoints);
    if (!shouldRunWebSearchShim(targetApi, req.model.options)) {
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

export const anthropicMessagesCountTokensRoute = defineHttpRoute(
  compose({
    name: 'gateway:anthropic-messages-count-tokens',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessagesCountTokens, chatTranslationSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAnthropicMessagesCountTokensHttpStage,
      encodeHttpStage,
      encodeAnthropicMessagesCountTokensResponseStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => anthropicMessagesCountTokensTargetPicker.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages/count_tokens'),
      }),
      createUnwrapAffinityStage('anthropicMessagesCountTokens', {
        unwrap: (payload, scope) => unwrapAnthropicMessagesAffinity(payload, affinityCodecFor(scope.services.auth)),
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
  }),
  renderAnthropicMessagesHostError,
);
