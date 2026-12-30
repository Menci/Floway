import { GATEWAY_TARGET_REQUEST } from '../../common/index.ts';
import { required } from '@floway-dev/pipeline';
import { upstreamRegistry, type ProtocolOp } from '@floway-dev/upstream';
import {
  UPSTREAM_OPTION_SPECS,
  type ModelEndpoints,
  type UpstreamOptionValues,
} from '@floway-dev/upstream-shared';

export type ChatTargetApi =
  | 'anthropicMessages'
  | 'geminiGenerateContent'
  | 'openaiResponses'
  | 'openaiChatCompletions';

type ChatTargetProtocolOptionId =
  | 'openaiChatCompletionsTargetProtocol'
  | 'openaiResponsesTargetProtocol'
  | 'anthropicMessagesTargetProtocol'
  | 'geminiGenerateContentTargetProtocol';

type CountTokensTargetProtocolOptionId = Exclude<
  ChatTargetProtocolOptionId,
  'openaiChatCompletionsTargetProtocol'
>;

export type CountTokensTargetApi =
  | 'openaiResponses'
  | 'anthropicMessages'
  | 'geminiGenerateContent';

const COUNT_TOKENS_OP_BY_TARGET_API: Readonly<Record<CountTokensTargetApi, ProtocolOp>> = {
  openaiResponses: 'openaiResponsesInputTokens',
  anthropicMessages: 'anthropicMessagesCountTokens',
  geminiGenerateContent: 'geminiGenerateContentCountTokens',
};

const isCountTokensTargetApi = (target: ChatTargetApi): target is CountTokensTargetApi =>
  target in COUNT_TOKENS_OP_BY_TARGET_API;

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

const findPreferredTarget = <T extends ChatTargetApi>(
  native: T,
  fallbacks: readonly T[],
  isAvailable: (target: T) => boolean,
  preferred: string,
): T | null => {
  if (isAvailable(native)) return native;
  if (preferred !== 'auto') {
    const candidate = fallbacks.find(key => key === preferred);
    if (candidate !== undefined && isAvailable(candidate)) return candidate;
  }
  for (const key of fallbacks) {
    if (isAvailable(key)) return key;
  }
  return null;
};

// Derives native and fallback order from `UPSTREAM_OPTION_SPECS[optionKey]`.
// `pick` always routes natively when available; `model.options[optionKey]`
// selects among translated targets.
export const chatTargetPicker = <const K extends ChatTargetProtocolOptionId>(
  optionKey: K,
): {
  readonly canServe: (endpoints: ModelEndpoints) => boolean;
  readonly pick: (model: {
    readonly endpoints: ModelEndpoints;
    readonly options: Pick<UpstreamOptionValues, K>;
  }) => ChatTargetApi;
} => {
  const spec = UPSTREAM_OPTION_SPECS[optionKey];
  const native: ChatTargetApi = spec.group;
  const [, ...fallbacks] = spec.values;
  const allTargets: readonly ChatTargetApi[] = [native, ...fallbacks];
  return {
    canServe: endpoints => allTargets.some(key => endpoints[key] !== undefined),
    pick: model => {
      const out = findPreferredTarget(
        native,
        fallbacks,
        key => model.endpoints[key] !== undefined,
        model.options[optionKey],
      );
      if (out === null) {
        throw new Error('chatTargetPicker.pick called on a candidate the picker rejects — filter via canServe first');
      }
      return out;
    },
  };
};

export const countTokensTargetPicker = <const K extends CountTokensTargetProtocolOptionId>(
  optionKey: K,
): {
  readonly canServe: (upstreamKind: string, endpoints: ModelEndpoints) => boolean;
  readonly pick: (
    upstreamKind: string,
    model: {
      readonly endpoints: ModelEndpoints;
      readonly options: Pick<UpstreamOptionValues, K>;
    },
  ) => CountTokensTargetApi;
} => {
  const spec = UPSTREAM_OPTION_SPECS[optionKey];
  const native: CountTokensTargetApi = spec.group;
  const [, ...chatFallbacks] = spec.values;
  const fallbacks: readonly CountTokensTargetApi[] = chatFallbacks.filter(isCountTokensTargetApi);
  const allTargets: readonly CountTokensTargetApi[] = [native, ...fallbacks];
  return {
    canServe: (upstreamKind, endpoints) =>
      allTargets.some(key => endpoints[key] !== undefined && upstreamMaySupportCountTokens(upstreamKind, key)),
    pick: (upstreamKind, model) => {
      const out = findPreferredTarget(
        native,
        fallbacks,
        key => model.endpoints[key] !== undefined && upstreamMaySupportCountTokens(upstreamKind, key),
        model.options[optionKey],
      );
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
