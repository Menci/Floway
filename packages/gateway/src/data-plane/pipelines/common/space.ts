import type { GatewayAuth, GatewayServices, PipelineRuntimeBindings } from './services.ts';
import type { TokenUsage, UsageQuantities } from '../../../repo/types.ts';
import type { GatewayModelCandidate } from '../../upstreams/resolution.ts';
import type {
  Future,
  HttpHeaders,
  Space,
  Stream,
} from '@floway-dev/pipeline';
import type { AliasRules, PricingRuntimeFacts } from '@floway-dev/protocols/common';
import {
  upstreamBaseSpace,
  type TelemetryModelIdentity,
  type UpstreamBaseRequest,
  type UpstreamBaseResponse,
  type UpstreamOp,
  type UpstreamOutcome,
  type UpstreamRequestPayload,
} from '@floway-dev/upstream';

export type { GatewayAuth, GatewayServices, PipelineRuntimeBindings };

export type EmptyRecord = Record<never, never>;
export type MergeSpace<Base, Extra> = {
  [K in keyof (Omit<Base, keyof Extra> & Extra)]: (Omit<Base, keyof Extra> & Extra)[K];
} & {};

export type HttpResponseStreamError =
  | { readonly kind: 'aborted'; readonly reason?: unknown }
  | { readonly kind: 'stream'; readonly message: string; readonly cause?: unknown };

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

export interface GatewayBaseExtraRequest {
  modelId: string;
  candidates: readonly GatewayModelCandidate[];
  candidate: GatewayModelCandidate;
  attemptTargets: readonly AttemptTarget[];
  attemptTarget: AttemptTarget;
  affinityHint: unknown;
}

export interface GatewayBaseExtraResponse {
  'http.status': number;
  'http.headers': HttpHeaders;
  'http.body': Uint8Array | Stream<Uint8Array, HttpResponseStreamError> | null;
  usage: Future<readonly UsageEntry[]>;
}

export type GatewayBaseRequest = MergeSpace<UpstreamBaseRequest, GatewayBaseExtraRequest>;
export type GatewayBaseResponse = MergeSpace<UpstreamBaseResponse, GatewayBaseExtraResponse>;

export const gatewayBaseSpace: Space<
  GatewayBaseRequest,
  GatewayBaseResponse,
  GatewayServices
> = upstreamBaseSpace.extend<
  GatewayBaseExtraRequest,
  GatewayBaseExtraResponse,
  GatewayServices
>();

export type GatewayOpRequest<
  Op extends UpstreamOp,
  TExtraReq = EmptyRecord,
> = MergeSpace<GatewayBaseRequest, MergeSpace<{ payload: UpstreamRequestPayload<Op> }, TExtraReq>>;

export type GatewayOpResponse<
  Op extends UpstreamOp,
  TExtraRes = EmptyRecord,
> = MergeSpace<GatewayBaseResponse, MergeSpace<{ outcome: UpstreamOutcome<Op> }, TExtraRes>>;

export type GatewayOpSpace<
  Op extends UpstreamOp,
  TExtraReq = EmptyRecord,
  TExtraRes = EmptyRecord,
> = Space<
  GatewayOpRequest<Op, TExtraReq>,
  GatewayOpResponse<Op, TExtraRes>,
  GatewayServices
>;

export const defineGatewayOpSpace = <
  Op extends UpstreamOp,
  TExtraReq = EmptyRecord,
  TExtraRes = EmptyRecord,
>(): GatewayOpSpace<Op, TExtraReq, TExtraRes> =>
  gatewayBaseSpace.extend() as unknown as GatewayOpSpace<Op, TExtraReq, TExtraRes>;
