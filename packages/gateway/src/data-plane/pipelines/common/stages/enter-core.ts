import { defineBranch } from '@floway-dev/pipeline';

export const enterCoreStage = defineBranch({
  name: 'gateway:enter-core',
  to: { core: {} },
  execute: async (req, scope) => await scope.to.core(req),
});
