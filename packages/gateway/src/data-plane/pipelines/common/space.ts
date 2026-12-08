import type { GatewayAuth, GatewayServices, PipelineRuntimeBindings } from './services.ts';
import type { TokenUsage, UsageQuantities } from '../../../repo/types.ts';
import type { GatewayModelCandidate } from '../../upstreams/resolution.ts';
import {
  defineSpace,
  required,
  type HttpHeaders,
  type Result,
  type Space,
} from '@floway-dev/pipeline';
import type { AliasRules, PricingRuntimeFacts } from '@floway-dev/protocols/common';
import type {
  DownstreamHttpResponseBody,
  HttpRequestBody,
  HttpResponseHead,
  ProtocolError,
  TelemetryModelIdentity,
  UpstreamModel,
  UpstreamOp,
  UpstreamProtocolResponse,
  UpstreamRequestPayload,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export type { GatewayAuth, GatewayServices, PipelineRuntimeBindings };

export interface UsageEntry {
  readonly identity: TelemetryModelIdentity;
  readonly quantities: UsageQuantities;
  readonly pricingFacts: PricingRuntimeFacts;
  readonly dumpTokenUsage: TokenUsage | null;
}

export interface AttemptTarget<TPayload = unknown> {
  readonly candidate: GatewayModelCandidate;
  readonly payload?: TPayload;
  readonly targetApi?: string;
  readonly aliasRules?: AliasRules;
  readonly affinityMatched?: boolean;
  readonly degrades?: boolean;
}

export interface AnthropicMessagesDelivery {
  readonly stream: boolean;
}

export interface GeminiGenerateContentDelivery {
  readonly stream: boolean;
}

export interface OpenAIChatCompletionsDelivery {
  readonly stream: boolean;
  readonly includeUsageChunk: boolean;
}

export interface OpenAICompletionsDelivery {
  readonly includeUsageChunk: boolean;
}

export interface OpenAIResponsesHttpDelivery {
  readonly stream: boolean;
  readonly createdAt: number;
}

export interface OpenAIResponsesCompactDelivery {
  readonly createdAt: number;
}

export interface GatewayHttpDeliveryMap {
  readonly anthropicMessages: AnthropicMessagesDelivery;
  readonly geminiGenerateContent: GeminiGenerateContentDelivery;
  readonly openaiChatCompletions: OpenAIChatCompletionsDelivery;
  readonly openaiCompletions: OpenAICompletionsDelivery;
  readonly openaiResponses: OpenAIResponsesHttpDelivery;
  readonly openaiResponsesCompact: OpenAIResponsesCompactDelivery;
}

export interface GatewayHttpBaseRequest {
  'http.url': string;
  'http.method': string;
  'http.headers': HttpHeaders;
  'http.body': HttpRequestBody;
}

export interface GatewayHttpBaseResponse {
  'http.head': HttpResponseHead;
  'http.body': DownstreamHttpResponseBody;
}

export const gatewayHttpBaseSpace: Space<
  GatewayHttpBaseRequest,
  GatewayHttpBaseResponse,
  GatewayServices
> = defineSpace<GatewayHttpBaseRequest, GatewayHttpBaseResponse, GatewayServices>();

export interface GatewayHttpEdgeRequest<Op extends UpstreamOp> extends GatewayHttpBaseRequest {
  modelId: string;
  payload: UpstreamRequestPayload<Op>;
}

export interface GatewayHttpDeliveryEdgeRequest<Op extends UpstreamOp, Delivery>
  extends GatewayHttpEdgeRequest<Op> {
  delivery: Delivery;
}

export type GatewayHttpOpRequest<Op extends UpstreamOp> = Op extends keyof GatewayHttpDeliveryMap
  ? GatewayHttpDeliveryEdgeRequest<Op, GatewayHttpDeliveryMap[Op]>
  : GatewayHttpEdgeRequest<Op>;

export interface GatewayHttpEdgeResponse<Op extends UpstreamOp> extends GatewayHttpBaseResponse {
  'upstream.head': HttpResponseHead | null;
  response: Result<UpstreamProtocolResponse<Op>, ProtocolError>;
}

export type GatewayHttpOpSpace<Op extends UpstreamOp> = Space<
  GatewayHttpOpRequest<Op>,
  GatewayHttpEdgeResponse<Op>,
  GatewayServices
>;

export type GatewayHttpSpaceMap = {
  readonly [Op in UpstreamOp]: GatewayHttpOpSpace<Op>;
};

export const gatewayHttpSpaces: GatewayHttpSpaceMap = Object.freeze({
  openaiChatCompletions: defineSpace<GatewayHttpOpRequest<'openaiChatCompletions'>, GatewayHttpEdgeResponse<'openaiChatCompletions'>, GatewayServices>(),
  openaiResponses: defineSpace<GatewayHttpOpRequest<'openaiResponses'>, GatewayHttpEdgeResponse<'openaiResponses'>, GatewayServices>(),
  openaiResponsesCompact: defineSpace<GatewayHttpOpRequest<'openaiResponsesCompact'>, GatewayHttpEdgeResponse<'openaiResponsesCompact'>, GatewayServices>(),
  anthropicMessages: defineSpace<GatewayHttpOpRequest<'anthropicMessages'>, GatewayHttpEdgeResponse<'anthropicMessages'>, GatewayServices>(),
  anthropicMessagesCountTokens: defineSpace<GatewayHttpOpRequest<'anthropicMessagesCountTokens'>, GatewayHttpEdgeResponse<'anthropicMessagesCountTokens'>, GatewayServices>(),
  geminiGenerateContent: defineSpace<GatewayHttpOpRequest<'geminiGenerateContent'>, GatewayHttpEdgeResponse<'geminiGenerateContent'>, GatewayServices>(),
  geminiGenerateContentCountTokens: defineSpace<GatewayHttpOpRequest<'geminiGenerateContentCountTokens'>, GatewayHttpEdgeResponse<'geminiGenerateContentCountTokens'>, GatewayServices>(),
  openaiCompletions: defineSpace<GatewayHttpOpRequest<'openaiCompletions'>, GatewayHttpEdgeResponse<'openaiCompletions'>, GatewayServices>(),
  openaiEmbeddings: defineSpace<GatewayHttpOpRequest<'openaiEmbeddings'>, GatewayHttpEdgeResponse<'openaiEmbeddings'>, GatewayServices>(),
  openaiImagesGenerations: defineSpace<GatewayHttpOpRequest<'openaiImagesGenerations'>, GatewayHttpEdgeResponse<'openaiImagesGenerations'>, GatewayServices>(),
  openaiImagesEdits: defineSpace<GatewayHttpOpRequest<'openaiImagesEdits'>, GatewayHttpEdgeResponse<'openaiImagesEdits'>, GatewayServices>(),
  openaiAudioTranscriptions: defineSpace<GatewayHttpOpRequest<'openaiAudioTranscriptions'>, GatewayHttpEdgeResponse<'openaiAudioTranscriptions'>, GatewayServices>(),
  rerank: defineSpace<GatewayHttpOpRequest<'rerank'>, GatewayHttpEdgeResponse<'rerank'>, GatewayServices>(),
  decision: defineSpace<GatewayHttpOpRequest<'decision'>, GatewayHttpEdgeResponse<'decision'>, GatewayServices>(),
  alphaSearch: defineSpace<GatewayHttpOpRequest<'alphaSearch'>, GatewayHttpEdgeResponse<'alphaSearch'>, GatewayServices>(),
});

export interface GatewayCoreBaseRequest {
  'http.headers': HttpHeaders;
  modelId: string;
  candidates: readonly GatewayModelCandidate[];
  candidate: GatewayModelCandidate;
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
}

export interface GatewayCoreBaseResponse {
  'http.head': HttpResponseHead | null;
  usageModelKey: string;
}

export interface GatewayCoreOpRequest<Op extends UpstreamOp> extends GatewayCoreBaseRequest {
  payload: UpstreamRequestPayload<Op>;
}

export interface GatewayCoreOpResponse<Op extends UpstreamOp> extends GatewayCoreBaseResponse {
  response: Result<UpstreamProtocolResponse<Op>, ProtocolError>;
}

export type GatewayChatCoreOp =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens'
  | 'geminiGenerateContent'
  | 'geminiGenerateContentCountTokens'
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'openaiResponsesCompact';

export interface GatewayChatCoreOpRequest<Op extends GatewayChatCoreOp> extends GatewayCoreOpRequest<Op> {
  attemptTargets: readonly AttemptTarget<UpstreamRequestPayload<Op>>[];
  attemptTarget: AttemptTarget<UpstreamRequestPayload<Op>>;
}

export type GatewayCoreRequestFor<Op extends UpstreamOp> = Op extends GatewayChatCoreOp
  ? GatewayChatCoreOpRequest<Op>
  : GatewayCoreOpRequest<Op>;

export type GatewayCoreOpSpace<Op extends UpstreamOp> = Space<
  GatewayCoreRequestFor<Op>,
  GatewayCoreOpResponse<Op>,
  GatewayServices
>;

export type GatewayCoreSpaceMap = {
  readonly [Op in UpstreamOp]: GatewayCoreOpSpace<Op>;
};

export const gatewayCoreSpaces: GatewayCoreSpaceMap = Object.freeze({
  openaiChatCompletions: defineSpace<GatewayChatCoreOpRequest<'openaiChatCompletions'>, GatewayCoreOpResponse<'openaiChatCompletions'>, GatewayServices>(),
  openaiResponses: defineSpace<GatewayChatCoreOpRequest<'openaiResponses'>, GatewayCoreOpResponse<'openaiResponses'>, GatewayServices>(),
  openaiResponsesCompact: defineSpace<GatewayChatCoreOpRequest<'openaiResponsesCompact'>, GatewayCoreOpResponse<'openaiResponsesCompact'>, GatewayServices>(),
  anthropicMessages: defineSpace<GatewayChatCoreOpRequest<'anthropicMessages'>, GatewayCoreOpResponse<'anthropicMessages'>, GatewayServices>(),
  anthropicMessagesCountTokens: defineSpace<GatewayChatCoreOpRequest<'anthropicMessagesCountTokens'>, GatewayCoreOpResponse<'anthropicMessagesCountTokens'>, GatewayServices>(),
  geminiGenerateContent: defineSpace<GatewayChatCoreOpRequest<'geminiGenerateContent'>, GatewayCoreOpResponse<'geminiGenerateContent'>, GatewayServices>(),
  geminiGenerateContentCountTokens: defineSpace<GatewayChatCoreOpRequest<'geminiGenerateContentCountTokens'>, GatewayCoreOpResponse<'geminiGenerateContentCountTokens'>, GatewayServices>(),
  openaiCompletions: defineSpace<GatewayCoreOpRequest<'openaiCompletions'>, GatewayCoreOpResponse<'openaiCompletions'>, GatewayServices>(),
  openaiEmbeddings: defineSpace<GatewayCoreOpRequest<'openaiEmbeddings'>, GatewayCoreOpResponse<'openaiEmbeddings'>, GatewayServices>(),
  openaiImagesGenerations: defineSpace<GatewayCoreOpRequest<'openaiImagesGenerations'>, GatewayCoreOpResponse<'openaiImagesGenerations'>, GatewayServices>(),
  openaiImagesEdits: defineSpace<GatewayCoreOpRequest<'openaiImagesEdits'>, GatewayCoreOpResponse<'openaiImagesEdits'>, GatewayServices>(),
  openaiAudioTranscriptions: defineSpace<GatewayCoreOpRequest<'openaiAudioTranscriptions'>, GatewayCoreOpResponse<'openaiAudioTranscriptions'>, GatewayServices>(),
  rerank: defineSpace<GatewayCoreOpRequest<'rerank'>, GatewayCoreOpResponse<'rerank'>, GatewayServices>(),
  decision: defineSpace<GatewayCoreOpRequest<'decision'>, GatewayCoreOpResponse<'decision'>, GatewayServices>(),
  alphaSearch: defineSpace<GatewayCoreOpRequest<'alphaSearch'>, GatewayCoreOpResponse<'alphaSearch'>, GatewayServices>(),
});

export const gatewayHttpSpace = <Op extends UpstreamOp>(
  op: Op,
): Space<GatewayHttpEdgeRequest<Op>, GatewayHttpEdgeResponse<Op>, GatewayServices> =>
  gatewayHttpSpaces[op] as unknown as Space<
    GatewayHttpEdgeRequest<Op>,
    GatewayHttpEdgeResponse<Op>,
    GatewayServices
  >;

export const gatewayCoreSpace = <Op extends UpstreamOp>(
  op: Op,
): Space<GatewayCoreOpRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices> =>
  gatewayCoreSpaces[op] as unknown as Space<
    GatewayCoreOpRequest<Op>,
    GatewayCoreOpResponse<Op>,
    GatewayServices
  >;

export const gatewayChatCoreSpace = <Op extends GatewayChatCoreOp>(
  op: Op,
): Space<GatewayChatCoreOpRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices> =>
  gatewayCoreSpaces[op] as unknown as Space<
    GatewayChatCoreOpRequest<Op>,
    GatewayCoreOpResponse<Op>,
    GatewayServices
  >;

export const GATEWAY_CORE_REQUEST = {
  'http.headers': required,
  modelId: required,
  payload: required,
} as const;

export const GATEWAY_CORE_RESPONSE = {
  'http.head': required,
  response: required,
} as const;

export const createEnterHttpCoreStage = <Op extends UpstreamOp>(
  op: Op,
  options?: { readonly name?: string },
) => {
  const httpSpace = gatewayHttpSpace(op);
  const coreSpace = gatewayCoreSpace(op);
  return httpSpace.stage.branch({
    name: options?.name ?? `gateway:${op}:enter-core`,
    request: GATEWAY_CORE_REQUEST,
    to: {
      core: {
        space: coreSpace,
        response: {
          needs: GATEWAY_CORE_RESPONSE,
          consumes: ['http.head'],
          provides: {
            'upstream.head': required,
          },
        },
      },
    },
    execute: async (req, scope) => {
      const res = await scope.to.core(req);
      const { 'http.head': upstreamHead, ...rest } = res;
      return {
        ...rest,
        'upstream.head': upstreamHead,
      };
    },
  });
};
