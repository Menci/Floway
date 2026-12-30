import {
  applyTranslationDumpStage,
  createEncodeProtocolResponseStage,
  createResolveCandidatesStage,
  defineHttpRoute,
  encodeHttpStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  createRunFailoverStage,
} from '../../../common/index.ts';
import {
  affinityCodecFor,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
} from '../../common/index.ts';
import { geminiGenerateContentCountTokensTarget } from '../../gemini-generate-content/target.ts';
import {
  projectAnthropicMessagesAffinityIngress,
  unwrapAnthropicMessagesAffinity,
} from '../lib/affinity.ts';
import {
  anthropicMessagesErrorBody,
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
import { parseAnthropicMessagesCountTokensHttpStage } from './stages/parse-http.ts';
import {
  anthropicMessagesCountTokensTargetPicker,
  routeAnthropicMessagesCountTokensTargetStage,
} from './stages/route-target.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { compose, defineStep, required } from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_PAYLOAD_SPILL_SCHEMA,
  type AnthropicMessagesPayload,
} from '@floway-dev/protocols/anthropic-messages';
import {
  protocolOpSpaces,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';
import { modelSupportsTextOutput } from '@floway-dev/upstream-shared';

const encodeAnthropicMessagesCountTokensResponseStage = createEncodeProtocolResponseStage({
  name: 'gateway:anthropic-messages-count-tokens:encode-protocol-response',
  wrapNonJson: wrapNonJsonAnthropicMessagesError,
});

const prepareAnthropicMessagesCountTokensWebSearchStage = defineStep({
  name: 'gateway:anthropic-messages-count-tokens:prepare-web-search',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayload<TextValue>>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayload<TextValue>>(),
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
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseAnthropicMessagesCountTokensHttpStage,
      encodeHttpStage,
      encodeAnthropicMessagesCountTokensResponseStage,
      createResolveCandidatesStage({
        kind: 'generation',
        supports: candidate => modelSupportsTextOutput(candidate.model) && anthropicMessagesCountTokensTargetPicker.canServe(candidate.model.endpoints),
        missingModelError: anthropicMessagesMissingModelError,
        unsupportedModelError: anthropicMessagesUnsupportedModelError('/messages/count_tokens'),
      }),
      createUnwrapAffinityStage('anthropicMessagesCountTokens', {
        unwrap: (payload, scope) => unwrapAnthropicMessagesAffinity(payload, affinityCodecFor(scope.services.auth)),
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      applyTranslationDumpStage,
      createRunFailoverStage(message => anthropicMessagesErrorBody('rate_limit_error', message)),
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
  ANTHROPIC_MESSAGES_PAYLOAD_SPILL_SCHEMA,
);
