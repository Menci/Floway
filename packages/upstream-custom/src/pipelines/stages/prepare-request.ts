import { parseCustomUpstreamConfig, type CustomUpstreamConfig } from '../../config.ts';
import {
  optional,
  required,
  type PickSpec,
  type Space,
  type Step,
} from '@floway-dev/pipeline';
import {
  UPSTREAM_ANTHROPIC_OPEN_REQUEST,
  UPSTREAM_OPEN_REQUEST,
  UPSTREAM_OP_SLUG,
  upstreamOpSpaces,
  type OutboundHttpRequest,
  type UpstreamBaseRequest,
  type UpstreamModel,
  type UpstreamOpMap,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export type CustomStandardOp =
  | 'alphaSearch'
  | 'openaiCompletions'
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'openaiResponsesCompact'
  | 'geminiGenerateContent'
  | 'geminiGenerateContentCountTokens'
  | 'openaiEmbeddings'
  | 'openaiImagesGenerations'
  | 'openaiImagesEdits'
  | 'openaiAudioTranscriptions'
  | 'rerank'
  | 'decision';

export type CustomAnthropicOp =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens';

export interface PreparedCustomHttpRequest extends OutboundHttpRequest {
  readonly model?: UpstreamModel;
}

const OUTBOUND_HTTP_PROVIDES = {
  'outbound.http.url': required,
  'outbound.http.method': required,
  'outbound.http.headers': required,
  'outbound.http.body': required,
} as const;

const configFromCustomSnapshot = (upstream: UpstreamSnapshot): CustomUpstreamConfig => {
  if (upstream.kind !== 'custom') {
    throw new Error(`Expected custom upstream record, got ${upstream.kind}`);
  }
  return parseCustomUpstreamConfig(upstream.config);
};

export const createCustomPrepareRequestStage = <Op extends CustomStandardOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, typeof UPSTREAM_OPEN_REQUEST>,
    config: CustomUpstreamConfig,
  ) => PreparedCustomHttpRequest,
): Step<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, UpstreamResponse<Op>, UpstreamServices> =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).stage.step({
    name: `custom:${UPSTREAM_OP_SLUG[op]}:prepare-request`,
    request: {
      needs: UPSTREAM_OPEN_REQUEST,
      consumes: ['inbound.http.headers'],
      provides: OUTBOUND_HTTP_PROVIDES,
    },
    response: {
      provides: { model: optional },
    },
    execute: async (req, scope) => {
      const { url, method, headers, body, model } = build(req, configFromCustomSnapshot(req.upstream));
      const { 'inbound.http.headers': _inboundHeaders, ...restReq } = req;
      const res = await scope.next({
        ...restReq,
        'outbound.http.url': url,
        'outbound.http.method': method,
        'outbound.http.headers': headers,
        'outbound.http.body': body,
      });
      return model === undefined ? res : { ...res, model };
    },
  });

export const createCustomAnthropicPrepareRequestStage = <Op extends CustomAnthropicOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamRequest<'anthropicMessages'>, typeof UPSTREAM_ANTHROPIC_OPEN_REQUEST>,
    config: CustomUpstreamConfig,
  ) => PreparedCustomHttpRequest,
): Step<UpstreamRequest<'anthropicMessages'>, UpstreamResponse<Op>, UpstreamServices> =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamRequest<'anthropicMessages'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).stage.step({
    name: `custom:${UPSTREAM_OP_SLUG[op]}:prepare-request`,
    request: {
      needs: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
      consumes: ['inbound.http.headers'],
      provides: OUTBOUND_HTTP_PROVIDES,
    },
    response: {
      provides: { model: optional },
    },
    execute: async (req, scope) => {
      const { url, method, headers, body, model } = build(req, configFromCustomSnapshot(req.upstream));
      const { 'inbound.http.headers': _inboundHeaders, ...restReq } = req;
      const res = await scope.next({
        ...restReq,
        'outbound.http.url': url,
        'outbound.http.method': method,
        'outbound.http.headers': headers,
        'outbound.http.body': body,
      });
      return model === undefined ? res : { ...res, model };
    },
  });
