import { manageOpenAIResponsesCompactSessionStage } from './compact/stages/manage-session.ts';
import { normalizeOpenAIResponsesCompactUsageStage } from './compact/stages/normalize-usage.ts';
import { parseOpenAIResponsesCompactHttpStage } from './compact/stages/parse-http.ts';
import { routeOpenAIResponsesCompactTargetStage } from './compact/stages/route-target.ts';
import {
  prepareOpenAIResponsesCompactHostedToolsStage,
  shimOpenAIResponsesCompactCollaborationStage,
  shimOpenAIResponsesCompactCustomToolStage,
  shimOpenAIResponsesCompactInputStage,
} from './compact/stages/shim-native.ts';
import { stampOpenAIResponsesCompactAffinityEgressStage } from './compact/stages/stamp-affinity-egress.ts';
import { stripOpenAIResponsesCompactRequestFlagsStage } from './compact/stages/strip-request-flags.ts';
import {
  projectOpenAIResponsesAffinityIngress,
  unwrapOpenAIResponsesAffinity,
} from './lib/affinity.ts';
import {
  openaiResponsesMissingModelError,
  openaiResponsesPanicResponse,
  openaiResponsesRoutingUnavailableError,
  openaiResponsesUnsupportedModelError,
  wrapNonJsonOpenAIResponsesError,
} from './lib/encode-http.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from './lib/items.ts';
import { openaiResponsesTargetPicker } from './lib/shape.ts';
import {
  billableUsageFromOpenAIResponsesEvent,
  billableUsageFromOpenAIResponsesResult,
} from './lib/usage.ts';
import { encodeOpenAIResponsesHttpStage } from './stages/encode-http.ts';
import { manageOpenAIResponsesHttpSessionStage } from './stages/manage-session.ts';
import { normalizeOpenAIResponsesUsageStage } from './stages/normalize-usage.ts';
import { parseOpenAIResponsesHttpStage } from './stages/parse-http.ts';
import { routeOpenAIResponsesTargetStage } from './stages/route-target.ts';
import { createRunOpenAIResponsesHostedToolsStage } from './stages/run-hosted-tools/index.ts';
import { shapeOpenAIResponsesRequestStage } from './stages/shape-request.ts';
import { shimOpenAIResponsesAgentMessageStage } from './stages/shim-agent-message.ts';
import { shimOpenAIResponsesCollaborationStage } from './stages/shim-collaboration.ts';
import { shimOpenAIResponsesCompactTriggerStage } from './stages/shim-compact-trigger.ts';
import { shimOpenAIResponsesCustomToolStage } from './stages/shim-custom-tool.ts';
import { shimOpenAIResponsesStandaloneToolOutputStage } from './stages/shim-standalone-tool-output.ts';
import { stampOpenAIResponsesAffinityEgressStage } from './stages/stamp-affinity-egress.ts';
import { answerOpenAIResponsesWebSocketWarmupStage } from './websocket/stages/answer-websocket-warmup.ts';
import { createOpenAIResponsesWebSocketSessionStage } from './websocket/stages/session.ts';
import { tokenUsageFromBillableUsage } from '../../../shared/telemetry/usage.ts';
import {
  createDispatchUpstreamStage,
  createEncodeJsonHttpStage,
  createRecordMeteringStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  gatewayWebSocketSpace,
  INBOUND_HTTP_REQUEST,
  INBOUND_HTTP_RESPONSE,
  INBOUND_WS_REQUEST,
  INBOUND_WS_RESPONSE,
  openaiUnsupportedUpstreamError,
  requestOnlyUsageEntry,
  runFailoverStage,
  usageEntryFromTokenUsage,
} from '../../common/index.ts';
import {
  affinityCodecFor,
  CHAT_TARGET_REQUEST,
  createEnforceStreamCompletenessStage,
  createProjectAffinityIngressStage,
  createSerializeStreamItemsStage,
  createUnwrapAffinityStage,
  isOpenAIResponsesFirstOutputToken,
  serializeOpenAIResponsesStream,
  type ChatTargetPipelines,
} from '../common/index.ts';
import { compile, compose, optional } from '@floway-dev/pipeline';
import type { BillableUsage } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesErrorEvent,
  isOpenAIResponsesTerminalEvent,
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
} from '@floway-dev/protocols/openai-responses';
import { protocolOpSpaces } from '@floway-dev/upstream';

export const createOpenAIResponsesTarget = () =>
  compose({
    name: 'gateway:openai-responses:target',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
    request: CHAT_TARGET_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      shimOpenAIResponsesCollaborationStage,
      shimOpenAIResponsesCustomToolStage,
      createRecordMeteringStage('openaiResponses', {
        operation: 'chat',
        isFirstOutputToken: isOpenAIResponsesFirstOutputToken,
        isInBandError: event => event.type === 'error' || event.type === 'response.failed',
        usage: {
          createStreamAccumulator: ctx => {
            let latestBillable: BillableUsage | undefined;
            return {
              observe: event => {
                const reported = billableUsageFromOpenAIResponsesEvent(event);
                if (reported !== null) latestBillable = reported;
              },
              finish: ({ completedNormally }) => {
                if (latestBillable !== undefined) {
                  return [usageEntryFromTokenUsage(ctx.identity, tokenUsageFromBillableUsage(latestBillable))];
                }
                return completedNormally ? [requestOnlyUsageEntry(ctx.identity)] : [];
              },
            };
          },
        },
      }),
      shapeOpenAIResponsesRequestStage,
      normalizeOpenAIResponsesUsageStage,
      createEnforceStreamCompletenessStage('openaiResponses', {
        missingTerminalMessage: OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
        createTracker: () => {
          let complete = false;
          return {
            observe: event => {
              if (isOpenAIResponsesTerminalEvent(event) || isOpenAIResponsesErrorEvent(event)) {
                complete = true;
              }
            },
            isComplete: () => complete,
          };
        },
      }),
      createDispatchUpstreamStage('openaiResponses', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiResponses'),
      }),
    ],
  });

const createOpenAIResponsesCompactTarget = () =>
  compose({
    name: 'gateway:openai-responses-compact:target',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponsesCompact],
    request: CHAT_TARGET_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      shimOpenAIResponsesCompactInputStage,
      prepareOpenAIResponsesCompactHostedToolsStage,
      shimOpenAIResponsesCompactCollaborationStage,
      shimOpenAIResponsesCompactCustomToolStage,
      createRecordMeteringStage('openaiResponsesCompact', {
        operation: 'chat',
        usage: {
          extractFromResult: (result, ctx) => {
            const billable = billableUsageFromOpenAIResponsesResult(result);
            if (billable === null) return [requestOnlyUsageEntry(ctx.identity)];
            return [usageEntryFromTokenUsage(ctx.identity, tokenUsageFromBillableUsage(billable))];
          },
        },
      }),
      shapeOpenAIResponsesRequestStage,
      stripOpenAIResponsesCompactRequestFlagsStage,
      normalizeOpenAIResponsesCompactUsageStage,
      createDispatchUpstreamStage('openaiResponsesCompact', {
        unsupportedUpstreamError: openaiUnsupportedUpstreamError('openaiResponsesCompact'),
      }),
    ],
  });

export const buildOpenAIResponsesEntries = (targets: ChatTargetPipelines) => {
  const serializeStreamItemsStage = createSerializeStreamItemsStage(
    'openaiResponses',
    serializeOpenAIResponsesStream,
  );

  const routingStages = (namePrefix?: string) => [
    createResolveCandidatesStage({
      ...(namePrefix !== undefined ? { name: `${namePrefix}:resolve-candidates` } : {}),
      kind: 'chat',
      supports: candidate => openaiResponsesTargetPicker.canServe(candidate.model.endpoints),
      missingModelError: openaiResponsesMissingModelError,
      unsupportedModelError: openaiResponsesUnsupportedModelError,
    }),
    createUnwrapAffinityStage('openaiResponses', {
      ...(namePrefix !== undefined ? { name: `${namePrefix}:unwrap-affinity` } : {}),
      unwrap: async (payload, scope) =>
        await unwrapOpenAIResponsesAffinity(payload, affinityCodecFor(scope.services)),
      routingUnavailableError: openaiResponsesRoutingUnavailableError,
    }),
    runFailoverStage,
    createProjectAffinityIngressStage('openaiResponses', {
      ...(namePrefix !== undefined ? { name: `${namePrefix}:project-affinity-ingress` } : {}),
      project: projectOpenAIResponsesAffinityIngress,
    }),
    stampOpenAIResponsesAffinityEgressStage,
    serializeStreamItemsStage,
  ] as const;

  const dispatchTail = compose({
    name: 'gateway:openai-responses:dispatch',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
    request: CHAT_TARGET_REQUEST,
    response: { ...GATEWAY_CORE_RESPONSE, upstreamTranslation: optional },
    stages: [
      shimOpenAIResponsesAgentMessageStage,
      shimOpenAIResponsesStandaloneToolOutputStage,
      shimOpenAIResponsesCompactTriggerStage,
      createRunOpenAIResponsesHostedToolsStage(),
      routeOpenAIResponsesTargetStage.to({
        self: targets.openaiResponses,
        anthropicMessages: targets.anthropicMessages,
        geminiGenerateContent: targets.geminiGenerateContent,
        openaiChatCompletions: targets.openaiChatCompletions,
      }),
    ],
  });

  const webSocketTurn = compile(compose({
    name: 'gateway:openai-responses-websocket:turn',
    spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      ...routingStages('gateway:openai-responses-websocket'),
      answerOpenAIResponsesWebSocketWarmupStage,
      dispatchTail,
    ],
  }));

  return {
    generate: compile(compose({
      name: 'gateway:openai-responses',
      spaces: [gatewaySpace, protocolOpSpaces.openaiResponses],
      request: INBOUND_HTTP_REQUEST,
      response: INBOUND_HTTP_RESPONSE,
      stages: [
        parseOpenAIResponsesHttpStage,
        encodeOpenAIResponsesHttpStage,
        manageOpenAIResponsesHttpSessionStage,
        ...routingStages(),
        dispatchTail,
      ],
    })),
    compact: compile(compose({
      name: 'gateway:openai-responses-compact',
      spaces: [gatewaySpace, protocolOpSpaces.openaiResponsesCompact],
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
          unwrap: async (payload, scope) =>
            await unwrapOpenAIResponsesAffinity(payload, affinityCodecFor(scope.services)),
          routingUnavailableError: openaiResponsesRoutingUnavailableError,
        }),
        runFailoverStage,
        createProjectAffinityIngressStage('openaiResponsesCompact', {
          project: projectOpenAIResponsesAffinityIngress,
        }),
        stampOpenAIResponsesCompactAffinityEgressStage,
        routeOpenAIResponsesCompactTargetStage.to({
          native: createOpenAIResponsesCompactTarget(),
          generate: dispatchTail,
        }),
      ],
    })),
    webSocket: compile(compose({
      name: 'gateway:openai-responses-websocket',
      spaces: [gatewayWebSocketSpace],
      request: INBOUND_WS_REQUEST,
      response: INBOUND_WS_RESPONSE,
      stages: [createOpenAIResponsesWebSocketSessionStage(webSocketTurn)],
    })),
    webSocketUpgradeHeaders: [
      [OPENAI_RESPONSES_REASONING_INCLUDED_HEADER, OPENAI_RESPONSES_REASONING_INCLUDED_VALUE],
    ] as const,
    panicResponse: openaiResponsesPanicResponse,
  };
};
