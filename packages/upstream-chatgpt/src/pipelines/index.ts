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
  type Step,
} from '@floway-dev/pipeline';
import { decodeOpenAIImagesStream } from '@floway-dev/protocols/openai-images';
import { decodeOpenAIResponsesStream } from '@floway-dev/protocols/openai-responses';
import {
  createHeaderFilterStage,
  createParseResponseStage,
  defineUpstreamOpSpace,
  encodeJsonBody,
  httpTerminal,
  serializeOpenAIImagesEditsJsonPayload,
  UPSTREAM_PIPELINE_ENTRY,
  UPSTREAM_PIPELINE_EXIT,
  upstreamBaseSpace,
  type UpstreamPipeline,
  type UpstreamPipelineMap,
  type UpstreamRequest,
  type UpstreamResponse,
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
// missing content-type onto `http.result` before `parse-response` inspects it.
const codexDefaultEventStreamContentTypeStage = upstreamBaseSpace.stage.step({
  name: 'chatgpt:openaiResponses:default-sse-content-type',
  response: {
    needs: { 'http.result': required },
    provides: { 'http.result': required },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    const httpResult = answer['http.result'];
    if (!httpResult.ok) return answer;
    const { head, body } = httpResult.value;
    if (head.status < 200 || head.status >= 300 || body === null) return answer;
    if ((getHeader(head.headers, 'content-type') ?? '') !== '') return answer;
    return {
      ...answer,
      'http.result': carryResources(
        ok({
          head: {
            ...head,
            headers: setHeader(head.headers, 'content-type', 'text/event-stream'),
          },
          body,
        }),
        body,
      ),
    };
  },
});

const createOpenAIResponsesPipeline = (): UpstreamPipeline<'openaiResponses', UpstreamServices> => {
  const space = defineUpstreamOpSpace<'openaiResponses'>();
  return space.compose('chatgpt:openaiResponses', {
    request: UPSTREAM_PIPELINE_ENTRY,
    response: UPSTREAM_PIPELINE_EXIT,
    stages: [
      createHeaderFilterStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:openaiResponses:filter-headers'),
      createShapeChatGPTResponsesStage('openaiResponses'),
      createPrepareChatGPTResponsesStage('openaiResponses'),
      createChatGPTAuthAndRetryStage('openaiResponses', { quotaPolicy: 'always' }),
      createParseResponseStage('openaiResponses', {
        name: 'chatgpt:openaiResponses:parse-response',
        decode: (bytes, signal) => decodeOpenAIResponsesStream(bytes, { signal }),
      }),
      codexDefaultEventStreamContentTypeStage,
      httpTerminal,
    ],
  });
};

const createOpenAIResponsesCompactPipeline = (): UpstreamPipeline<'openaiResponsesCompact', UpstreamServices> => {
  const space = defineUpstreamOpSpace<'openaiResponsesCompact'>();
  return space.compose('chatgpt:openaiResponsesCompact', {
    request: UPSTREAM_PIPELINE_ENTRY,
    response: UPSTREAM_PIPELINE_EXIT,
    stages: [
      createHeaderFilterStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:openaiResponsesCompact:filter-headers'),
      createShapeChatGPTResponsesStage('openaiResponsesCompact'),
      createPrepareChatGPTResponsesStage('openaiResponsesCompact'),
      createChatGPTAuthAndRetryStage('openaiResponsesCompact', { quotaPolicy: 'always' }),
      createParseResponseStage('openaiResponsesCompact', {
        name: 'chatgpt:openaiResponsesCompact:parse-response',
      }),
      httpTerminal,
    ],
  });
};

const createAlphaSearchPipeline = (): UpstreamPipeline<'alphaSearch', UpstreamServices> => {
  const space = defineUpstreamOpSpace<'alphaSearch'>();
  const prepareStage = space.stage.step({
    name: 'chatgpt:alphaSearch:prepare',
    request: {
      needs: UPSTREAM_PIPELINE_ENTRY,
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
      },
    },
    execute: async (facts, scope) => {
      const { account } = await readChatGPTActiveAccount(scope.services.repo.upstreams, facts.upstream);
      const requestId = stringField(facts.payload, 'id') ?? uuidV7();
      const identity: ChatGPTRequestIdentity = {
        installationId: account.openaiDeviceId,
        sessionId: requestId,
        threadId: requestId,
        clientRequestId: requestId,
        turnId: uuidV7(),
        windowId: `${requestId}:0`,
      };
      const turnMetadataJson = trimHeader(facts['http.headers'], 'x-codex-turn-metadata');
      return await scope.next({
        ...facts,
        'http.url': `${CHATGPT_BACKEND_BASE}${CHATGPT_ALPHA_SEARCH_PATH}`,
        'http.method': 'POST',
        'http.headers': buildCodexWireHeaders({
          accept: 'application/json',
          identity,
          turnMetadataJson,
          responsesLite: false,
        }),
        'http.body': encodeJsonBody({ ...facts.payload, id: requestId, model: facts.model.id }),
      });
    },
  });

  return space.compose('chatgpt:alphaSearch', {
    request: UPSTREAM_PIPELINE_ENTRY,
    response: UPSTREAM_PIPELINE_EXIT,
    stages: [
      createHeaderFilterStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, 'chatgpt:alphaSearch:filter-headers'),
      prepareStage,
      createChatGPTAuthAndRetryStage('alphaSearch', { quotaPolicy: 'always' }),
      createParseResponseStage('alphaSearch', { name: 'chatgpt:alphaSearch:parse-response' }),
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
  encodeBody: (payload: Op extends 'openaiImagesEdits' ? Parameters<typeof serializeOpenAIImagesEditsJsonPayload>[0] : Record<string, unknown>, modelId: string) => Uint8Array,
  parseResponseStage: Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices>,
): UpstreamPipeline<Op, UpstreamServices> => {
  const space = defineUpstreamOpSpace<Op>();
  const prepareStage = space.stage.step({
    name: `chatgpt:${op}:prepare`,
    request: {
      needs: UPSTREAM_PIPELINE_ENTRY,
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
      },
      provides: {
        usageModelKey: optional,
      },
    },
    execute: async (facts, scope) => {
      const turnId = trimHeader(facts['http.headers'], 'x-codex-image-turn-id') ?? uuidV7();
      const body = encodeBody(
        facts.payload as Op extends 'openaiImagesEdits' ? Parameters<typeof serializeOpenAIImagesEditsJsonPayload>[0] : Record<string, unknown>,
        facts.model.id,
      );
      const answer = await scope.next({
        ...facts,
        'http.url': `${CHATGPT_BACKEND_BASE}${path}`,
        'http.method': 'POST',
        'http.headers': buildImageWireHeaders(facts['http.headers'], turnId),
        'http.body': body,
      });
      const dispatchedModelKey = facts.model.id;
      const emitUsageModelKey = dispatchedModelKey !== facts.model.upstreamModelId && answer.outcome.kind !== 'error';
      return {
        ...answer,
        ...(emitUsageModelKey ? { usageModelKey: dispatchedModelKey } : {}),
      };
    },
  });

  return space.compose(`chatgpt:${op}`, {
    request: UPSTREAM_PIPELINE_ENTRY,
    response: UPSTREAM_PIPELINE_EXIT,
    stages: [
      createHeaderFilterStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, `chatgpt:${op}:filter-headers`),
      prepareStage,
      createChatGPTAuthAndRetryStage(op, { quotaPolicy: 'when-present', checkImagePlan: true }),
      parseResponseStage,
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
    (payload, modelId) => encodeJsonBody({ ...payload, model: modelId }),
    createParseResponseStage('openaiImagesGenerations', {
      name: 'chatgpt:openaiImagesGenerations:parse-response',
      decode: (bytes, signal) => decodeOpenAIImagesStream(bytes, { signal }),
    }),
  ),
  openaiImagesEdits: createImagePipeline(
    'openaiImagesEdits',
    CHATGPT_OPENAI_IMAGES_EDITS_PATH,
    (payload, modelId) => encodeJsonBody(serializeOpenAIImagesEditsJsonPayload(payload, modelId)),
    createParseResponseStage('openaiImagesEdits', {
      name: 'chatgpt:openaiImagesEdits:parse-response',
      decode: (bytes, signal) => decodeOpenAIImagesStream(bytes, { signal }),
    }),
  ),
};
