import type {
  GatewayCoreOutput,
  GatewayRequest,
  GatewayServices,
  UpstreamTranslationMeta,
} from '../../common/space.ts';
import {
  defineSpace,
  optional,
  required,
  type Pipeline,
  type Space,
} from '@floway-dev/pipeline';
import type { ModelEndpoints } from '@floway-dev/protocols/common';
import type {
  ProtocolOp,
  ProtocolOperationResult,
  ProtocolOpMap,
} from '@floway-dev/upstream';

export type ChatTargetApi =
  | 'anthropicMessages'
  | 'geminiGenerateContent'
  | 'openaiResponses'
  | 'openaiChatCompletions';

// Protocol-private streaming toggle shared by dual-mode chat pipelines so
// `stream` stays out of global `GatewayRequest`.
export const chatStreamSpace: Space<{ stream: boolean }, Record<never, never>> =
  defineSpace<{ stream: boolean }, Record<never, never>>();

// Protocol-private request metadata for `stream_options.include_usage`.
export const openaiStreamUsageSpace: Space<{ includeUsage: boolean }, Record<never, never>> =
  defineSpace<{ includeUsage: boolean }, Record<never, never>>();

// Build a picker from an ordered preference list of chat-target keys.
// `canServe` filters candidates whose upstream wire cannot satisfy any
// preferred target; `pick` chooses the dispatch wire for a viable candidate.
export const chatTargetPicker = <const T extends ChatTargetApi>(preference: readonly T[]): {
  readonly canServe: (endpoints: ModelEndpoints) => boolean;
  readonly pick: (endpoints: ModelEndpoints) => T;
} => {
  const find = (endpoints: ModelEndpoints): T | null => {
    for (const key of preference) {
      if (endpoints[key]) return key;
    }
    return null;
  };
  return {
    canServe: endpoints => find(endpoints) !== null,
    pick: endpoints => {
      const out = find(endpoints);
      if (out === null) {
        throw new Error('chatTargetPicker.pick called on a candidate the picker rejects — filter via canServe first');
      }
      return out;
    },
  };
};

export const CHAT_TARGET_REQUEST = {
  'inbound.http.headers': required,
  upstream: required,
  model: required,
  aliasRules: optional,
  payload: required,
} as const;

export const CHAT_ANTHROPIC_TARGET_REQUEST = {
  ...CHAT_TARGET_REQUEST,
  anthropicBeta: required,
} as const;

export const chatTranslatedResponseEdge = <
  SourceOp extends ProtocolOp,
  TargetOp extends ProtocolOp,
>() => ({
  needs: { response: required<ProtocolOperationResult<TargetOp>>() },
  provides: {
    response: required<ProtocolOperationResult<SourceOp>>(),
    upstreamTranslation: optional<UpstreamTranslationMeta>(),
  },
});

type ChatTargetOp =
  | ChatTargetApi
  | 'anthropicMessagesCountTokens'
  | 'geminiGenerateContentCountTokens';

type ChatTargetRequest<Op extends ChatTargetOp> =
  Pick<GatewayRequest, 'inbound.http.headers' | 'upstream' | 'model'>
  & { aliasRules?: GatewayRequest['aliasRules'] }
  & ProtocolOpMap[Op]['request'];

type ChatTargetPipeline<Op extends ChatTargetOp> = Pipeline<
  ChatTargetRequest<Op>,
  GatewayCoreOutput<Op>,
  GatewayServices
>;

export interface ChatTargetPipelines {
  readonly anthropicMessages: ChatTargetPipeline<'anthropicMessages'>;
  readonly geminiGenerateContent: ChatTargetPipeline<'geminiGenerateContent'>;
  readonly openaiChatCompletions: ChatTargetPipeline<'openaiChatCompletions'>;
  readonly openaiResponses: ChatTargetPipeline<'openaiResponses'>;
}

export interface ChatCountTokensTargetPipelines {
  readonly anthropicMessages: ChatTargetPipeline<'anthropicMessagesCountTokens'>;
  readonly geminiGenerateContent: ChatTargetPipeline<'geminiGenerateContentCountTokens'>;
}
