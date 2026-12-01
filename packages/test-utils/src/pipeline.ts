import { createHostScope, optional } from '@floway-dev/pipeline';
import type { FactSpace, HostScope, ManagedStream, OptionalSlot, RootHostScope } from '@floway-dev/pipeline';

export const PIPELINE_CANARY_KEY = '__floway_test_canary__' as const;

export type WithCanaryFacts<Rs> = Rs & { readonly [PIPELINE_CANARY_KEY]: unknown };

let canarySeq = 0;

export const withCanarySpace = <Rq extends object, Rs extends object, S extends object>(
  space: FactSpace<Rq, Rs, S>,
): FactSpace<Rq, WithCanaryFacts<Rs>, S> =>
  space.extend<Record<never, never>, { readonly [PIPELINE_CANARY_KEY]: unknown }>();

export const withCanaryExit = <const M extends object>(
  exit: M,
): M & { readonly [PIPELINE_CANARY_KEY]: OptionalSlot<unknown> } => ({
  ...exit,
  [PIPELINE_CANARY_KEY]: optional<unknown>(),
});

export const withCanaryResponse = <T extends object>(
  response: T,
  canaryValue: unknown = `floway-canary-${++canarySeq}`,
): T & { readonly [PIPELINE_CANARY_KEY]: unknown } => ({
  ...response,
  [PIPELINE_CANARY_KEY]: canaryValue,
});

export const stripCanary = <T extends object>(
  facts: T,
): Omit<T, typeof PIPELINE_CANARY_KEY> => {
  const { [PIPELINE_CANARY_KEY]: _, ...rest } = facts as T & { readonly [PIPELINE_CANARY_KEY]?: unknown };
  return rest as Omit<T, typeof PIPELINE_CANARY_KEY>;
};

export interface TestHostScope {
  readonly host: RootHostScope;
  readonly controller: AbortController;
  readonly background: readonly Promise<unknown>[];
  readonly errors: readonly unknown[];
  readonly settle: () => Promise<void>;
  readonly abort: (reason?: unknown) => void;
}

export const createTestHostScope = (): TestHostScope => {
  const controller = new AbortController();
  const background: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  const host = createHostScope({
    signal: controller.signal,
    waitUntil: work => {
      background.push(work.catch(error => {
        errors.push(error);
      }));
    },
  });
  return {
    host,
    controller,
    background,
    errors,
    settle: async () => {
      for (;;) {
        const snapshot = [...background];
        await Promise.all(snapshot);
        if (background.length === snapshot.length) break;
      }
    },
    abort: reason => {
      controller.abort(reason);
    },
  };
};

export type CollectedStream<T, E> =
  | { readonly ok: true; readonly items: readonly T[] }
  | { readonly ok: false; readonly items: readonly T[]; readonly error: E };

export const collectManagedStream = async <T, E>(
  scope: Pick<HostScope, 'read'>,
  stream: ManagedStream<T, E>,
): Promise<CollectedStream<T, E>> => {
  const items: T[] = [];
  let terminalError: { readonly value: E } | undefined;
  const cursor = scope.read(stream);
  for await (const frame of cursor) {
    if (!frame.ok) {
      terminalError = { value: frame.error };
    } else {
      items.push(frame.value);
    }
  }
  return terminalError === undefined
    ? { ok: true, items }
    : { ok: false, items, error: terminalError.value };
};
