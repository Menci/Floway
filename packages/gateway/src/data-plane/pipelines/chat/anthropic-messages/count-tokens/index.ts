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
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../../common/index.ts';
import {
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
  anthropicMessagesMissingModelError,
  anthropicMessagesRoutingUnavailableError,
  anthropicMessagesUnsupportedModelError,
  wrapNonJsonAnthropicMessagesError,
} from '../lib/encode-http.ts';
import { shapeAnthropicMessagesTargetStage } from '../stages/shape-target.ts';
import { compile, compose } from '@floway-dev/pipeline';
import { OPERATION_RESPONSE, protocolOpSpaces } from '@floway-dev/upstream';

const encodeAnthropicMessagesCountTokensHttpStage = createEncodeJsonHttpStage({
  name: 'gateway:anthropic-messages-count-tokens:encode-http',
  wrapNonJson: wrapNonJsonAnthropicMessagesError,
});

export const createAnthropicMessagesCountTokensTarget = () =>
  compose({
    name: 'gateway:anthropic-messages-count-tokens:target',
    spaces: [gatewaySpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: CHAT_ANTHROPIC_TARGET_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createRecordMeteringStage('anthropicMessagesCountTokens', {
        operation: 'chat',
      }),
      shapeAnthropicMessagesTargetStage,
      createDispatchUpstreamStage('anthropicMessagesCountTokens'),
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
        unwrap: (payload, scope) => unwrapAnthropicMessagesAffinity(payload, scope.services.affinityCodec),
        routingUnavailableError: anthropicMessagesRoutingUnavailableError,
      }),
      runFailoverStage,
      createProjectAffinityIngressStage('anthropicMessagesCountTokens', {
        project: projectAnthropicMessagesAffinityIngress,
      }),
      routeAnthropicMessagesCountTokensTargetStage.to({
        self: countTokensTargets.anthropicMessages,
        geminiGenerateContent: countTokensTargets.geminiGenerateContent,
      }),
    ],
  }));
