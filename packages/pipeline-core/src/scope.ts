import type { Err, Ok, Result } from './base/result.ts';
import type { Deferred } from './handles/deferred.ts';
import type { ManagedStream, StreamCursor } from './handles/stream.ts';
import type { BackgroundErrorContext } from './lifecycle.ts';
import type { Entry } from './spec.ts';

export interface WorkerScope<out S = unknown> {
  readonly services: S;
}

export interface RunOptions<S> {
  readonly services: S;
  readonly scopeServices?: (services: S, stageName: string) => S;
}

export interface HostScopeOptions {
  readonly signal: AbortSignal;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly onBackgroundError?: (error: unknown, context: BackgroundErrorContext) => void;
  readonly strict?: boolean;
}

export interface HostScope {
  readonly signal: AbortSignal;
  read<T>(deferred: Deferred<T>): Promise<T>;
  read<T, E>(stream: ManagedStream<T, E>): StreamCursor<T, E>;
  readonly discard: (target: Promise<unknown> | ManagedStream<unknown, unknown>) => void;
  readonly abort: (call: Promise<unknown>, reason?: unknown) => { readonly discard: () => void };
  readonly run: <I, O, S>(entry: Entry<I, O, S>, facts: NoInfer<I>, options: RunOptions<NoInfer<S>>) => Promise<O>;
}

export interface RootHostScope extends HostScope {
  readonly close: () => void;
}

type ResultOk<R> = R extends Ok<infer T> ? T : never;
type ResultErr<R> = R extends Err<infer E> ? E : never;

export interface ProducerScopeBase<S, Self extends HostScope & WorkerScope<S>> extends HostScope, WorkerScope<S> {
  readonly detach: (worker: (scope: WorkerScope<S>) => void | Promise<void>) => void;
  readonly createStream: <Item extends Result<any, any> = never>(
    factory: (scope: Self) => AsyncIterable<Item>,
  ) => ManagedStream<ResultOk<Item>, ResultErr<Item>>;
  readonly wrapStream: <TIn, EIn, Item extends Result<any, any> = never>(
    source: ManagedStream<TIn, EIn>,
    factory: (cursor: StreamCursor<TIn, EIn>, scope: Self) => AsyncIterable<Item>,
  ) => ManagedStream<ResultOk<Item>, ResultErr<Item>>;
  readonly createDeferred: <T>(factory: (scope: Self) => T | Promise<T>) => Deferred<T>;
}

export type ProducerScope<S = unknown> = ProducerScopeBase<S, ProducerScope<S>>;

export type StageScope<S, Next = never, Into = never> =
  ProducerScopeBase<S, StageScope<S, Next, Into>>
  & ([Next] extends [never] ? unknown : { readonly next: Next })
  & ([Into] extends [never] ? unknown : { readonly into: Into });
