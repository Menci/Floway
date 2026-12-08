import {
  CHATGPT_ALPHA_SEARCH_PATH,
  CHATGPT_BACKEND_BASE,
  CHATGPT_CLI_VERSION,
  CHATGPT_OPENAI_IMAGES_EDITS_PATH,
  CHATGPT_OPENAI_IMAGES_GENERATIONS_PATH,
  CHATGPT_ORIGINATOR,
  CHATGPT_USER_AGENT,
} from '../constants.ts';
import { uuidV7 } from '../ids.ts';
import { createPrepareChatGPTResponsesStage } from './chat/openai-responses/stages/prepare.ts';
import { createShapeChatGPTResponsesStage } from './chat/openai-responses/stages/shape.ts';
import {
  buildCodexWireHeaders,
  readChatGPTActiveAccount,
  stringField,
  trimHeader,
  type ChatGPTRequestIdentity,
} from './common/lib/codex-request.ts';
import { createChatGPTAuthAndRetryStage } from './common/stages/auth-retry.ts';
import {
  carryResources,
  getHeader,
  ok,
  optional,
  required,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  createHeaderFilterStage,
  httpTerminal,
  parseHttpResponseStage,
  serializeOpenAIImagesEditsJsonPayload,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamBaseSpace,
  upstreamOpSpaces,
  upstreamParseResponseStages,
  type HttpRequestBody,
  type RawHttpResponse,
  type UpstreamPipeline,
  type UpstreamPipelineMap,
  type UpstreamServices,
} from '@floway-dev/upstream';

// https://github.com/openai/codex/blob/c607da9f371bb66a41cc772c6ddf1989d28137d3/codex-rs/codex-api/src/requests/headers.rs#L5-L12
// https://github.com/openai/codex/blob/c607da9f371bb66a41cc772c6ddf1989d28137d3/codex-rs/codex-api/src/endpoint/responses.rs#L87-L96
// https://github.com/openai/codex/blob/c607da9f371bb66a41cc772c6ddf1989d28137d3/codex-rs/core/src/responses_metadata.rs#L255-L270
// https://github.com/openai/codex/blob/bd8fc9adb93fa5bc0a69b396bd5ac78a5ec14487/codex-rs/codex-api/src/requests/headers.rs#L5-L16
// https://github.com/openai/codex/blob/646f7c0a91b8e327d263335da68ae8ef212895ce/codex-rs/ext/image-generation/src/backend.rs#L81-L89
export const CHATGPT_INBOUND_HEADER_ALLOWLIST = [
  'originator',
  'session-id',
  'session_id',
  'thread-id',
  'x-client-request-id',
  'x-codex-image-turn-id',
  'x-codex-turn-metadata',
  'x-codex-window-id',
] as const;

// Codex backend serves SSE without setting `content-type: text/event-stream`
// on some 2xx responses (only `x-codex-*` and CDN headers arrive). Stamp the
// missing content-type onto `http.raw` before `parse-http-response` inspects it.
const codexDefaultEventStreamContentTypeStage = upstreamBaseSpace.stage.step({
  name: 'chatgpt:openaiResponses:default-sse-content-type',
  response: {
    needs: { 'http.raw': required },
    provides: { 'http.raw': required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const raw = res['http.raw'];
    if (!raw.ok) return res;
    const { head, body } = raw.value;
    if (head.status < 200 || head.status >= 300 || body === null) return res;
    if ((getHeader(head.headers, 'content-type') ?? '') !== '') return res;
    return {
      ...res,
      'http.raw': ok(carryResources<RawHttpResponse>({
        head: {
          ...head,
          headers: setHeader(head.headers, 'content-type', 'text/event-stream'),
        },
        body,
      }, body)),
    };
  },
});

const createOpenAIResponsesPipeline = (): UpstreamPipeline<'openaiResponses', UpstreamServices> =>
  upstreamOpSpaces.openaiResponses.compose('chatgpt:openaiResponses', {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createHeaderFilterStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:openaiResponses:filter-headers'),
      createShapeChatGPTResponsesStage('openaiResponses'),
      createPrepareChatGPTResponsesStage('openaiResponses'),
      createChatGPTAuthAndRetryStage('openaiResponses', { quotaPolicy: 'always' }),
      upstreamParseResponseStages.openaiResponses,
      parseHttpResponseStage,
      codexDefaultEventStreamContentTypeStage,
      httpTerminal,
    ],
  });

const createOpenAIResponsesCompactPipeline = (): UpstreamPipeline<'openaiResponsesCompact', UpstreamServices> =>
  upstreamOpSpaces.openaiResponsesCompact.compose('chatgpt:openaiResponsesCompact', {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createHeaderFilterStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:openaiResponsesCompact:filter-headers'),
      createShapeChatGPTResponsesStage('openaiResponsesCompact'),
      createPrepareChatGPTResponsesStage('openaiResponsesCompact'),
      createChatGPTAuthAndRetryStage('openaiResponsesCompact', { quotaPolicy: 'always' }),
      upstreamParseResponseStages.openaiResponsesCompact,
      parseHttpResponseStage,
      httpTerminal,
    ],
  });

const createAlphaSearchPipeline = (): UpstreamPipeline<'alphaSearch', UpstreamServices> => {
  const space = upstreamOpSpaces.alphaSearch;
  const prepareStage = space.stage.step({
    name: 'chatgpt:alphaSearch:prepare',
    request: {
      needs: UPSTREAM_PIPELINE_REQUEST,
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    response: {
      needs: {
        'http.head': required,
        response: required,
      },
    },
    execute: async (req, scope) => {
      const { account } = await readChatGPTActiveAccount(scope.services.repo.upstreams, req.upstream);
      const requestId = stringField(req.payload, 'id') ?? uuidV7();
      const identity: ChatGPTRequestIdentity = {
        installationId: account.openaiDeviceId,
        sessionId: requestId,
        threadId: requestId,
        clientRequestId: requestId,
        turnId: uuidV7(),
        windowId: `${requestId}:0`,
      };
      const turnMetadataJson = trimHeader(req['http.headers'], 'x-codex-turn-metadata');
      return await scope.next({
        ...req,
        'http.url': `${CHATGPT_BACKEND_BASE}${CHATGPT_ALPHA_SEARCH_PATH}`,
        'http.method': 'POST',
        'http.headers': buildCodexWireHeaders({
          accept: 'application/json',
          identity,
          turnMetadataJson,
          responsesLite: false,
        }),
        'http.body': { kind: 'json', value: { ...req.payload, id: requestId, model: req.model.id } },
      });
    },
  });

  return space.compose('chatgpt:alphaSearch', {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createHeaderFilterStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:alphaSearch:filter-headers'),
      prepareStage,
      createChatGPTAuthAndRetryStage('alphaSearch', { quotaPolicy: 'always' }),
      upstreamParseResponseStages.alphaSearch,
      parseHttpResponseStage,
      httpTerminal,
    ],
  });
};

const buildImageWireHeaders = (inbound: HttpHeaders, turnId: string): HttpHeaders => [
  ['originator', trimHeader(inbound, 'originator') ?? CHATGPT_ORIGINATOR],
  ['user-agent', CHATGPT_USER_AGENT],
  ['version', CHATGPT_CLI_VERSION],
  ['accept', 'application/json'],
  ['content-type', 'application/json'],
  ['x-codex-image-turn-id', turnId],
];

const createImagePipeline = <Op extends 'openaiImagesGenerations' | 'openaiImagesEdits'>(
  op: Op,
  path: string,
  buildBody: (
    payload: Op extends 'openaiImagesEdits' ? Parameters<typeof serializeOpenAIImagesEditsJsonPayload>[0] : Record<string, unknown>,
    modelId: string,
  ) => HttpRequestBody,
): UpstreamPipeline<Op, UpstreamServices> => {
  const space = upstreamOpSpaces[op];
  const prepareStage = space.stage.step({
    name: `chatgpt:${op}:prepare`,
    request: {
      needs: UPSTREAM_PIPELINE_REQUEST,
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    response: {
      needs: {
        'http.head': required,
        response: required,
      },
      provides: {
        usageModelKey: optional,
      },
    },
    execute: async (req, scope) => {
      const turnId = trimHeader(req['http.headers'], 'x-codex-image-turn-id') ?? uuidV7();
      const body = buildBody(
        req.payload as Op extends 'openaiImagesEdits' ? Parameters<typeof serializeOpenAIImagesEditsJsonPayload>[0] : Record<string, unknown>,
        req.model.id,
      );
      const res = await scope.next({
        ...req,
        'http.url': `${CHATGPT_BACKEND_BASE}${path}`,
        'http.method': 'POST',
        'http.headers': buildImageWireHeaders(req['http.headers'], turnId),
        'http.body': body,
      });
      const dispatchedModelKey = req.model.id;
      const emitUsageModelKey = dispatchedModelKey !== req.model.upstreamModelId && res.response.ok;
      return {
        ...res,
        ...(emitUsageModelKey ? { usageModelKey: dispatchedModelKey } : {}),
      };
    },
  });

  return space.compose(`chatgpt:${op}`, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createHeaderFilterStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, `chatgpt:${op}:filter-headers`),
      prepareStage,
      createChatGPTAuthAndRetryStage(op, { quotaPolicy: 'when-present', checkImagePlan: true }),
      upstreamParseResponseStages[op],
      parseHttpResponseStage,
      httpTerminal,
    ],
  });
};

export const chatgptPipelines: UpstreamPipelineMap = {
  openaiResponses: createOpenAIResponsesPipeline(),
  openaiResponsesCompact: createOpenAIResponsesCompactPipeline(),
  alphaSearch: createAlphaSearchPipeline(),
  openaiImagesGenerations: createImagePipeline(
    'openaiImagesGenerations',
    CHATGPT_OPENAI_IMAGES_GENERATIONS_PATH,
    (payload, modelId) => ({ kind: 'json', value: { ...payload, model: modelId } }),
  ),
  openaiImagesEdits: createImagePipeline(
    'openaiImagesEdits',
    CHATGPT_OPENAI_IMAGES_EDITS_PATH,
    (payload, modelId) => ({ kind: 'json', value: serializeOpenAIImagesEditsJsonPayload(payload, modelId) }),
  ),
};
