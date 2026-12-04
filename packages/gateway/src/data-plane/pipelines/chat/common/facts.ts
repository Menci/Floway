import type { ChatTargetApi } from './target-picker.ts';
import {
  defineGatewayOpFacts,
  type AttemptTarget,
  type EmptyRecord,
  type GatewayOpRequestFacts,
  type GatewayOpResponseFacts,
  type GatewayServices,
  type MergeSpace,
} from '../../common/facts.ts';
import {
  required,
  type FactSpace,
  type FactSpaceOptions,
  type FactsFromSpec,
  type Pipeline,
} from '@floway-dev/pipeline';
import type { UpstreamOp, UpstreamRequestPayload } from '@floway-dev/upstream';

export type { ChatTargetApi };

export const CHAT_BODY_ENTRY = {
  'http.headers': required,
  candidate: required,
  upstream: required,
  model: required,
  payload: required,
} as const;

export const CHAT_BODY_EXIT = {
  http: required,
  outcome: required,
} as const;

export type ChatBodyEntryFacts<Op extends ChatTargetApi> = FactsFromSpec<
  GatewayOpRequestFacts<Op>,
  typeof CHAT_BODY_ENTRY
>;

export type ChatBodyExitFacts<Op extends ChatTargetApi> = FactsFromSpec<
  GatewayOpResponseFacts<Op>,
  typeof CHAT_BODY_EXIT
>;

export type ChatBodyPipeline<Op extends ChatTargetApi> = Pipeline<
  ChatBodyEntryFacts<Op>,
  ChatBodyExitFacts<Op>,
  GatewayServices
>;

export interface ChatPeerBodies {
  readonly anthropicMessages: () => ChatBodyPipeline<'anthropicMessages'>;
  readonly geminiGenerateContent: () => ChatBodyPipeline<'geminiGenerateContent'>;
  readonly openaiChatCompletions: () => ChatBodyPipeline<'openaiChatCompletions'>;
  readonly openaiResponses: () => ChatBodyPipeline<'openaiResponses'>;
}

type DeliverySlot<Delivery> = [Delivery] extends [never]
  ? EmptyRecord
  : { delivery: Delivery };

type ChatOpExtraRequestFacts<
  Op extends UpstreamOp,
  Delivery = never,
  TExtraRq = EmptyRecord,
> = MergeSpace<
  {
    attemptTargets: readonly AttemptTarget<UpstreamRequestPayload<Op>>[];
    attemptTarget: AttemptTarget<UpstreamRequestPayload<Op>>;
  } & DeliverySlot<Delivery>,
  TExtraRq
>;

export type ChatOpRequestFacts<
  Op extends UpstreamOp,
  Delivery = never,
  TExtraRq = EmptyRecord,
> = GatewayOpRequestFacts<Op, ChatOpExtraRequestFacts<Op, Delivery, TExtraRq>>;

export type ChatOpResponseFacts<
  Op extends UpstreamOp,
  TExtraRs = EmptyRecord,
> = GatewayOpResponseFacts<Op, TExtraRs>;

export type ChatOpFactSpace<
  Op extends UpstreamOp,
  Delivery = never,
  TExtraRq = EmptyRecord,
  TExtraRs = EmptyRecord,
> = FactSpace<
  ChatOpRequestFacts<Op, Delivery, TExtraRq>,
  ChatOpResponseFacts<Op, TExtraRs>,
  GatewayServices
>;

// Parameterized chat operation fact space derived directly from gatewayBaseFacts
// via defineGatewayOpFacts (no zero-stage chatBaseFacts layer).
export const defineChatOpFacts = <
  Op extends UpstreamOp,
  Delivery = never,
  TExtraRq = EmptyRecord,
  TExtraRs = EmptyRecord,
>(
  options?: FactSpaceOptions<
    ChatOpRequestFacts<Op, Delivery, TExtraRq>,
    ChatOpResponseFacts<Op, TExtraRs>
  >,
): ChatOpFactSpace<Op, Delivery, TExtraRq, TExtraRs> =>
  defineGatewayOpFacts<
    Op,
    ChatOpExtraRequestFacts<Op, Delivery, TExtraRq>,
    TExtraRs
  >(options);
