import { defineBranch } from '@floway-dev/pipeline';

export const enterChatBodyStage = defineBranch({
  name: 'gateway:chat:enter-body',
  to: { body: {} },
  execute: async (req, scope) => await scope.to.body(req),
});
