import type { ChatTargetApi } from './target-picker.ts';
import {
  defineGatewayOpSpace,
  type AttemptTarget,
  type EmptyRecord,
  type GatewayOpRequest,
  type GatewayOpResponse,
  type GatewayServices,
  type MergeSpace,
} from '../../common/space.ts';
import {
  required,
  type PickSpec,
  type Pipeline,
  type Space,
  type SpaceOptions,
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

export type ChatBodyEntry<Op extends ChatTargetApi> = PickSpec<
  GatewayOpRequest<Op>,
  typeof CHAT_BODY_ENTRY
>;

export type ChatBodyExit<Op extends ChatTargetApi> = PickSpec<
  GatewayOpResponse<Op>,
  typeof CHAT_BODY_EXIT
>;

export type ChatBodyPipeline<Op extends ChatTargetApi> = Pipeline<
  ChatBodyEntry<Op>,
  ChatBodyExit<Op>,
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

type ChatOpExtraRequest<
  Op extends UpstreamOp,
  Delivery = never,
  TExtraReq = EmptyRecord,
> = MergeSpace<
  {
    attemptTargets: readonly AttemptTarget<UpstreamRequestPayload<Op>>[];
    attemptTarget: AttemptTarget<UpstreamRequestPayload<Op>>;
  } & DeliverySlot<Delivery>,
  TExtraReq
>;

export type ChatOpRequest<
  Op extends UpstreamOp,
  Delivery = never,
  TExtraReq = EmptyRecord,
> = GatewayOpRequest<Op, ChatOpExtraRequest<Op, Delivery, TExtraReq>>;

export type ChatOpResponse<
  Op extends UpstreamOp,
  TExtraRes = EmptyRecord,
> = GatewayOpResponse<Op, TExtraRes>;

export type ChatOpSpace<
  Op extends UpstreamOp,
  Delivery = never,
  TExtraReq = EmptyRecord,
  TExtraRes = EmptyRecord,
> = Space<
  ChatOpRequest<Op, Delivery, TExtraReq>,
  ChatOpResponse<Op, TExtraRes>,
  GatewayServices
>;

// Parameterized chat operation space derived directly from gatewayBaseSpace
// via defineGatewayOpSpace.
export const defineChatOpSpace = <
  Op extends UpstreamOp,
  Delivery = never,
  TExtraReq = EmptyRecord,
  TExtraRes = EmptyRecord,
>(
  options?: SpaceOptions<
    ChatOpRequest<Op, Delivery, TExtraReq>,
    ChatOpResponse<Op, TExtraRes>
  >,
): ChatOpSpace<Op, Delivery, TExtraReq, TExtraRes> =>
  defineGatewayOpSpace<
    Op,
    ChatOpExtraRequest<Op, Delivery, TExtraReq>,
    TExtraRes
  >(options);
