import { deepFreeze } from '../assertions.ts';
import { anchorManagedDeferred, getDeferredInternal } from '../handles/deferred.ts';
import type { DeferredOwner, DeferredSink } from '../handles/deferred.ts';
import { discardManagedStream, getStreamInternal, isManagedStream } from '../handles/stream.ts';
import type { StreamInternal, StreamOwner } from '../handles/stream.ts';
import type { BackgroundSink } from '../lifecycle.ts';
import { required } from '../spec.ts';
import type { ExtractorMap, NormalizedSpec, RawExtractor } from '../spec.ts';

export type CallKind = 'through' | 'into' | 'run';

export interface CallRecord {
  readonly kind: CallKind;
  readonly resProvides: NormalizedSpec | null;
  readonly resConsumes: readonly string[] | null;
  readonly deferredSink: DeferredSink;
  state: 'pending' | 'fulfilled' | 'rejected';
  discarded: boolean;
  // Populated only in strict mode for open-set continuation verification.
  testAnswer: Record<string, unknown> | null;
  answerExtractors: ExtractorMap | null;
  transferredStreams: Set<StreamInternal> | null;
  discardResolve: (() => void) | null;
  discardReject: ((reason: unknown) => void) | null;
}

export interface ScopeState extends StreamOwner, DeferredOwner {
  readonly strict: boolean;
  readonly signal: AbortSignal;
  readonly activeCalls: Map<Promise<unknown>, CallRecord>;
  readonly callControllers: WeakMap<Promise<unknown>, AbortController>;
  closed: boolean;
}

export interface DiscoveredHandles {
  readonly streams: Set<StreamInternal>;
  readonly rawObjects: Set<object>;
}

const EMPTY_DISCOVERED_HANDLES: DiscoveredHandles = { streams: new Set(), rawObjects: new Set() };

const assertStrictValue = (value: unknown): void => {
  deepFreeze(value, isManagedStream);
};

export const createScopeState = (
  strict: boolean,
  signal: AbortSignal,
  background: BackgroundSink,
  deferredSink: DeferredSink | null,
): ScopeState => ({
  strict,
  assertValue: strict ? assertStrictValue : null,
  signal,
  ownedStreams: new Set(),
  createdDeferreds: new Set(),
  deferredSink,
  background,
  activeCalls: new Map(),
  callControllers: new WeakMap(),
  closed: false,
});

export const assertScopeOpen = (state: ScopeState, op: string): void => {
  if (state.closed) throw new Error(`Cannot call ${op} on an exited or closed scope`);
};

const classifyHandle = (candidate: unknown, out: DiscoveredHandles): boolean => {
  const stream = getStreamInternal(candidate);
  if (stream !== undefined) {
    out.streams.add(stream);
    out.rawObjects.add(candidate as object);
    return true;
  }
  return getDeferredInternal(candidate) !== undefined;
};

const discoverHandles = (facts: Record<string, unknown>, extractors: ExtractorMap): DiscoveredHandles => {
  const out: DiscoveredHandles = { streams: new Set(), rawObjects: new Set() };
  for (const key of Object.keys(facts)) {
    const value = facts[key];
    if (value === null || value === undefined || classifyHandle(value, out)) continue;

    const extracted = extractors.get(key)?.(value);
    if (extracted === null || extracted === undefined) continue;
    for (const item of Array.isArray(extracted) ? extracted : [extracted]) {
      if (item !== null && item !== undefined && !classifyHandle(item, out)) {
        throw new Error(`HandleExtractor for key "${key}" returned a non-handle value`);
      }
    }
  }
  return out;
};

export const mergeExtractors = (
  active: ExtractorMap,
  writeExtractors: ExtractorMap,
  consumes: readonly string[],
  provides: NormalizedSpec,
  entrySpec?: NormalizedSpec,
): ExtractorMap => {
  if (active === writeExtractors) return active;

  let next: Map<string, RawExtractor> | null = null;
  const mutable = (): Map<string, RawExtractor> => (next ??= new Map(active));

  for (const key of consumes) {
    if (active.has(key) && !provides.has(key)) mutable().delete(key);
  }
  for (const [key, presence] of provides) {
    const replacement = writeExtractors.get(key);
    if (replacement !== undefined) {
      if (active.get(key) !== replacement) mutable().set(key, replacement);
    } else if ((presence === required || consumes.includes(key)) && active.has(key)) {
      mutable().delete(key);
    }
  }
  if (entrySpec !== undefined) {
    for (const key of entrySpec.keys()) {
      const targetFn = writeExtractors.get(key);
      if (targetFn !== undefined && active.get(key) !== targetFn) mutable().set(key, targetFn);
    }
  }
  return next ?? active;
};

export const prepareOutboundFacts = (owner: ScopeState, facts: Record<string, unknown>, extractors: ExtractorMap): DiscoveredHandles => {
  const discovered = !owner.strict && owner.ownedStreams.size === 0
    ? EMPTY_DISCOVERED_HANDLES
    : discoverHandles(facts, extractors);

  for (const stream of discovered.streams) {
    if (stream.owner !== owner) throw new Error('Cannot transfer ManagedStream: holder does not hold custody');
    if (stream.state !== 'unopened') {
      throw new Error(`Cannot transfer ManagedStream in "${stream.state}" state: only unopened streams may transfer`);
    }
  }
  if (owner.strict) deepFreeze(facts, isManagedStream, discovered.rawObjects);
  return discovered;
};

export const discardStreams = (owner: ScopeState, streams: Iterable<StreamInternal>): void => {
  for (const stream of streams) discardManagedStream(owner, stream, false);
};

export const discardCallRecord = (owner: ScopeState, promise: Promise<unknown>, record: CallRecord): void => {
  owner.activeCalls.delete(promise);
  record.discarded = true;
  record.testAnswer = null;
  record.answerExtractors = null;

  if (record.state === 'pending') {
    promise.then(undefined, () => {});
    const discardPromise = new Promise<void>((resolve, reject) => {
      record.discardResolve = resolve;
      record.discardReject = reject;
    });
    owner.background.submitBackground(discardPromise, 'discarded-call');
    return;
  }

  if (record.state === 'fulfilled') {
    if (record.transferredStreams !== null) {
      discardStreams(owner, record.transferredStreams);
      record.transferredStreams = null;
    }
    // A fulfilled `scope.run()` inside a stage or producer may have handed a
    // Deferred to its caller; transfer custody upward so reading it later does
    // not double-report an unread panic.
    if (record.kind === 'run' && owner.deferredSink !== null) {
      record.deferredSink.transferTo(owner.deferredSink);
    } else {
      record.deferredSink.anchorAll();
    }
  }
};

export const cleanupScopeAbnormalExit = (state: ScopeState): void => {
  state.closed = true;
  discardStreams(state, [...state.ownedStreams]);
  for (const [promise, record] of [...state.activeCalls.entries()]) discardCallRecord(state, promise, record);
  for (const deferred of state.createdDeferreds) anchorManagedDeferred(deferred);
  state.createdDeferreds.clear();
};

export const checkProducerNormalExit = (state: ScopeState): void => {
  state.closed = true;
  if (state.activeCalls.size > 0) {
    throw new Error(`Producer exited with ${state.activeCalls.size} undiscarded child call(s)`);
  }
  for (const stream of [...state.ownedStreams]) {
    if (stream.state === 'unopened' || stream.state === 'opened') {
      throw new Error('Producer exited with unfulfilled stream custody');
    }
    if (stream.state === 'err-delivered') discardManagedStream(state, stream, false);
  }
  const activeSink = state.deferredSink?.resolve() ?? null;
  if (activeSink === null || activeSink.anchored) {
    for (const deferred of state.createdDeferreds) anchorManagedDeferred(deferred);
  }
  state.createdDeferreds.clear();
};
