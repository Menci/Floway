import type { Logger, LogSink } from './log.ts';
import type { Resource, ResourceInit } from './resource.ts';
import type { CompiledPipeline } from './spec.ts';

export type BackgroundErrorSource =
  | 'cancelled-call'
  | 'resource-dispose'
  | 'detached-worker';

export interface HostScopeOptions {
  readonly signal: AbortSignal;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly onBackgroundError?: (error: unknown, source: BackgroundErrorSource) => void;
  readonly onLog?: LogSink;
  readonly assertions?: boolean;
}

// `Scope.cancel(call)` is the sole call-teardown API (abort child signal,
// release custody, join pending work in the background — no separate
// `abort(call)`, `discard(call)`, or `reason`). Cooperative pre-teardown abort
// belongs exclusively to the external `AbortSignal` passed to `createHostScope`.
// `Scope.discard(resource)` applies strictly to `Resource` handles.
export interface Scope {
  readonly signal: AbortSignal;
  readonly open: <T>(resource: Resource<T>) => T;
  readonly discard: (resource: Resource<unknown>) => void;
  readonly cancel: (call: Promise<unknown>) => void;
  readonly run: <Req, Res, S>(
    pipeline: CompiledPipeline<Req, Res, S>,
    request: NoInfer<Req>,
    services: NoInfer<S>,
  ) => Promise<Res>;
}

export interface HostScope extends Scope {
  readonly close: () => void;
}

// `log` is a first-class execution context capability alongside `signal` and
// `detach`, not a business service. `detach` is the sole mechanism for
// post-response / post-stream async persistence — do not introduce cross-stage
// `Promise`/`Future`/`Deferred` handles to pass async side effects between
// adjacent stages.
export type StageScope<S = unknown, Next = never, To = never> =
  Scope
  & {
    readonly services: S;
    readonly log: Logger;
    readonly detach: (worker: (services: S, log: Logger) => void | Promise<void>) => void;
    readonly createResource: <T>(init: ResourceInit<T, StageScope<S, Next, To>>) => Resource<T>;
  }
  & ([Next] extends [never] ? unknown : { readonly next: Next })
  & ([To] extends [never] ? unknown : { readonly to: To });
