export interface AfterDrainRegistry {
  readonly register: (cleanup: () => Promise<void>) => void;
  readonly hasPending: () => boolean;
  readonly runAll: () => Promise<void>;
}

// Tracks request-scoped or connection-scoped async teardowns (such as staged
// inbound offload pack disposal) that must run in LIFO order strictly after
// `HostScope.drainBackground()` finishes draining all detached workers and
// stream producers.
export const createAfterDrainRegistry = (): AfterDrainRegistry => {
  const cleanups: Array<() => Promise<void>> = [];
  return {
    register: cleanup => {
      cleanups.push(cleanup);
    },
    hasPending: () => cleanups.length > 0,
    runAll: async () => {
      for (const cleanup of cleanups.splice(0).reverse()) {
        try {
          await cleanup();
        } catch (error) {
          console.error('[data-plane] after-drain cleanup failed:', error);
        }
      }
    },
  };
};
