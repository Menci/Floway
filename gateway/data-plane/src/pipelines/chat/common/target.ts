import { GATEWAY_TARGET_REQUEST } from '../../common/index.ts';
import type { DumpTargetApi } from '@floway-dev/gateway-contracts';
import {
  defineSpace,
  optional,
  required,
} from '@floway-dev/pipeline';
import type { ModelEndpoints } from '@floway-dev/protocols/common';
import type {
  ProtocolOp,
  ProtocolOperationResult,
} from '@floway-dev/upstream';

export type ChatTargetApi =
  | 'anthropicMessages'
  | 'geminiGenerateContent'
  | 'openaiResponses'
  | 'openaiChatCompletions';

export interface UpstreamTranslationMeta {
  readonly targetApi: DumpTargetApi;
  readonly errorEnvelope?: {
    readonly status: number;
    readonly headers: ReadonlyArray<readonly [string, string]>;
    readonly body: Uint8Array | null;
  };
}

// Protocol-private streaming toggle consumed by `createCollectStreamStage`
// in chat pipelines so `stream` stays out of global `GatewayRequest`.
export const chatStreamSpace = defineSpace<{ stream: boolean }, Record<never, never>>();

// Chat-private response metadata emitted by cross-protocol translation routes
// and consumed by `applyChatTranslationDumpStage` above `runFailoverStage`.
export const chatTranslationSpace = defineSpace<Record<never, never>, { upstreamTranslation: UpstreamTranslationMeta }>();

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
  ...GATEWAY_TARGET_REQUEST,
  candidate: required,
} as const;

export const CHAT_ANTHROPIC_TARGET_REQUEST = {
  ...CHAT_TARGET_REQUEST,
  anthropicBeta: required,
} as const;

export const CHAT_OPENAI_RESPONSES_TARGET_REQUEST = {
  ...CHAT_TARGET_REQUEST,
  action: required,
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
