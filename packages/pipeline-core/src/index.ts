export { err, ok } from './base/result.ts';
export type { Err, Ok, Result } from './base/result.ts';
export { asEntry } from './graph/entry.ts';
export { defineFacts } from './graph/space.ts';
export type { FactSpace, FactSpaceOptions } from './graph/space.ts';
export type { Deferred } from './handles/deferred.ts';
export { isManagedStream } from './handles/stream.ts';
export type { ManagedStream, StreamCursor } from './handles/stream.ts';
export type { BackgroundErrorContext } from './lifecycle.ts';
export { createHostScope } from './runtime/host.ts';
export type {
  HostScope,
  HostScopeOptions,
  ProducerScope,
  RootHostScope,
  RunOptions,
  StageScope,
  WorkerScope,
} from './scope.ts';
export { dynamic, optional, required } from './spec.ts';
export type {
  Entry,
  FactsFromSpec,
  HandleExtractors,
  KeySpec,
  Pipeline,
  Stage,
  StageKind,
} from './spec.ts';
