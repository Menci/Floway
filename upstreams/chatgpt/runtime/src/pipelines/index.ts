import { readChatGPTUpstreamSnapshotConfig } from '../config.ts';
import {
  CHATGPT_ALPHA_SEARCH_PATH,
  CHATGPT_BACKEND_BASE,
  CHATGPT_CLI_VERSION,
  CHATGPT_OPENAI_IMAGES_EDITS_PATH,
  CHATGPT_OPENAI_IMAGES_GENERATIONS_PATH,
  CHATGPT_OPENAI_RESPONSES_COMPACT_PATH,
  CHATGPT_OPENAI_RESPONSES_PATH,
  CHATGPT_ORIGINATOR,
  CHATGPT_USER_AGENT,
  CHATGPT_WEBSOCKET_MAX_MESSAGE_BYTES_HEADER,
} from '../constants.ts';
import { uuidV7 } from '../ids.ts';
import { parseChatGPTQuotaEvent, putChatGPTQuota } from '../quota.ts';
import {
  buildChatGPTOpenAIResponsesBody,
  buildChatGPTOpenAIResponsesCompactBody,
  buildChatGPTOpenAIResponsesWebSocketBody,
} from './chat/openai-responses/lib/payload.ts';
import {
  CHATGPT_RESPONSES_ALLOWED_INBOUND_HEADERS,
  chatgptOpenAIResponsesDeriveContextStage,
} from './chat/openai-responses/stages/derive-context.ts';
import { chatgptOpenAIResponsesEnsureSseContentTypeStage } from './chat/openai-responses/stages/ensure-sse-content-type.ts';
import { chatgptOpenAIResponsesLiteMembraneStage } from './chat/openai-responses/stages/responses-lite.ts';
import { chatgptOpenAIResponsesRestoreResponsesOutputStage } from './chat/openai-responses/stages/restore-responses-output.ts';
import { chatgptOpenAIResponsesShapePayloadStage } from './chat/openai-responses/stages/shape-payload.ts';
import {
  buildChatGPTTurnMetadataJson,
  buildCodexWebSocketWireHeaders,
  buildCodexWireHeaders,
  CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA,
  trimHeader,
  type ChatGPTActiveAccount,
  type ChatGPTRequestIdentity,
  type ChatGPTResponsesRequestContext,
} from './common/lib/codex-request.ts';
import { chatgptAuthenticateRequestStage } from './common/stages/authenticate-request.ts';
import { chatgptCaptureQuotaStage } from './common/stages/capture-quota.ts';
import { chatgptCheckImagePlanStage } from './common/stages/check-image-plan.ts';
import { chatgptLoadAccountStage } from './common/stages/load-account.ts';
import type { HttpHeaderLines } from '@floway-dev/http';
import {
  compose,
  defineSpace,
  required,
  type HttpHeaders,
  type StageScope,
} from '@floway-dev/pipeline';
import { serializeOpenAIImagesEditsJsonPayload } from '@floway-dev/protocols/openai-images';
import {
  createBuildHttpRequestStage,
  createDecodeOpenAIResponsesStage,
  createDecodeProtocolResponseStage,
  createFilterInboundHeadersStage,
  createManageOpenAIResponsesSessionBranch,
  createSendWebSocketStage,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  toWebSocketUrl,
  PROTOCOL_OPS,
  OPERATION_RESPONSE,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type BuildHttpRequestInput,
  type UpstreamPipelineMap,
  type UpstreamServices,
  type UpstreamSnapshot,
  type WebSocketControlEventHandler,
} from '@floway-dev/upstream';

const chatgptResponsesAccountId = (upstream: UpstreamSnapshot): string | null =>
  readChatGPTUpstreamSnapshotConfig(upstream).accounts[0].chatgptAccountId;

const chatgptResponsesScopeKey = (accountId: string | null, responsesLite: boolean): string =>
  JSON.stringify([accountId, responsesLite]);

const chatgptResponsesConnectionKey = (
  upstream: UpstreamSnapshot,
  accountId: string | null,
  responsesLite: boolean,
): string =>
  JSON.stringify([upstream.id, upstream.version, accountId, responsesLite]);

const parseChatGPTWebSocketMaxMessageBytes = (responseHeaders: HttpHeaderLines): number | null => {
  for (const [name, value] of responseHeaders) {
    if (name.toLowerCase() !== CHATGPT_WEBSOCKET_MAX_MESSAGE_BYTES_HEADER) continue;
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
};

// Consumes Codex-specific WebSocket control/telemetry frames so they never
// leak into the OpenAI Responses stream, and persists `codex.rate_limits`
// snapshots via detached background work.
// https://github.com/openai/codex/blob/bdf9511ddee7a8c9eeaa70f4510b1773ad9f33bd/codex-rs/codex-api/src/endpoint/responses_websocket.rs#L1229-L1262
const createChatGPTWebSocketControlEventHandler = (
  upstreamId: string,
  accountId: string | null,
  detach: StageScope<UpstreamServices>['detach'],
): WebSocketControlEventHandler => (event: Record<string, unknown>) => {
  const type = event.type;
  if (type === 'codex.rate_limits') {
    const snapshot = parseChatGPTQuotaEvent(event, new Date());
    if (snapshot !== null) {
      detach(async (services, log) => {
        try {
          await putChatGPTQuota(services.repo, upstreamId, accountId, snapshot);
        } catch (error) {
          log.warn('ChatGPT WebSocket quota snapshot persistence failed', {
            upstreamId,
            accountId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    }
    return true;
  }
  return type === 'codex.response.metadata' || type === 'responsesapi.websocket_timing';
};

export const chatgptAccountSpace = defineSpace<{
  'chatgpt.account': ChatGPTActiveAccount;
  'chatgpt.planType': string;
}>();

export const chatgptResponsesContextSpace = defineSpace<{
  'chatgpt.responsesContext': ChatGPTResponsesRequestContext;
}>();

const CHATGPT_ALPHA_SEARCH_ALLOWED_INBOUND_HEADERS = [
  'x-codex-turn-metadata',
] as const;

// Image endpoints honor caller `originator` and `x-codex-image-turn-id`.
// https://github.com/openai/codex/blob/646f7c0a91b8e327d263335da68ae8ef212895ce/codex-rs/ext/image-generation/src/backend.rs#L81-L89
const CHATGPT_IMAGES_ALLOWED_INBOUND_HEADERS = [
  'x-codex-image-turn-id',
  'originator',
] as const;

const buildImageWireHeaders = (headers: HttpHeaders, turnId: string): HttpHeaders => [
  ['originator', trimHeader(headers, 'originator') ?? CHATGPT_ORIGINATOR],
  ['user-agent', CHATGPT_USER_AGENT],
  ['version', CHATGPT_CLI_VERSION],
  ['accept', 'application/json'],
  ['content-type', 'application/json'],
  ['x-codex-image-turn-id', turnId],
];

const buildChatGPTImageHttpRequest = <Op extends 'openaiImagesGenerations' | 'openaiImagesEdits'>(
  op: Op,
  path: string,
  serializeBody: (input: BuildHttpRequestInput<Op>) => Record<string, unknown>,
) =>
  createBuildHttpRequestStage(op, {
    name: `chatgpt:${PROTOCOL_OPS[op].slug}:build-http-request`,
    build: input => {
      const turnId = trimHeader(input.headers, 'x-codex-image-turn-id') ?? uuidV7();
      return {
        url: `${CHATGPT_BACKEND_BASE}${path}`,
        method: 'POST',
        headers: buildImageWireHeaders(input.headers, turnId),
        body: { kind: 'json', value: serializeBody(input) },
      };
    },
  });

export const chatgptPipelines = {
  openaiResponses: compose({
    name: `chatgpt:${PROTOCOL_OPS.openaiResponses.slug}`,
    spaces: [
      upstreamSpace,
      protocolOpSpaces.openaiResponses,
      chatgptAccountSpace,
      chatgptResponsesContextSpace,
    ],
    request: { ...UPSTREAM_OPENAI_RESPONSES_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: `chatgpt:${PROTOCOL_OPS.openaiResponses.slug}:filter-inbound-headers`,
        allow: CHATGPT_RESPONSES_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStage,
      chatgptOpenAIResponsesDeriveContextStage,
      chatgptOpenAIResponsesShapePayloadStage,
      chatgptOpenAIResponsesLiteMembraneStage,
      createManageOpenAIResponsesSessionBranch({
        name: `chatgpt:${PROTOCOL_OPS.openaiResponses.slug}:manage-session`,
        needs: {
          'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
        },
        resolveRetentionSeconds: () => 0,
        resolveWebSocketEnabled: () => true,
        resolveWebSocketDurable: () => false,
        resolveScopeKey: ({ upstream, 'chatgpt.responsesContext': context }) =>
          chatgptResponsesScopeKey(chatgptResponsesAccountId(upstream), context.responsesLite),
        resolveConnectionKey: ({ upstream, 'chatgpt.responsesContext': context }) =>
          chatgptResponsesConnectionKey(upstream, chatgptResponsesAccountId(upstream), context.responsesLite),
      }).to({
        ws: compose({
          name: `chatgpt:${PROTOCOL_OPS.openaiResponses.slug}:ws`,
          spaces: [
            upstreamSpace,
            protocolOpSpaces.openaiResponses,
            chatgptAccountSpace,
            chatgptResponsesContextSpace,
          ],
          request: {
            ...UPSTREAM_OPENAI_RESPONSES_REQUEST,
            'outbound.http.headers': required,
            'chatgpt.account': required,
            'chatgpt.responsesContext': required,
          },
          response: OPERATION_RESPONSE,
          stages: [
            createBuildHttpRequestStage('openaiResponses', {
              name: `chatgpt:${PROTOCOL_OPS.openaiResponses.slug}:build-ws-request`,
              needs: {
                'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
              },
              build: ({ model, payload, 'chatgpt.responsesContext': context }) => {
                const turnMetadata = buildChatGPTTurnMetadataJson(
                  context.identity,
                  payload.input.some(item => item.type === 'compaction_trigger')
                    ? CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA
                    : { requestKind: 'turn' },
                  context.clientTurnMetadata,
                );
                return {
                  url: toWebSocketUrl(`${CHATGPT_BACKEND_BASE}${CHATGPT_OPENAI_RESPONSES_PATH}`),
                  method: 'WS',
                  headers: buildCodexWebSocketWireHeaders({
                    identity: context.identity,
                    turnMetadataJson: turnMetadata.header,
                    responsesLite: context.responsesLite,
                  }),
                  body: {
                    kind: 'json',
                    value: buildChatGPTOpenAIResponsesWebSocketBody(
                      payload,
                      model.id,
                      context.identity,
                      turnMetadata.body,
                      context.clientMetadata,
                      context.responsesLite,
                    ),
                  },
                };
              },
            }),
            chatgptAuthenticateRequestStage,
            chatgptOpenAIResponsesRestoreResponsesOutputStage,
            createDecodeOpenAIResponsesStage(),
            chatgptCaptureQuotaStage,
            readHttpResponseStage,
            createSendWebSocketStage({
              name: `chatgpt:${PROTOCOL_OPS.openaiResponses.slug}:send-ws`,
              needs: {
                'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
              },
              resolveConnectionKey: ({ upstream, 'chatgpt.responsesContext': context }) =>
                chatgptResponsesConnectionKey(upstream, chatgptResponsesAccountId(upstream), context.responsesLite),
              resolveMaxMessageBytes: parseChatGPTWebSocketMaxMessageBytes,
              createControlEventHandler: ({ upstream }, scope) =>
                createChatGPTWebSocketControlEventHandler(
                  upstream.id,
                  chatgptResponsesAccountId(upstream),
                  worker => scope.detach(worker),
                ),
            }),
          ],
        }),
        http: compose({
          name: `chatgpt:${PROTOCOL_OPS.openaiResponses.slug}:http`,
          spaces: [
            upstreamSpace,
            protocolOpSpaces.openaiResponses,
            chatgptAccountSpace,
            chatgptResponsesContextSpace,
          ],
          request: {
            ...UPSTREAM_OPENAI_RESPONSES_REQUEST,
            'outbound.http.headers': required,
            'chatgpt.account': required,
            'chatgpt.responsesContext': required,
          },
          response: OPERATION_RESPONSE,
          stages: [
            createBuildHttpRequestStage('openaiResponses', {
              name: `chatgpt:${PROTOCOL_OPS.openaiResponses.slug}:build-http-request`,
              needs: {
                'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
              },
              consumes: ['chatgpt.responsesContext'],
              build: ({ model, action, payload, 'chatgpt.responsesContext': context }) => {
                const isCompact = action === 'compact';
                const turnMetadata = buildChatGPTTurnMetadataJson(
                  context.identity,
                  isCompact
                    ? { requestKind: 'compaction' }
                    : payload.input.some(item => item.type === 'compaction_trigger')
                      ? CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA
                      : { requestKind: 'turn' },
                  context.clientTurnMetadata,
                );
                return {
                  url: `${CHATGPT_BACKEND_BASE}${isCompact ? CHATGPT_OPENAI_RESPONSES_COMPACT_PATH : CHATGPT_OPENAI_RESPONSES_PATH}`,
                  method: 'POST',
                  headers: buildCodexWireHeaders({
                    accept: isCompact ? 'application/json' : 'text/event-stream',
                    identity: context.identity,
                    turnMetadataJson: turnMetadata.header,
                    responsesLite: context.responsesLite,
                  }),
                  body: {
                    kind: 'json',
                    value: isCompact
                      ? buildChatGPTOpenAIResponsesCompactBody(payload, model.id)
                      : buildChatGPTOpenAIResponsesBody(
                          payload,
                          model.id,
                          context.identity,
                          turnMetadata.body,
                          context.clientMetadata,
                        ),
                  },
                };
              },
            }),
            chatgptAuthenticateRequestStage,
            chatgptOpenAIResponsesRestoreResponsesOutputStage,
            createDecodeOpenAIResponsesStage(),
            chatgptCaptureQuotaStage,
            readHttpResponseStage,
            chatgptOpenAIResponsesEnsureSseContentTypeStage,
            sendHttpStage,
          ],
        }),
      }),
    ],
  }),

  alphaSearch: compose({
    name: `chatgpt:${PROTOCOL_OPS.alphaSearch.slug}`,
    spaces: [
      upstreamSpace,
      protocolOpSpaces.alphaSearch,
      chatgptAccountSpace,
    ],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: `chatgpt:${PROTOCOL_OPS.alphaSearch.slug}:filter-inbound-headers`,
        allow: CHATGPT_ALPHA_SEARCH_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStage,
      createBuildHttpRequestStage('alphaSearch', {
        name: `chatgpt:${PROTOCOL_OPS.alphaSearch.slug}:build-http-request`,
        needs: {
          'chatgpt.account': required<ChatGPTActiveAccount>(),
        },
        build: ({ model, payload, headers, 'chatgpt.account': activeAccount }) => {
          const trimmedId = payload.id?.trim();
          const requestId = trimmedId !== undefined && trimmedId.length > 0 ? trimmedId : uuidV7();
          const identity: ChatGPTRequestIdentity = {
            installationId: activeAccount.account.openaiDeviceId,
            sessionId: requestId,
            threadId: requestId,
            clientRequestId: requestId,
            turnId: uuidV7(),
            windowId: `${requestId}:0`,
          };
          const turnMetadataJson = trimHeader(headers, 'x-codex-turn-metadata');

          return {
            url: `${CHATGPT_BACKEND_BASE}${CHATGPT_ALPHA_SEARCH_PATH}`,
            method: 'POST',
            headers: buildCodexWireHeaders({
              accept: 'application/json',
              identity,
              turnMetadataJson,
              responsesLite: false,
            }),
            body: {
              kind: 'json',
              value: { ...payload, id: requestId, model: model.id },
            },
          };
        },
      }),
      chatgptAuthenticateRequestStage,
      createDecodeProtocolResponseStage('alphaSearch'),
      chatgptCaptureQuotaStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiImagesGenerations: compose({
    name: `chatgpt:${PROTOCOL_OPS.openaiImagesGenerations.slug}`,
    spaces: [
      upstreamSpace,
      protocolOpSpaces.openaiImagesGenerations,
      chatgptAccountSpace,
    ],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: `chatgpt:${PROTOCOL_OPS.openaiImagesGenerations.slug}:filter-inbound-headers`,
        allow: CHATGPT_IMAGES_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStage,
      buildChatGPTImageHttpRequest(
        'openaiImagesGenerations',
        CHATGPT_OPENAI_IMAGES_GENERATIONS_PATH,
        ({ model, payload }) => ({ ...payload, model: model.id }),
      ),
      chatgptAuthenticateRequestStage,
      chatgptCheckImagePlanStage,
      createDecodeProtocolResponseStage('openaiImagesGenerations'),
      chatgptCaptureQuotaStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiImagesEdits: compose({
    name: `chatgpt:${PROTOCOL_OPS.openaiImagesEdits.slug}`,
    spaces: [
      upstreamSpace,
      protocolOpSpaces.openaiImagesEdits,
      chatgptAccountSpace,
    ],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: `chatgpt:${PROTOCOL_OPS.openaiImagesEdits.slug}:filter-inbound-headers`,
        allow: CHATGPT_IMAGES_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStage,
      buildChatGPTImageHttpRequest(
        'openaiImagesEdits',
        CHATGPT_OPENAI_IMAGES_EDITS_PATH,
        ({ model, payload }) => serializeOpenAIImagesEditsJsonPayload(payload, model.id),
      ),
      chatgptAuthenticateRequestStage,
      chatgptCheckImagePlanStage,
      createDecodeProtocolResponseStage('openaiImagesEdits'),
      chatgptCaptureQuotaStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
