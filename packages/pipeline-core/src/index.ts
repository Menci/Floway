export { err, ok } from './base/result.ts';
export type { Err, Ok, Result } from './base/result.ts';
export { isFuture } from './future.ts';
export type { Future } from './future.ts';
export { compile } from './graph/compile.ts';
export { defineFacts } from './graph/space.ts';
export type { FactSpace, FactSpaceOptions } from './graph/space.ts';
export type { BackgroundErrorSource } from './lifecycle.ts';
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
  FactsFromSpec,
  KeySpec,
  NamedTailTargets,
  Pipeline,
  Stage,
  StreamExtractors,
  Tail,
} from './spec.ts';
export { isStream } from './stream.ts';
export type { Stream, StreamReader } from './stream.ts';
