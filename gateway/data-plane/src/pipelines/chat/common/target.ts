import { GATEWAY_TARGET_REQUEST } from '../../common/index.ts';
import { required } from '@floway-dev/pipeline';
import { upstreamRegistry, type ProtocolOp, type UpstreamModel } from '@floway-dev/upstream';
import type { ModelEndpoints } from '@floway-dev/upstream-shared';

export type ChatTargetApi =
  | 'anthropicMessages'
  | 'geminiGenerateContent'
  | 'openaiResponses'
  | 'openaiChatCompletions';

export type ChatTargetProtocolOptionId =
  | 'openaiChatCompletionsTargetProtocol'
  | 'openaiResponsesTargetProtocol'
  | 'anthropicMessagesTargetProtocol'
  | 'geminiGenerateContentTargetProtocol';

export type CountTokensTargetApi =
  | 'openaiResponses'
  | 'anthropicMessages'
  | 'geminiGenerateContent';

const COUNT_TOKENS_OP_BY_TARGET_API: Readonly<Record<CountTokensTargetApi, ProtocolOp>> = {
  openaiResponses: 'openaiResponsesInputTokens',
  anthropicMessages: 'anthropicMessagesCountTokens',
  geminiGenerateContent: 'geminiGenerateContentCountTokens',
};

// Registered upstreams declare their supported ops in `upstreamRegistry`, so a
// registered kind lacking the count-tokens op is skipped in favor of another
// declared endpoint on the same model or another failover candidate.
// Unregistered kinds (lazy plugins) remain eligible for dispatch-time loading.
const upstreamMaySupportCountTokens = (
  upstreamKind: string,
  targetApi: CountTokensTargetApi,
): boolean => {
  const registration = upstreamRegistry.find(upstreamKind);
  return registration === undefined
    || registration.pipelines[COUNT_TOKENS_OP_BY_TARGET_API[targetApi]] !== undefined;
};

// Build a picker from an ordered preference list of chat-target keys.
// `canServe` filters candidates whose upstream wire cannot satisfy any
// preferred target; `pick` always prefers the native protocol (`preference[0]`),
// then honors the operator's configured `optionKey` override when that endpoint
// is enabled on the model, and falls back to `preference` order.
export const chatTargetPicker = <const T extends ChatTargetApi>(
  preference: readonly [T, ...T[]],
  optionKey: ChatTargetProtocolOptionId,
): {
  readonly canServe: (endpoints: ModelEndpoints) => boolean;
  readonly pick: (model: Pick<UpstreamModel, 'endpoints' | 'options'>) => T;
} => {
  const native = preference[0];
  const find = (endpoints: ModelEndpoints, preferred?: string): T | null => {
    if (endpoints[native]) return native;
    if (preferred !== undefined && preferred !== 'auto') {
      const candidate = preferred as T;
      if ((preference as readonly string[]).includes(candidate) && endpoints[candidate]) {
        return candidate;
      }
    }
    for (const key of preference) {
      if (endpoints[key]) return key;
    }
    return null;
  };
  return {
    canServe: endpoints => find(endpoints) !== null,
    pick: model => {
      const out = find(model.endpoints, model.options[optionKey]);
      if (out === null) {
        throw new Error('chatTargetPicker.pick called on a candidate the picker rejects — filter via canServe first');
      }
      return out;
    },
  };
};

export const countTokensTargetPicker = <const T extends CountTokensTargetApi>(
  preference: readonly [T, ...T[]],
  optionKey: ChatTargetProtocolOptionId,
): {
  readonly canServe: (upstreamKind: string, endpoints: ModelEndpoints) => boolean;
  readonly pick: (upstreamKind: string, model: Pick<UpstreamModel, 'endpoints' | 'options'>) => T;
} => {
  const native = preference[0];
  const find = (upstreamKind: string, endpoints: ModelEndpoints, preferred?: string): T | null => {
    if (endpoints[native] && upstreamMaySupportCountTokens(upstreamKind, native)) return native;
    if (preferred !== undefined && preferred !== 'auto') {
      const candidate = preferred as T;
      if (
        (preference as readonly string[]).includes(candidate)
        && endpoints[candidate]
        && upstreamMaySupportCountTokens(upstreamKind, candidate)
      ) {
        return candidate;
      }
    }
    for (const key of preference) {
      if (endpoints[key] && upstreamMaySupportCountTokens(upstreamKind, key)) return key;
    }
    return null;
  };
  return {
    canServe: (upstreamKind, endpoints) => find(upstreamKind, endpoints) !== null,
    pick: (upstreamKind, model) => {
      const out = find(upstreamKind, model.endpoints, model.options[optionKey]);
      if (out === null) {
        throw new Error('countTokensTargetPicker.pick called on a candidate the picker rejects — filter via canServe first');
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
