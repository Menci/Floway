import type { ChatTargetApi } from '../../../common/facts.ts';
import type { ModelEndpoints } from '@floway-dev/protocols/common';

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
      const target = find(endpoints);
      if (target === null) {
        throw new Error('chatTargetPicker.pick called on a candidate the picker rejects');
      }
      return target;
    },
  };
};
