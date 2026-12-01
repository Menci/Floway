import { chatBodyEntrySlots, chatBodyExitSlots, chatFactsFor } from '../facts.ts';
import type { ChatTargetApi } from '@floway-dev/upstream';

export const createEnterChatBodyStage = <Op extends ChatTargetApi>(source: Op) => {
  const { defineStage } = chatFactsFor<Op>();
  const bodyEntry = chatBodyEntrySlots<Op>();
  const bodyExit = chatBodyExitSlots<Op>();

  return defineStage({
    name: `${source}.enter-body`,
    request: { needs: bodyEntry },
    into: {
      body: {
        request: {
          needs: bodyEntry,
          provides: {},
          consumes: [],
        },
        response: {
          needs: bodyExit,
          provides: {},
          consumes: [],
        },
      },
    },
    execute: (facts, scope) => scope.into.body(facts),
  });
};
