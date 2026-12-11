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
} from '../constants.ts';
import { uuidV7 } from '../ids.ts';
import {
  buildChatGPTOpenAIResponsesBody,
  buildChatGPTOpenAIResponsesCompactBody,
} from './chat/openai-responses/lib/payload.ts';
import {
  CHATGPT_RESPONSES_ALLOWED_INBOUND_HEADERS,
  chatgptOpenAIResponsesDeriveContextStage,
} from './chat/openai-responses/stages/derive-context.ts';
import { chatgptOpenAIResponsesEnsureSseContentTypeStage } from './chat/openai-responses/stages/ensure-sse-content-type.ts';
import {
  chatgptOpenAIResponsesCompactEncodeLiteStage,
  chatgptOpenAIResponsesLiteMembraneStage,
} from './chat/openai-responses/stages/responses-lite.ts';
import { chatgptOpenAIResponsesRestoreResponsesOutputStage } from './chat/openai-responses/stages/restore-responses-output.ts';
import { chatgptOpenAIResponsesShapePayloadStage } from './chat/openai-responses/stages/shape-payload.ts';
import {
  buildChatGPTTurnMetadataJson,
  buildCodexWireHeaders,
  CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA,
  trimHeader,
  type ChatGPTActiveAccount,
  type ChatGPTRequestIdentity,
} from './common/lib/codex-request.ts';
import {
  chatgptAuthenticateImageRequestStage,
  chatgptAuthenticateRequestStage,
} from './common/stages/authenticate-request.ts';
import { chatgptCaptureQuotaStage } from './common/stages/capture-quota.ts';
import { chatgptLoadAccountStage } from './common/stages/load-account.ts';
import {
  chatgptAccountSpace,
  chatgptResponsesContextSpace,
  type ChatGPTResponsesRequestContext,
} from './space.ts';
import {
  compose,
  defineStep,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import { serializeOpenAIImagesEditsJsonPayload } from '@floway-dev/protocols/openai-images';
import {
  createBuildHttpRequestStage,
  createDecodeProtocolResponseStage,
  createFilterInboundHeadersStage,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  PROTOCOL_OPS,
  OPERATION_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type BuildHttpRequestInput,
  type OutboundHttpRequest,
  type UpstreamModel,
  type ProtocolOpMap,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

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

const buildChatGPTResponsesHttpRequest = <Op extends 'openaiResponses' | 'openaiResponsesCompact'>(
  op: Op,
  build: (input: {
    readonly model: UpstreamModel;
    readonly payload: ProtocolOpMap[Op]['request']['payload'];
    readonly context: ChatGPTResponsesRequestContext;
  }) => OutboundHttpRequest,
) =>
  defineStep({
    name: `chatgpt:${PROTOCOL_OPS[op].slug}:build-http-request`,
    request: {
      needs: {
        model: required<UpstreamModel>(),
        payload: required<ProtocolOpMap[Op]['request']['payload']>(),
        'chatgpt.responsesContext': required<ChatGPTResponsesRequestContext>(),
      },
      consumes: ['chatgpt.responsesContext'],
      provides: {
        'outbound.http.url': required<string>(),
        'outbound.http.method': required<string>(),
        'outbound.http.headers': required<HttpHeaders>(),
        'outbound.http.body': required<HttpRequestBody>(),
      },
    },
    execute: async (req, scope) => {
      const { 'chatgpt.responsesContext': context, ...nextReq } = req;
      const built = build({
        model: nextReq.model,
        payload: nextReq.payload,
        context,
      });
      return await scope.next({
        ...nextReq,
        'outbound.http.url': built.url,
        'outbound.http.method': built.method,
        'outbound.http.headers': built.headers,
        'outbound.http.body': built.body,
      });
    },
  });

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
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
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
      buildChatGPTResponsesHttpRequest('openaiResponses', ({ model, payload, context }) => {
        const turnMetadata = buildChatGPTTurnMetadataJson(
          context.identity,
          payload.input.some(item => item.type === 'compaction_trigger')
            ? CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA
            : { requestKind: 'turn' },
          context.clientTurnMetadata,
        );
        return {
          url: `${CHATGPT_BACKEND_BASE}${CHATGPT_OPENAI_RESPONSES_PATH}`,
          method: 'POST',
          headers: buildCodexWireHeaders({
            accept: 'text/event-stream',
            identity: context.identity,
            turnMetadataJson: turnMetadata.header,
            responsesLite: context.responsesLite,
          }),
          body: {
            kind: 'json',
            value: buildChatGPTOpenAIResponsesBody(
              payload,
              model.id,
              context.identity,
              turnMetadata.body,
              context.clientMetadata,
            ),
          },
        };
      }),
      chatgptAuthenticateRequestStage,
      chatgptCaptureQuotaStage,
      chatgptOpenAIResponsesRestoreResponsesOutputStage,
      createDecodeProtocolResponseStage('openaiResponses'),
      readHttpResponseStage,
      chatgptOpenAIResponsesEnsureSseContentTypeStage,
      sendHttpStage,
    ],
  }),

  openaiResponsesCompact: compose({
    name: `chatgpt:${PROTOCOL_OPS.openaiResponsesCompact.slug}`,
    spaces: [
      upstreamSpace,
      protocolOpSpaces.openaiResponsesCompact,
      chatgptAccountSpace,
      chatgptResponsesContextSpace,
    ],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      createFilterInboundHeadersStage({
        name: `chatgpt:${PROTOCOL_OPS.openaiResponsesCompact.slug}:filter-inbound-headers`,
        allow: CHATGPT_RESPONSES_ALLOWED_INBOUND_HEADERS,
      }),
      chatgptLoadAccountStage,
      chatgptOpenAIResponsesDeriveContextStage,
      chatgptOpenAIResponsesShapePayloadStage,
      chatgptOpenAIResponsesCompactEncodeLiteStage,
      buildChatGPTResponsesHttpRequest('openaiResponsesCompact', ({ model, payload, context }) => {
        const turnMetadata = buildChatGPTTurnMetadataJson(
          context.identity,
          { requestKind: 'compaction' },
          context.clientTurnMetadata,
        );
        return {
          url: `${CHATGPT_BACKEND_BASE}${CHATGPT_OPENAI_RESPONSES_COMPACT_PATH}`,
          method: 'POST',
          headers: buildCodexWireHeaders({
            accept: 'application/json',
            identity: context.identity,
            turnMetadataJson: turnMetadata.header,
            responsesLite: context.responsesLite,
          }),
          body: {
            kind: 'json',
            value: buildChatGPTOpenAIResponsesCompactBody(payload, model.id),
          },
        };
      }),
      chatgptAuthenticateRequestStage,
      chatgptCaptureQuotaStage,
      createDecodeProtocolResponseStage('openaiResponsesCompact'),
      readHttpResponseStage,
      sendHttpStage,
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
      defineStep({
        name: `chatgpt:${PROTOCOL_OPS.alphaSearch.slug}:build-http-request`,
        request: {
          needs: {
            model: required<UpstreamModel>(),
            payload: required<OpenAIAlphaSearchPayload>(),
            'chatgpt.account': required<ChatGPTActiveAccount>(),
            'outbound.http.headers': required<HttpHeaders>(),
          },
          provides: {
            'outbound.http.url': required<string>(),
            'outbound.http.method': required<string>(),
            'outbound.http.headers': required<HttpHeaders>(),
            'outbound.http.body': required<HttpRequestBody>(),
          },
        },
        execute: async (req, scope) => {
          const trimmedId = req.payload.id?.trim();
          const requestId = trimmedId !== undefined && trimmedId.length > 0 ? trimmedId : uuidV7();
          const identity: ChatGPTRequestIdentity = {
            installationId: req['chatgpt.account'].account.openaiDeviceId,
            sessionId: requestId,
            threadId: requestId,
            clientRequestId: requestId,
            turnId: uuidV7(),
            windowId: `${requestId}:0`,
          };
          const turnMetadataJson = trimHeader(req['outbound.http.headers'], 'x-codex-turn-metadata');

          return await scope.next({
            ...req,
            'outbound.http.url': `${CHATGPT_BACKEND_BASE}${CHATGPT_ALPHA_SEARCH_PATH}`,
            'outbound.http.method': 'POST',
            'outbound.http.headers': buildCodexWireHeaders({
              accept: 'application/json',
              identity,
              turnMetadataJson,
              responsesLite: false,
            }),
            'outbound.http.body': {
              kind: 'json',
              value: { ...req.payload, id: requestId, model: req.model.id },
            },
          });
        },
      }),
      chatgptAuthenticateRequestStage,
      chatgptCaptureQuotaStage,
      createDecodeProtocolResponseStage('alphaSearch'),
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
      chatgptAuthenticateImageRequestStage,
      chatgptCaptureQuotaStage,
      createDecodeProtocolResponseStage('openaiImagesGenerations'),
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
      chatgptAuthenticateImageRequestStage,
      chatgptCaptureQuotaStage,
      createDecodeProtocolResponseStage('openaiImagesEdits'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
