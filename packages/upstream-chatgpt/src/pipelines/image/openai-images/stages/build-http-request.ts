import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_CLI_VERSION,
  CHATGPT_OPENAI_IMAGES_EDITS_PATH,
  CHATGPT_OPENAI_IMAGES_GENERATIONS_PATH,
  CHATGPT_ORIGINATOR,
  CHATGPT_USER_AGENT,
} from '../../../../constants.ts';
import { uuidV7 } from '../../../../ids.ts';
import { trimHeader } from '../../../common/lib/codex-request.ts';
import { optional, required, type HttpHeaders, type Step } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  serializeOpenAIImagesEditsJsonPayload,
  type OpenAIImagesEditsRequest,
} from '@floway-dev/protocols/openai-images';
import {
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  upstreamOpSpaces,
  type UpstreamOpSpace,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export type ChatGPTImagesOp = 'openaiImagesGenerations' | 'openaiImagesEdits';

const buildImageWireHeaders = (inbound: HttpHeaders, turnId: string): HttpHeaders => [
  ['originator', trimHeader(inbound, 'originator') ?? CHATGPT_ORIGINATOR],
  ['user-agent', CHATGPT_USER_AGENT],
  ['version', CHATGPT_CLI_VERSION],
  ['accept', 'application/json'],
  ['content-type', 'application/json'],
  ['x-codex-image-turn-id', turnId],
];

export const createBuildChatGPTImagesHttpRequestStage = <Op extends ChatGPTImagesOp>(
  op: Op,
): Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  const path = op === 'openaiImagesEdits'
    ? CHATGPT_OPENAI_IMAGES_EDITS_PATH
    : CHATGPT_OPENAI_IMAGES_GENERATIONS_PATH;

  return space.stage.step({
    name: `chatgpt:${UPSTREAM_OP_SLUG[op]}:build-http-request`,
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
      const turnId = trimHeader(req['inbound.headers'], 'x-codex-image-turn-id') ?? uuidV7();
      const body: HttpRequestBody = op === 'openaiImagesEdits'
        ? {
            kind: 'json',
            value: serializeOpenAIImagesEditsJsonPayload(
              req.payload as OpenAIImagesEditsRequest,
              req.model.id,
            ),
          }
        : {
            kind: 'json',
            value: { ...(req.payload as Record<string, unknown>), model: req.model.id },
          };
      const res = await scope.next({
        ...req,
        'http.url': `${CHATGPT_BACKEND_BASE}${path}`,
        'http.method': 'POST',
        'http.headers': buildImageWireHeaders(req['inbound.headers'], turnId),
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
};
