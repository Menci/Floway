import type { Future } from './future.ts';
import type { BackgroundErrorSource } from './lifecycle.ts';
import type { Resource, ResourceInit } from './resource.ts';
import type { CompiledPipeline } from './spec.ts';

export interface RunOptions<S> {
  readonly services: S;
  readonly deriveServices?: (services: S, stageName: string) => S;
}

export interface HostScopeOptions {
  readonly signal: AbortSignal;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly onBackgroundError?: (error: unknown, source: BackgroundErrorSource) => void;
  readonly assertions?: boolean;
}

export interface Scope {
  readonly signal: AbortSignal;
  readonly open: <T>(resource: Resource<T>) => T;
  readonly discard: (target: Promise<unknown> | Resource<unknown>) => void;
  readonly abort: (call: Promise<unknown>, reason?: unknown) => void;
  readonly cancel: (call: Promise<unknown>, reason?: unknown) => void;
  readonly run: <I, O, S>(pipeline: CompiledPipeline<I, O, S>, input: NoInfer<I>, options: RunOptions<NoInfer<S>>) => Promise<O>;
}

export interface HostScope extends Scope {
  readonly close: () => void;
}

export type StageScope<S = unknown, Next = never, Into = never> =
  Scope
  & {
    readonly services: S;
    readonly detach: (worker: (services: S) => void | Promise<void>) => void;
    readonly createResource: <T>(init: ResourceInit<T, StageScope<S, Next, Into>>) => Resource<T>;
    readonly createFuture: <T>(source: Promise<T> | (() => T | Promise<T>)) => Future<T>;
  }
  & ([Next] extends [never] ? unknown : { readonly next: Next })
  & ([Into] extends [never] ? unknown : { readonly into: Into });
