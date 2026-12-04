import type { GatewayAuth, GatewayServices, PipelineRuntimeBindings } from './services.ts';
import type { TokenUsage, UsageQuantities } from '../../../repo/types.ts';
import type { GatewayModelCandidate } from '../../upstreams/resolution.ts';
import {
  isManagedStream,
  type Deferred,
  type FactSpace,
  type FactSpaceOptions,
  type HttpHeaders,
  type ManagedStream,
} from '@floway-dev/pipeline';
import type { AliasRules, PricingRuntimeFacts } from '@floway-dev/protocols/common';
import {
  upstreamBaseFacts,
  type TelemetryModelIdentity,
  type UpstreamBaseRequestFacts,
  type UpstreamBaseResponseFacts,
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

export interface GatewayBaseExtraRequestFacts {
  modelId: string;
  candidates: readonly GatewayModelCandidate[];
  candidate: GatewayModelCandidate;
  attemptTargets: readonly AttemptTarget[];
  attemptTarget: AttemptTarget;
  affinityHint: unknown;
}

export interface GatewayBaseExtraResponseFacts {
  'http.status': number;
  'http.headers': HttpHeaders;
  'http.body': Uint8Array | ManagedStream<Uint8Array, HttpResponseStreamError> | null;
  usage: Deferred<readonly UsageEntry[]>;
}

export type GatewayBaseRequestFacts = MergeSpace<UpstreamBaseRequestFacts, GatewayBaseExtraRequestFacts>;
export type GatewayBaseResponseFacts = MergeSpace<UpstreamBaseResponseFacts, GatewayBaseExtraResponseFacts>;

export const gatewayBaseFacts: FactSpace<
  GatewayBaseRequestFacts,
  GatewayBaseResponseFacts,
  GatewayServices
> = upstreamBaseFacts.extend<
  GatewayBaseExtraRequestFacts,
  GatewayBaseExtraResponseFacts,
  GatewayServices
>({
  response: {
    'http.body': value => (isManagedStream(value) ? value : null),
    usage: value => value,
  },
});

export type GatewayOpRequestFacts<
  Op extends UpstreamOp,
  TExtraRq = EmptyRecord,
> = MergeSpace<GatewayBaseRequestFacts, MergeSpace<{ payload: UpstreamRequestPayload<Op> }, TExtraRq>>;

export type GatewayOpResponseFacts<
  Op extends UpstreamOp,
  TExtraRs = EmptyRecord,
> = MergeSpace<GatewayBaseResponseFacts, MergeSpace<{ outcome: UpstreamOutcome<Op> }, TExtraRs>>;

export type GatewayOpFactSpace<
  Op extends UpstreamOp,
  TExtraRq = EmptyRecord,
  TExtraRs = EmptyRecord,
> = FactSpace<
  GatewayOpRequestFacts<Op, TExtraRq>,
  GatewayOpResponseFacts<Op, TExtraRs>,
  GatewayServices
>;

const baseGatewayOpSpace = gatewayBaseFacts.extend<
  { payload: unknown },
  { outcome: UpstreamOutcome<UpstreamOp> },
  GatewayServices
>({
  response: {
    outcome: value => (value.kind === 'stream' ? value.stream : null),
  },
});

export const defineGatewayOpFacts = <
  Op extends UpstreamOp,
  TExtraRq = EmptyRecord,
  TExtraRs = EmptyRecord,
>(
  options?: FactSpaceOptions<
    GatewayOpRequestFacts<Op, TExtraRq>,
    GatewayOpResponseFacts<Op, TExtraRs>
  >,
): GatewayOpFactSpace<Op, TExtraRq, TExtraRs> => {
  if (options === undefined) {
    return baseGatewayOpSpace as unknown as GatewayOpFactSpace<Op, TExtraRq, TExtraRs>;
  }
  return baseGatewayOpSpace.extend(
    options as unknown as FactSpaceOptions<Record<string, unknown>, Record<string, unknown>>,
  ) as unknown as GatewayOpFactSpace<Op, TExtraRq, TExtraRs>;
};
