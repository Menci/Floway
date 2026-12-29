import {
  applyTranslationDumpStage,
  createEncodeProtocolResponseStage,
  createResolveCandidatesStage,
  createRunFailoverStage,
  encodeHttpStage,
  gatewaySpace,
  INBOUND_HTTP_RESPONSE,
} from '../../../common/index.ts';
import { geminiQuotaErrorPayload, geminiRpcErrorPayload } from '../../../common/lib/gemini-errors.ts';
import { anthropicMessagesCountTokensTarget } from '../../anthropic-messages/target.ts';
import {
  affinityCodecFor,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
} from '../../common/index.ts';
import {
  projectGeminiGenerateContentAffinityIngress,
  unwrapGeminiGenerateContentAffinity,
} from '../lib/affinity.ts';
import {
  geminiGenerateContentMissingModelError,
  geminiGenerateContentRoutingUnavailableError,
  geminiGenerateContentUnsupportedModelError,
} from '../lib/errors.ts';
import { geminiGenerateContentCountTokensTarget } from '../target.ts';
import { parseGeminiGenerateContentCountTokensHttpStage } from './stages/parse-http.ts';
import {
  geminiGenerateContentCountTokensTargetPicker,
  routeGeminiGenerateContentCountTokensTargetStage,
} from './stages/route-target.ts';
import { compose, required } from '@floway-dev/pipeline';
import { protocolOpSpaces } from '@floway-dev/upstream';

const encodeGeminiGenerateContentCountTokensResponseStage = createEncodeProtocolResponseStage({
  name: 'gateway:gemini-generate-content-count-tokens:encode-protocol-response',
  wrapNonJson: (text, status) => geminiRpcErrorPayload(
    status,
    text.trim() || 'Upstream token counting request failed.',
  ),
});

export const geminiGenerateContentCountTokensPipeline = compose({
  name: 'gateway:gemini-generate-content-count-tokens',
  spaces: [gatewaySpace, protocolOpSpaces.geminiGenerateContentCountTokens],
  request: {
    'inbound.http.headers': required,
    'inbound.http.body': required,
    modelId: required,
  },
  response: INBOUND_HTTP_RESPONSE,
  stages: [
    parseGeminiGenerateContentCountTokensHttpStage,
    encodeHttpStage,
    encodeGeminiGenerateContentCountTokensResponseStage,
    createResolveCandidatesStage({
      kind: 'generation',
      supports: candidate => geminiGenerateContentCountTokensTargetPicker.canServe(candidate.model.endpoints),
      missingModelError: geminiGenerateContentMissingModelError,
      unsupportedModelError: geminiGenerateContentUnsupportedModelError('countTokens'),
    }),
    createUnwrapAffinityStage('geminiGenerateContentCountTokens', {
      unwrap: (payload, scope) => unwrapGeminiGenerateContentAffinity(payload, affinityCodecFor(scope.services.auth)),
      routingUnavailableError: geminiGenerateContentRoutingUnavailableError,
    }),
    applyTranslationDumpStage,
    createRunFailoverStage(geminiQuotaErrorPayload),
    createProjectAffinityIngressStage('geminiGenerateContentCountTokens', {
      project: projectGeminiGenerateContentAffinityIngress,
    }),
    routeGeminiGenerateContentCountTokensTargetStage.to({
      self: geminiGenerateContentCountTokensTarget,
      anthropicMessages: anthropicMessagesCountTokensTarget,
    }),
  ],
});
