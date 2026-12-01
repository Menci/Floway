import type { UsageEntry } from './lib/usage.ts';
import type { GatewayServices } from './services.ts';
import type { ApiKey, User } from '../../../repo/types.ts';
import type { ModelCandidate } from '../../models/resolution.ts';
import type { Deferred, FactSpace } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import {
  upstreamBaseFacts,
  type UpstreamBaseRequestFacts,
  type UpstreamBaseResponseFacts,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export type { UsageEntry } from './lib/usage.ts';

export const CHAT_TARGET_APIS = [
  'anthropicMessages',
  'geminiGenerateContent',
  'openaiResponses',
  'openaiChatCompletions',
] as const;

export type ChatTargetApi = typeof CHAT_TARGET_APIS[number];

export interface GatewayAuth {
  readonly apiKey: ApiKey;
  readonly user: User;
}

export interface SelectedCandidate {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly targetApi?: ChatTargetApi;
  readonly rules?: AliasRules;
}

export interface GatewayBaseExtraRequestFacts {
  readonly 'serve.startedAt': number;
  readonly auth: GatewayAuth;
  readonly requestedModel: string;
  readonly candidates: readonly ModelCandidate[];
  readonly sawModel: boolean;
  readonly candidate: ModelCandidate;
}

export interface GatewayBaseExtraResponseFacts {
  readonly selectedCandidate: SelectedCandidate;
  readonly usage: Deferred<readonly UsageEntry[]>;
}

export type GatewayBaseRequestFacts = UpstreamBaseRequestFacts & GatewayBaseExtraRequestFacts;
export type GatewayBaseResponseFacts = UpstreamBaseResponseFacts & GatewayBaseExtraResponseFacts;

export type GatewayRequestFacts<Op extends UpstreamOperation> = GatewayBaseRequestFacts & {
  readonly payload: UpstreamPayload<Op>;
};

export type GatewayResponseFacts<Op extends UpstreamOperation> = GatewayBaseResponseFacts & {
  readonly outcome: UpstreamOutcome<Op>;
};

export const gatewayBaseFacts: FactSpace<
  GatewayBaseRequestFacts,
  GatewayBaseResponseFacts,
  GatewayServices
> = upstreamBaseFacts.extend<
  GatewayBaseExtraRequestFacts,
  GatewayBaseExtraResponseFacts,
  GatewayServices
>();

const sharedGatewayOperationFacts = gatewayBaseFacts.extend<
  { readonly payload: UpstreamPayload<UpstreamOperation> },
  { readonly outcome: UpstreamOutcome<UpstreamOperation> },
  GatewayServices
>({
  handles: {
    response: {
      outcome: [['stream']],
    },
  },
});

export const gatewayOperationFacts = <Op extends UpstreamOperation>(): FactSpace<
  GatewayRequestFacts<Op>,
  GatewayResponseFacts<Op>,
  GatewayServices
> => sharedGatewayOperationFacts as unknown as FactSpace<
  GatewayRequestFacts<Op>,
  GatewayResponseFacts<Op>,
  GatewayServices
>;
