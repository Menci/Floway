import { GATEWAY_TARGET_REQUEST } from '../../common/index.ts';
import { required } from '@floway-dev/pipeline';
import type { ModelEndpoints } from '@floway-dev/upstream-shared';

export type ChatTargetApi =
  | 'anthropicMessages'
  | 'geminiGenerateContent'
  | 'openaiResponses'
  | 'openaiChatCompletions';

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
