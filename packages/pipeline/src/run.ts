import { createLogg } from '@guiiai/logg';

import { entryAssembly } from './compose.ts';
import type { Assembly, Entry } from './compose.ts';
import { Custody, requireResource, resourceOf, resourcesIn } from './custody.ts';
import type { Resource } from './custody.ts';
import { checkEntry, checkExit, checkHandoff, requireKeys } from './declarations.ts';
import type { ParsedHandoff, ParsedIntoEdge, ParsedSide } from './declarations.ts';
import { DeferredResource } from './deferred.ts';
import { freezeFacts, isObject, mergeHandleNodes } from './facts.ts';
import type { HandleTree, HandleTreeNode } from './facts.ts';
import type {
  AbortHandle,
  HostScopeOptions,
  RootHostScope,
  RunCallOptions,
  StageDefinition,
  WorkerScope,
} from './stage.ts';
import { StreamResource } from './stream.ts';
import type { StreamGenerator } from './stream.ts';
import type { Deferred, Facts, Handle, ManagedStream, Read } from './values.ts';

type CallKind = 'continuation' | 'run';

// Tracks whether caller code attached a rejection listener (`typeof onrejected === 'function'`)
// so fulfillment-only `.then(fn)` listeners do not mask panics, while preventing
// premature unhandledRejection events before discard or teardown forwards to waitUntil.
class TrackedPromise<T> extends Promise<T> {
  static override get [Symbol.species](): PromiseConstructor {
    return Promise;
  }

  #onObserveRejection: (() => void) | undefined;

  constructor(
    executor: (resolve: (value: T | PromiseLike<T>) => void, reject: (reason?: unknown) => void) => void,
    onObserveRejection?: () => void,
  ) {
    super(executor);
    this.#onObserveRejection = onObserveRejection;
    super.then(undefined, () => undefined);
  }

  override then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    if (typeof onrejected === 'function') this.#onObserveRejection?.();
    return super.then(onfulfilled, onrejected);
  }
}

interface CallRecord {
  readonly kind: CallKind;
  readonly controller: AbortController;
  readonly declaration: ParsedSide | undefined;
  state: 'pending' | 'fulfilled' | 'rejected';
  discarded: boolean;
  rejectionObserved: boolean;
  forwarded: boolean;
  error: unknown;
  rawOutcome: Promise<void> | undefined;
  facts: Facts | undefined;
  answerResources: Set<Resource> | undefined;
  responseHandles: HandleTree | undefined;
}

interface ExecutionResult {
  readonly facts: Facts;
  readonly responseHandles: HandleTree;
}

interface ContinuationContext {
  readonly assembly: Assembly;
  readonly position: number;
  readonly definition: StageDefinition;
  readonly request: Facts;
  readonly requestHandles: HandleTree;
}

interface ExecutorContext {
  readonly name: string;
  readonly services: object;
  readonly waitUntil: (work: Promise<unknown>) => void;
  readonly signal: AbortSignal;
  readonly log: ReturnType<typeof createLogg>;
  readonly continuation: ContinuationContext | undefined;
}

const requireRunServices = (options: RunCallOptions<object> | undefined): object => {
  if (!options || typeof options !== 'object' || !('services' in options) || !isObject(options.services)) {
    throw new TypeError('Expected explicit { services } for pipeline run');
  }
  return options.services;
};

// Resolves composite handle declarations across caller and target spaces:
// newly provided keys use the receiving space's declarations, consumed keys are
// dropped, and unconsumed pass-through keys preserve their source declarations.
const resolveDirectionHandles = (
  sourceHandles: HandleTree,
  receivingHandles: HandleTree,
  handoff: ParsedHandoff,
  where: string,
): HandleTree => {
  if (sourceHandles === receivingHandles || sourceHandles.size === 0) return receivingHandles;
  const resolved = new Map<string, HandleTreeNode>(receivingHandles);
  for (const [key, node] of sourceHandles) {
    if (handoff.consumes.has(key) || handoff.provides.has(key)) continue;
    const existing = resolved.get(key);
    resolved.set(key, existing === undefined ? node : mergeHandleNodes(existing, node, `${where}["${key}"]`));
  }
  return resolved;
};

const clearCallRecord = (record: CallRecord): void => {
  record.rawOutcome = undefined;
  record.error = undefined;
  record.facts = undefined;
  record.answerResources = undefined;
  record.responseHandles = undefined;
};

class CallOwner {
  readonly #callsByPromise = new WeakMap<Promise<unknown>, CallRecord>();
  readonly #activeCalls = new Set<CallRecord>();
  #active = true;

  constructor(
    readonly label: string,
    readonly parentSignal: AbortSignal,
    readonly waitUntil: (work: Promise<unknown>) => void,
    readonly custody: Custody,
  ) {}

  get active(): boolean { return this.#active; }
  get activeCalls(): ReadonlySet<CallRecord> { return this.#activeCalls; }

  requireActive(): void {
    if (!this.#active) throw new Error(`${this.label} has exited`);
  }

  read = ((handle: Handle) => {
    this.requireActive();
    const resource = requireResource(handle);
    if (resource instanceof StreamResource) {
      return resource.read(this.custody, () => {
        this.requireActive();
        if (resource.heldBy(this.custody)) this.custody.discard(resource, this.waitUntil);
      });
    }
    if (resource instanceof DeferredResource) return resource.read(this.custody);
    throw new TypeError('Expected a pipeline stream or deferred handle');
  }) as Read;

  abort = (promise: Promise<unknown>, reason?: unknown): AbortHandle => {
    this.requireActive();
    const record = isObject(promise) ? this.#callsByPromise.get(promise) : undefined;
    if (!record) throw new TypeError('Expected the original promise of a child call from this scope');
    if (!record.controller.signal.aborted) record.controller.abort(reason);
    return Object.freeze({
      discard: (): void => { this.#discardCall(record); },
    });
  };

  discard = (target: Handle | Promise<unknown>): void => {
    this.requireActive();
    if (isObject(target)) {
      const resource = resourceOf(target);
      if (resource) {
        this.custody.discard(resource, this.waitUntil);
        return;
      }
      const record = this.#callsByPromise.get(target as Promise<unknown>);
      if (record) {
        this.#discardCall(record);
        return;
      }
    }
    throw new TypeError('Expected a pipeline handle or the original promise of a child call from this scope');
  };

  startRun = <I, O, RS extends object>(
    entry: Entry<I, O, RS>,
    facts: NoInfer<I>,
    options: RunCallOptions<NoInfer<RS>>,
  ): Promise<O> => {
    this.requireActive();
    const services = requireRunServices(options);
    const assembly = entryAssembly(entry);
    return this.startCall(assembly, 0, facts as Facts, services, 'run', assembly.handles.request) as Promise<O>;
  };

  startCall(
    assembly: Assembly,
    position: number,
    facts: Facts,
    services: object,
    kind: CallKind,
    requestHandles: HandleTree,
    continuation?: ParsedIntoEdge,
    stageRequest?: Facts,
  ): Promise<Facts> {
    this.requireActive();
    const where = kind === 'run' ? `Pipeline "${assembly.name}" entry` : `${this.label} child`;
    freezeFacts(facts, kind === 'run' ? where : `${where} request`, requestHandles);
    if (kind === 'run') {
      checkEntry(facts, assembly.entry, where);
    } else {
      checkHandoff(stageRequest!, facts, continuation!.request, `${where} request`);
      if (position === 0) requireKeys(facts, assembly.entry, `Pipeline "${assembly.name}" entry`);
    }

    const incoming = new Custody();
    const inputResources = resourcesIn(facts, requestHandles);
    this.custody.transfer(inputResources, incoming);

    const controller = new AbortController();
    const signal = AbortSignal.any([this.parentSignal, controller.signal]);
    const returned = new Custody();
    const record: CallRecord = {
      kind,
      controller,
      declaration: continuation?.response,
      state: 'pending',
      discarded: false,
      rejectionObserved: false,
      forwarded: false,
      error: undefined,
      rawOutcome: undefined,
      facts: undefined,
      answerResources: undefined,
      responseHandles: undefined,
    };

    const rawOutcome = execute({
      services,
      waitUntil: this.waitUntil,
      signal,
      assembly,
      position,
      request: facts,
      requestHandles,
    }, incoming, returned).then(({ facts: result, responseHandles }) => {
      record.state = 'fulfilled';
      record.rawOutcome = undefined;
      try {
        if (record.discarded || !this.#active) {
          returned.discardHeld(this.waitUntil);
          return result;
        }
        if (continuation) requireKeys(result, continuation.response.needs, `${where} response`);
        const outputResources = resourcesIn(result, responseHandles);
        returned.transfer(outputResources, this.custody);
        record.facts = result;
        record.answerResources = outputResources;
        record.responseHandles = responseHandles;
        return result;
      } catch (error) {
        returned.discardHeld(this.waitUntil, true);
        record.state = 'rejected';
        record.error = error;
        throw error;
      }
    }, (error: unknown) => {
      record.state = 'rejected';
      record.rawOutcome = undefined;
      record.error = error;
      throw error;
    });
    const settled = rawOutcome.then(() => undefined);
    void settled.catch(() => undefined);
    record.rawOutcome = settled;

    const outcome = new TrackedPromise<Facts>((resolve, reject) => {
      rawOutcome.then(resolve, reject);
    }, () => {
      record.rejectionObserved = true;
    });

    this.#activeCalls.add(record);
    this.#callsByPromise.set(outcome, record);
    return outcome;
  }

  close(hasThrown = false, thrown?: unknown): number {
    if (!this.#active) return 0;
    this.#active = false;
    const undiscardedCount = this.#activeCalls.size;
    let firstError: unknown = undefined;
    let hasError = false;
    for (const record of this.#activeCalls) {
      if (!record.discarded) {
        record.discarded = true;
        try {
          this.#forwardUnobservedFailure(record, hasThrown, thrown);
        } catch (error) {
          if (!hasError) {
            hasError = true;
            firstError = error;
          }
        }
      }
      clearCallRecord(record);
    }
    this.#activeCalls.clear();
    if (hasError && !hasThrown) throw firstError;
    return undiscardedCount;
  }

  teardown(normal: boolean, hasThrown = false, thrown?: unknown): { readonly undiscardedCalls: number; readonly leakedHandles: number } {
    if (!this.#active) return { undiscardedCalls: 0, leakedHandles: 0 };
    if (normal) {
      try {
        this.custody.drainAutoDrainable(this.waitUntil);
      } catch (error) {
        this.close(true, error);
        this.custody.discardHeld(this.waitUntil, true);
        throw error;
      }
      let undiscardedCalls: number;
      try {
        undiscardedCalls = this.close();
      } catch (error) {
        this.custody.discardHeld(this.waitUntil, true);
        throw error;
      }
      const leakedHandles = this.custody.size;
      this.custody.discardHeld(this.waitUntil);
      return { undiscardedCalls, leakedHandles };
    }
    this.close(hasThrown, thrown);
    this.custody.discardHeld(this.waitUntil, hasThrown);
    return { undiscardedCalls: 0, leakedHandles: 0 };
  }

  #discardCall(record: CallRecord): void {
    this.requireActive();
    if (record.discarded) return;
    record.discarded = true;
    this.#activeCalls.delete(record);
    if (record.state === 'pending' || record.state === 'rejected') {
      this.#forwardUnobservedFailure(record, false, undefined);
      clearCallRecord(record);
      return;
    }
    const resources = record.answerResources;
    clearCallRecord(record);
    if (resources) this.custody.discardResources(resources, this.waitUntil);
  }

  #forwardUnobservedFailure(record: CallRecord, hasThrown: boolean, thrown: unknown): void {
    if (record.forwarded) return;
    if (record.state === 'pending') {
      record.forwarded = true;
      if (record.rawOutcome) this.waitUntil(record.rawOutcome);
    } else if (record.state === 'rejected' && !record.rejectionObserved) {
      if (hasThrown && Object.is(thrown, record.error)) return;
      record.forwarded = true;
      const rejected = Promise.reject(record.error);
      try {
        this.waitUntil(rejected);
      } catch (error) {
        void rejected.catch(() => undefined);
        throw error;
      }
    }
  }
}

type Factory<T> = (scope: never) => T;

class Executor {
  readonly #owner: CallOwner;

  constructor(readonly context: ExecutorContext, readonly custody = new Custody()) {
    this.#owner = new CallOwner(
      `Stage "${context.name}" scope`,
      context.signal,
      context.waitUntil,
      custody,
    );
  }

  scope() {
    const { context } = this;
    const workerScope: WorkerScope<object> = Object.freeze({ log: context.log, services: context.services });
    const base = {
      ...workerScope,
      signal: context.signal,
      read: this.#owner.read,
      discard: this.#owner.discard,
      abort: this.#owner.abort,
      run: this.#owner.startRun,
      createStream: (factory: Factory<StreamGenerator>) => this.#createStream(factory),
      wrapStream: (inner: ManagedStream<unknown, unknown>, factory: (inner: ManagedStream<unknown, unknown>, scope: never) => StreamGenerator) => {
        this.#owner.requireActive();
        const resource = requireResource(inner);
        if (!(resource instanceof StreamResource)) throw new TypeError('Expected a pipeline stream handle');
        return this.#createStream(scope => factory(inner, scope), resource);
      },
      createDeferred: (factory: Factory<Promise<unknown>>) => this.#createDeferred(factory),
      wrapDeferred: (inner: Deferred<unknown>, factory: (inner: Deferred<unknown>, scope: never) => Promise<unknown>) => {
        this.#owner.requireActive();
        const resource = requireResource(inner);
        if (!(resource instanceof DeferredResource)) throw new TypeError('Expected a pipeline deferred handle');
        return this.#createDeferred(scope => factory(inner, scope), resource);
      },
      detach: (worker: (scope: WorkerScope<object>) => Promise<unknown>): void => {
        this.#owner.requireActive();
        if (typeof worker !== 'function') {
          throw new TypeError('A pipeline detach worker must be a function');
        }
        context.waitUntil(Promise.resolve().then(() => worker(workerScope)));
      },
    };
    const continuation = context.continuation;
    if (!continuation) return Object.freeze(base);

    const { assembly, position, definition, request, requestHandles } = continuation;
    const { through, into } = definition;
    if (through) {
      const nextHandles = resolveDirectionHandles(
        requestHandles,
        assembly.handles.request,
        through.request,
        `Stage "${context.name}" child request`,
      );
      return Object.freeze({
        ...base,
        next: (facts: Facts) => this.#owner.startCall(
          assembly,
          position + 1,
          facts,
          context.services,
          'continuation',
          nextHandles,
          through,
          request,
        ),
      });
    }
    if (into) {
      const map = Object.create(null) as Record<string, (facts: Facts) => Promise<Facts>>;
      for (const [key, target] of assembly.targets) {
        const edgeHandles = resolveDirectionHandles(
          requestHandles,
          target.assembly.handles.request,
          target.declaration.request,
          `Stage "${context.name}" into "${key}" request`,
        );
        map[key] = (facts: Facts) => this.#owner.startCall(
          target.assembly,
          0,
          facts,
          context.services,
          'continuation',
          edgeHandles,
          target.declaration,
          request,
        );
      }
      return Object.freeze({ ...base, into: Object.freeze(map) });
    }
    return Object.freeze(base);
  }

  answer(facts: Facts, holder: Custody, assembly: Assembly, position: number, definition: StageDefinition): HandleTree {
    const where = `Stage "${definition.name}" response`;

    let pendingCount = 0;
    let rejectedCount = 0;
    let runCount = 0;
    const continuations: CallRecord[] = [];
    for (const record of this.#owner.activeCalls) {
      if (record.state === 'pending') pendingCount += 1;
      else if (record.state === 'rejected') rejectedCount += 1;
      else if (record.kind === 'run') runCount += 1;
      else continuations.push(record);
    }
    if (pendingCount > 0) {
      throw new Error(`Stage "${definition.name}" returned with ${pendingCount} undiscarded pending child call(s)`);
    }
    if (rejectedCount > 0) {
      throw new Error(`Stage "${definition.name}" returned with ${rejectedCount} undiscarded rejected child call(s)`);
    }
    if (runCount > 0) {
      throw new Error(`Stage "${definition.name}" returned with ${runCount} undiscarded sub-request run(s)`);
    }
    if (continuations.length > 1) {
      throw new Error(`Stage "${definition.name}" returned with ${continuations.length} undiscarded continuation(s)`);
    }

    const sole = continuations[0];
    const responseHandles = sole
      ? resolveDirectionHandles(sole.responseHandles!, assembly.handles.response, sole.declaration!, where)
      : assembly.handles.response;

    freezeFacts(facts, where, responseHandles);

    if (sole) {
      checkHandoff(sole.facts!, facts, sole.declaration!, where);
    } else {
      if (!definition.answer) {
        throw new TypeError(`${where} does not match an in-place return or an answered continuation`);
      }
      checkExit(facts, definition.answer, where);
    }
    if (position === 0) {
      checkExit(facts, assembly.exit, `Pipeline "${assembly.name}" exit`);
    }

    const resources = resourcesIn(facts, responseHandles);
    this.custody.checkTransfer(resources);
    const leaked = this.custody.unfulfilledCount(resources);
    if (leaked > 0) this.#leakHandles(leaked);

    // Drain auto-drainable streams before closing #owner so an error from
    // waitUntil still triggers error teardown to drain remaining live handles.
    this.custody.drainAutoDrainable(this.context.waitUntil, resources);
    this.#owner.close();
    this.custody.transfer(resources, holder);
    return responseHandles;
  }

  exit = (normal: boolean, thrown?: unknown): void => {
    const { undiscardedCalls, leakedHandles } = this.#owner.teardown(normal, !normal, thrown);
    if (!normal) return;
    if (undiscardedCalls > 0) {
      throw new Error(`Stage "${this.context.name}" producer exited with ${undiscardedCalls} undiscarded child call(s)`);
    }
    if (leakedHandles > 0) this.#leakHandles(leakedHandles);
  };

  #leakHandles(outstanding: number): never {
    throw new Error(`Stage "${this.context.name}" leaked ${outstanding} stream or deferred handle(s)`);
  }

  #prepare<T>(factory: Factory<T>, inner?: Resource): { producer: Executor; output: T } {
    this.#owner.requireActive();
    const { context } = this;
    const producer = new Executor(context);
    if (inner) this.custody.transfer(new Set([inner]), producer.custody);
    try {
      return { producer, output: factory(producer.scope() as never) };
    } catch (error) {
      producer.exit(false, error);
      throw error;
    }
  }

  #createStream(factory: Factory<StreamGenerator>, inner?: Resource): ManagedStream<unknown, unknown> {
    const { producer, output } = this.#prepare(factory, inner);
    try {
      return new StreamResource(this.custody, {
        generator: output,
        exit: producer.exit,
      }).handle;
    } catch (error) {
      producer.exit(false, error);
      throw error;
    }
  }

  #createDeferred(factory: Factory<Promise<unknown>>, inner?: Resource): Deferred<unknown> {
    const { producer, output } = this.#prepare(factory, inner);
    try {
      return new DeferredResource(this.custody, output, producer.exit).handle;
    } catch (error) {
      producer.exit(false, error);
      throw error;
    }
  }
}

interface ExecuteStageArgs {
  readonly services: object;
  readonly waitUntil: (work: Promise<unknown>) => void;
  readonly signal: AbortSignal;
  readonly assembly: Assembly;
  readonly position: number;
  readonly request: Facts;
  readonly requestHandles: HandleTree;
}

const execute = async (args: ExecuteStageArgs, incoming: Custody, holder: Custody): Promise<ExecutionResult> => {
  const { assembly, position, request, requestHandles } = args;
  const definition = assembly.stages[position]!;
  const log = createLogg(definition.name).useGlobalConfig();
  // Return-only stages omit continuation context so producers receive strict
  // ProducerScope and do not retain request facts across stream/deferred lifetimes.
  const continuation: ContinuationContext | undefined = definition.through || definition.into
    ? { assembly, position, definition, request, requestHandles }
    : undefined;
  const executor = new Executor({
    name: definition.name,
    services: args.services,
    waitUntil: args.waitUntil,
    signal: args.signal,
    log,
    continuation,
  }, incoming);
  try {
    requireKeys(request, definition.requestNeeds, `Stage "${definition.name}" request`);
    const facts = await definition.execute(request, executor.scope() as never);
    const responseHandles = executor.answer(facts, holder, assembly, position, definition);
    return { facts, responseHandles };
  } catch (error) {
    executor.exit(false, error);
    throw error;
  }
};

export const createHostScope = (options: HostScopeOptions): RootHostScope => {
  if (!options || typeof options !== 'object') {
    throw new TypeError('createHostScope requires { signal, waitUntil }');
  }
  if (!(options.signal instanceof AbortSignal)) {
    throw new TypeError('createHostScope requires an AbortSignal');
  }
  if (typeof options.waitUntil !== 'function') {
    throw new TypeError('createHostScope requires a waitUntil function');
  }
  const custody = new Custody();
  const owner = new CallOwner('HostScope', options.signal, options.waitUntil, custody);
  return Object.freeze({
    signal: options.signal,
    read: owner.read,
    discard: owner.discard,
    abort: owner.abort,
    run: owner.startRun,
    close(): void {
      if (!owner.active) return;
      const { undiscardedCalls, leakedHandles } = owner.teardown(true);
      if (undiscardedCalls > 0 || leakedHandles > 0) {
        const parts: string[] = [];
        if (undiscardedCalls > 0) parts.push(`${undiscardedCalls} undiscarded run(s)`);
        if (leakedHandles > 0) parts.push(`${leakedHandles} leaked handle(s)`);
        throw new Error(`HostScope closed with ${parts.join(' and ')}`);
      }
    },
  });
};
