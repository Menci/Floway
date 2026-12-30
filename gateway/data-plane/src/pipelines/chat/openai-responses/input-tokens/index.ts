import {
  applyTranslationDumpStage,
  createEncodeProtocolResponseStage,
  createReadHttpRequestStage,
  createResolveCandidatesStage,
  defineHttpRoute,
  gatewaySpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  runFailoverStage,
  type GatewayServices,
} from '../../../common/index.ts';
import { anthropicMessagesCountTokensTarget } from '../../anthropic-messages/target.ts';
import {
  affinityCodecFor,
  createProjectAffinityIngressStage,
  createUnwrapAffinityStage,
} from '../../common/index.ts';
import { geminiGenerateContentCountTokensTarget } from '../../gemini-generate-content/target.ts';
import {
  projectOpenAIResponsesAffinityIngress,
  unwrapOpenAIResponsesAffinity,
} from '../lib/affinity.ts';
import { rewriteCollaborationShimPayload } from '../lib/collaboration-shim.ts';
import { expandShimCompactionItems } from '../lib/compact.ts';
import {
  openaiResponsesMissingModelError,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesUnsupportedModelError,
  renderOpenAIResponsesHostError,
  wrapNonJsonOpenAIResponsesError,
} from '../lib/errors.ts';
import {
  hydrateSessionInputReadOnly,
  sessionErrorToOperationError,
} from '../lib/session/turn.ts';
import { remapOpenAIResponsesPersistentEffortStage } from '../stages/remap-persistent-effort.ts';
import { prepareOpenAIResponsesHostedToolsRequest } from '../stages/run-hosted-tools/index.ts';
import { openaiResponsesInputTokensTarget } from '../target.ts';
import { parseOpenAIResponsesInputTokensHttpStage } from './stages/parse-http.ts';
import {
  openaiResponsesInputTokensTargetPicker,
  routeOpenAIResponsesInputTokensTargetStage,
} from './stages/route-target.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { compose, defineStep, required, service } from '@floway-dev/pipeline';
import {
  OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import {
  protocolOpSpaces,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';
import { modelSupportsTextOutput } from '@floway-dev/upstream-shared';

const encodeOpenAIResponsesInputTokensResponseStage = createEncodeProtocolResponseStage({
  name: 'gateway:openai-responses-input-tokens:encode-protocol-response',
  wrapNonJson: wrapNonJsonOpenAIResponsesError,
});

const hydrateOpenAIResponsesInputTokensSessionStage = defineStep({
  name: 'gateway:openai-responses-input-tokens:hydrate-session',
  services: service<GatewayServices>(),
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponsesInputTokens'>>(),
  },
  execute: async (req, scope) => {
    const resolved = await hydrateSessionInputReadOnly(req.payload, scope.services);
    if (!resolved.ok) {
      return { response: sessionErrorToOperationError(resolved.error) };
    }
    return await scope.next({
      ...req,
      payload: resolved.hydratedPayload,
    });
  },
});

const expandOpenAIResponsesInputTokensShimCompactionStage = defineStep({
  name: 'gateway:openai-responses-input-tokens:expand-shim-compaction',
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  execute: (req, scope) => {
    const expanded = expandShimCompactionItems(req.payload);
    return scope.next(expanded === req.payload ? req : { ...req, payload: expanded });
  },
});

const prepareOpenAIResponsesInputTokensHostedToolsStage = defineStep({
  name: 'gateway:openai-responses-input-tokens:prepare-hosted-tools',
  services: service<GatewayServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponsesInputTokens'>>(),
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesInputTokensTargetPicker.pick(req.upstream.kind, req.model.endpoints);
    const prepared = await prepareOpenAIResponsesHostedToolsRequest(req.payload, req.model, scope, targetApi);
    if (prepared.kind === 'inactive') return await scope.next(req);
    if (prepared.kind === 'error') return { response: prepared.error };
    return await scope.next({ ...req, payload: prepared.payload });
  },
});

const shimOpenAIResponsesInputTokensCollaborationStage = defineStep({
  name: 'gateway:openai-responses-input-tokens:shim-collaboration',
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponsesInputTokens'>>(),
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesInputTokensTargetPicker.pick(req.upstream.kind, req.model.endpoints);
    const rewritten = rewriteCollaborationShimPayload(req.payload, req.model, targetApi);
    if (rewritten.kind === 'unchanged') return await scope.next(req);
    if (rewritten.kind === 'error') return { response: rewritten.error };
    return await scope.next({ ...req, payload: rewritten.payload });
  },
});

export const openaiResponsesInputTokensRoute = defineHttpRoute(
  anchors => compose({
    name: 'gateway:openai-responses-input-tokens',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponsesInputTokens],
    request: INBOUND_HTTP_REQUEST,
    response: INBOUND_HTTP_RESPONSE,
    stages: [
      ...anchors.beforeReadBody,
      createReadHttpRequestStage(OPENAI_RESPONSES_PAYLOAD_SPILL_SCHEMA),
      parseOpenAIResponsesInputTokensHttpStage,
      ...anchors.afterParse,
      encodeOpenAIResponsesInputTokensResponseStage,
      hydrateOpenAIResponsesInputTokensSessionStage,
      createResolveCandidatesStage({
        kind: 'generation',
        supports: candidate =>
          modelSupportsTextOutput(candidate.model)
          && openaiResponsesInputTokensTargetPicker.canServe(candidate.upstream.kind, candidate.model.endpoints),
        missingModelError: openaiResponsesMissingModelError,
        unsupportedModelError: openaiResponsesUnsupportedModelError('/responses/input_tokens'),
      }),
      createUnwrapAffinityStage('openaiResponsesInputTokens', {
        unwrap: (payload, scope) => unwrapOpenAIResponsesAffinity(payload, affinityCodecFor(scope.services.auth)),
        routingUnavailableError: openaiResponsesRoutingUnavailableError,
      }),
      ...anchors.afterRouting,
      applyTranslationDumpStage,
      runFailoverStage,
      ...anchors.perAttempt,
      createProjectAffinityIngressStage('openaiResponsesInputTokens', {
        project: projectOpenAIResponsesAffinityIngress,
      }),
      expandOpenAIResponsesInputTokensShimCompactionStage,
      prepareOpenAIResponsesInputTokensHostedToolsStage,
      remapOpenAIResponsesPersistentEffortStage,
      shimOpenAIResponsesInputTokensCollaborationStage,
      routeOpenAIResponsesInputTokensTargetStage.to({
        self: openaiResponsesInputTokensTarget,
        anthropicMessages: anthropicMessagesCountTokensTarget,
        geminiGenerateContent: geminiGenerateContentCountTokensTarget,
      }),
    ],
  }),
  renderOpenAIResponsesHostError,
);
