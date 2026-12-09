import { parseAzureUpstreamConfig, type AzureUpstreamConfig } from '../../config.ts';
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
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export type AzureStandardOp =
  | 'openaiCompletions'
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'openaiResponsesCompact'
  | 'openaiEmbeddings'
  | 'openaiImagesGenerations'
  | 'openaiImagesEdits'
  | 'openaiAudioTranscriptions'
  | 'decision';

export type AzureAnthropicOp =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens';

const OUTBOUND_HTTP_PROVIDES = {
  'outbound.http.url': required,
  'outbound.http.method': required,
  'outbound.http.headers': required,
  'outbound.http.body': required,
} as const;

const configFromSnapshot = (upstream: UpstreamSnapshot): AzureUpstreamConfig => {
  if (upstream.kind !== 'azure') {
    throw new Error(`Expected azure upstream record, got ${upstream.kind}`);
  }
  return parseAzureUpstreamConfig(upstream.config);
};

const attachOutboundRequest = <TReq extends object>(
  req: TReq,
  prepared: OutboundHttpRequest,
) => ({
  ...req,
  'outbound.http.url': prepared.url,
  'outbound.http.method': prepared.method,
  'outbound.http.headers': prepared.headers,
  'outbound.http.body': prepared.body,
});

export const createAzurePrepareRequestStage = <Op extends AzureStandardOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: AzureUpstreamConfig,
  ) => OutboundHttpRequest,
): Step<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, UpstreamResponse<Op>, UpstreamServices> =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).stage.step({
    name: `azure:${UPSTREAM_OP_SLUG[op]}:prepare-request`,
    request: {
      needs: UPSTREAM_CLOSED_REQUEST,
      provides: OUTBOUND_HTTP_PROVIDES,
    },
    execute: async (req, scope) =>
      await scope.next(attachOutboundRequest(req, build(req, configFromSnapshot(req.upstream)))),
  });

export const createAzureAnthropicPrepareRequestStage = <Op extends AzureAnthropicOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamRequest<'anthropicMessages'>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: AzureUpstreamConfig,
  ) => OutboundHttpRequest,
): Step<UpstreamRequest<'anthropicMessages'>, UpstreamResponse<Op>, UpstreamServices> =>
  (upstreamOpSpaces[op] as unknown as Space<UpstreamRequest<'anthropicMessages'>, UpstreamResponse<Op>, UpstreamServices>).stage.step({
    name: `azure:${UPSTREAM_OP_SLUG[op]}:prepare-request`,
    request: {
      needs: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
      provides: OUTBOUND_HTTP_PROVIDES,
    },
    execute: async (req, scope) =>
      await scope.next(attachOutboundRequest(req, build(req, configFromSnapshot(req.upstream)))),
  });
