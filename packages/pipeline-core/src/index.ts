export { isFuture } from './future.ts';
export type { Future } from './future.ts';
export { compile } from './graph/compile.ts';
export { defineSpace } from './graph/space.ts';
export type { Space } from './graph/space.ts';
export type { BackgroundErrorSource } from './lifecycle.ts';
export { carryResources, isResource } from './resource.ts';
export type {
  CarriedResources,
  Resource,
  ResourceControl,
  ResourceInit,
  ResourceSetupContext,
  ResourceSetupResult,
} from './resource.ts';
export { createHostScope } from './runtime/host.ts';
export type {
  HostScope,
  HostScopeOptions,
  RunOptions,
  Scope,
  StageScope,
} from './scope.ts';
export { dynamic, optional, required } from './spec.ts';
export type {
  CompiledPipeline,
  DynamicTailTarget,
  KeySpec,
  NamedTailTargets,
  PickSpec,
  Pipeline,
  Stage,
  Tail,
} from './spec.ts';
