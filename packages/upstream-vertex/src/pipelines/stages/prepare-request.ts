import type { VertexUpstreamConfig } from '../../config.ts';
import { parseVertexUpstreamSnapshot } from '../lib/config.ts';
import {
  required,
  type PickSpec,
  type Space,
  type Step,
} from '@floway-dev/pipeline';
import {
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OP_SLUG,
  upstreamOpSpaces,
  type OutboundHttpRequest,
  type UpstreamBaseRequest,
  type UpstreamOpMap,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export type VertexStandardOp =
  | 'openaiChatCompletions'
  | 'geminiGenerateContent'
  | 'geminiGenerateContentCountTokens';

export type VertexAnthropicOp =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens';

const OUTBOUND_HTTP_PROVIDES = {
  'outbound.http.method': required,
  'outbound.http.url': required,
  'outbound.http.headers': required,
  'outbound.http.body': required,
} as const;

const attachOutboundRequest = <TReq extends object>(
  req: TReq,
  prepared: OutboundHttpRequest,
) => ({
  ...req,
  'outbound.http.method': prepared.method,
  'outbound.http.url': prepared.url,
  'outbound.http.headers': prepared.headers,
  'outbound.http.body': prepared.body,
});

export const createVertexPrepareRequestStage = <Op extends VertexStandardOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: VertexUpstreamConfig,
  ) => OutboundHttpRequest,
): Step<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, UpstreamResponse<Op>, UpstreamServices> =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).stage.step({
    name: `vertex:${UPSTREAM_OP_SLUG[op]}:prepare-request`,
    request: {
      needs: UPSTREAM_CLOSED_REQUEST,
      provides: OUTBOUND_HTTP_PROVIDES,
    },
    execute: async (req, scope) => {
      const { config } = parseVertexUpstreamSnapshot(req.upstream);
      return await scope.next(attachOutboundRequest(req, build(req, config)));
    },
  });

export const createVertexAnthropicPrepareRequestStage = <Op extends VertexAnthropicOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamRequest<'anthropicMessages'>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: VertexUpstreamConfig,
  ) => OutboundHttpRequest,
): Step<UpstreamRequest<'anthropicMessages'>, UpstreamResponse<Op>, UpstreamServices> =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamRequest<'anthropicMessages'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).stage.step({
    name: `vertex:${UPSTREAM_OP_SLUG[op]}:prepare-request`,
    request: {
      needs: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
      provides: OUTBOUND_HTTP_PROVIDES,
    },
    execute: async (req, scope) => {
      const { config } = parseVertexUpstreamSnapshot(req.upstream);
      return await scope.next(attachOutboundRequest(req, build(req, config)));
    },
  });
