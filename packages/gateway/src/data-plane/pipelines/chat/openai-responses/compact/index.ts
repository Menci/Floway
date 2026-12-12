import { manageOpenAIResponsesCompactSessionStage } from './stages/manage-session.ts';
import { parseOpenAIResponsesCompactHttpStage } from './stages/parse-http.ts';
import { routeOpenAIResponsesCompactTargetStage } from './stages/route-target.ts';
import { stampOpenAIResponsesCompactAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import {
  createEncodeJsonHttpStage,
  createResolveCandidatesStage,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
} from '../../../common/index.ts';
import { renderOpenAIHostError } from '../../../common/lib/openai-errors.ts';
import {
  affinityCodecFor,
  applyChatTranslationDumpStage,
  chatTranslationSpace,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
} from '../../common/index.ts';
import { openaiResponsesDispatchTail } from '../dispatch.ts';
import {
  projectOpenAIResponsesAffinityIngress,
  unwrapOpenAIResponsesAffinity,
} from '../lib/affinity.ts';
import {
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesUnsupportedModelError,
  wrapNonJsonOpenAIResponsesError,
} from '../lib/encode-http.ts';
import { openaiResponsesTargetPicker } from '../lib/shape.ts';
import { openaiResponsesCompactTarget } from '../target.ts';
import { compile, compose } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const openaiResponsesCompactEntry = {
  entry: compile(compose({
    name: 'gateway:openai-responses-compact',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponsesCompact, chatTranslationSpace],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      parseOpenAIResponsesCompactHttpStage,
      createEncodeJsonHttpStage({
        name: 'gateway:openai-responses-compact:encode-http',
        wrapNonJson: wrapNonJsonOpenAIResponsesError,
      }),
      manageOpenAIResponsesCompactSessionStage,
      createResolveCandidatesStage({
        kind: 'chat',
        supports: candidate => openaiResponsesTargetPicker.canServe(candidate.model.endpoints),
        missingModelError: openaiResponsesMissingModelError,
        unsupportedModelError: openaiResponsesUnsupportedModelError,
      }),
      createUnwrapAffinityStage('openaiResponsesCompact', {
        unwrap: (payload, scope) => unwrapOpenAIResponsesAffinity(payload, affinityCodecFor(scope.services)),
        routingUnavailableError: openaiResponsesRoutingUnavailableError,
      }),
      applyChatTranslationDumpStage,
      runFailoverStage,
      createProjectAffinityIngressStage('openaiResponsesCompact', {
        project: projectOpenAIResponsesAffinityIngress,
      }),
      stampOpenAIResponsesCompactAffinityEgressStage,
      routeOpenAIResponsesCompactTargetStage.to({
        native: openaiResponsesCompactTarget,
        generate: openaiResponsesDispatchTail,
      }),
    ],
  })),
  renderHostError: renderOpenAIHostError,
};
