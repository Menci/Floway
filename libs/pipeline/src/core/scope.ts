import type { Logger, LogSink } from './log.ts';
import type { Resource } from './resource.ts';
import type { CompiledPipeline } from './spec.ts';

export type BackgroundErrorSource =
  | 'cancelled-call'
  | 'resource-dispose'
  | 'detached-worker';

export interface CoreHostScopeOptions {
  readonly signal: AbortSignal;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly assertions: boolean;
  readonly onBackgroundError?: (error: unknown, source: BackgroundErrorSource) => void;
  readonly onLog?: LogSink;
}

export interface RunCallOptions {
  readonly signal?: AbortSignal;
}

export type CallOptions<P = never> =
  [P] extends [never]
    ? RunCallOptions
    : RunCallOptions & { readonly services?: NoInfer<Partial<P>> };

export interface DetachOptions {
  readonly moveResources?: readonly Resource<unknown>[];
  readonly moveCalls?: readonly Promise<unknown>[];
}

// `Scope.cancel(call)` is the single call-teardown API: it aborts the child
// signal, releases custody, and tracks pending teardown in the background.
// External caller cancellation enters through the `AbortSignal` passed to
// `createHostScope` or a per-call `{ signal }`, while
// `Scope.discard(resource)` operates on `Resource` handles.
export interface Scope {
  readonly signal: AbortSignal;
  readonly open: <T>(resource: Resource<T>) => T;
  readonly discard: (resource: Resource<unknown>) => void;
  readonly cancel: (call: Promise<unknown>) => void;
  readonly run: <Req, Res, S>(
    pipeline: CompiledPipeline<Req, Res, S>,
    request: NoInfer<Req>,
    services: NoInfer<S>,
    options?: RunCallOptions,
  ) => Promise<Res>;
}

export type DetachedScope = Pick<Scope, 'open' | 'discard' | 'cancel'>;

export interface HostScope extends Scope {
  readonly close: () => void;
  readonly drainBackground: () => Promise<void>;
}

// `log` is a first-class execution context capability alongside `signal` and
// `detach`. Use `detach` inside the owning stage for post-response and
// post-stream persistence or background handoff of active child calls and
// unopened resources via `{ moveCalls, moveResources }`.
export type StageScope<S = unknown, Next = never, To = never> =
  Scope
  & {
    readonly services: S;
    readonly log: Logger;
    readonly detach: (
      worker: (services: S, log: Logger, scope: DetachedScope) => void | Promise<void>,
      options?: DetachOptions,
    ) => void;
  }
  & ([Next] extends [never] ? unknown : { readonly next: Next })
  & ([To] extends [never] ? unknown : { readonly to: To });
