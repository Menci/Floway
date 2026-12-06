import type { Err, Ok, Result } from './base/result.ts';
import type { Future } from './future.ts';
import type { BackgroundErrorSource } from './lifecycle.ts';
import type { CompiledPipeline } from './spec.ts';
import type { Stream, StreamReader } from './stream.ts';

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
  readonly openStream: <T, E>(stream: Stream<T, E>) => StreamReader<T, E>;
  readonly discard: (target: Promise<unknown> | Stream<unknown, unknown>) => void;
  readonly abort: (call: Promise<unknown>, reason?: unknown) => void;
  readonly cancel: (call: Promise<unknown>, reason?: unknown) => void;
  readonly run: <I, O, S>(pipeline: CompiledPipeline<I, O, S>, input: NoInfer<I>, options: RunOptions<NoInfer<S>>) => Promise<O>;
}

export interface HostScope extends Scope {
  readonly close: () => void;
}

type ResultOk<R> = R extends Ok<infer T> ? T : never;
type ResultErr<R> = R extends Err<infer E> ? E : never;

export type StageScope<S = unknown, Next = never, Into = never> =
  Scope
  & {
    readonly services: S;
    readonly detach: (worker: (services: S) => void | Promise<void>) => void;
    readonly createStream: <Item extends Result<any, any> = never>(
      factory: (scope: StageScope<S, Next, Into>) => AsyncIterable<Item>,
    ) => Stream<ResultOk<Item>, ResultErr<Item>>;
    readonly transformStream: <TIn, EIn, Item extends Result<any, any> = never>(
      source: Stream<TIn, EIn>,
      factory: (reader: StreamReader<TIn, EIn>, scope: StageScope<S, Next, Into>) => AsyncIterable<Item>,
    ) => Stream<ResultOk<Item>, ResultErr<Item>>;
    readonly createFuture: <T>(source: Promise<T> | (() => T | Promise<T>)) => Future<T>;
  }
  & ([Next] extends [never] ? unknown : { readonly next: Next })
  & ([Into] extends [never] ? unknown : { readonly into: Into });
