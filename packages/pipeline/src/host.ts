import { defaultLogSink, redactLogSink } from './log.ts';
import { createHostScope as createCoreHostScope } from '@floway-dev/pipeline-core';
import type {
  BackgroundErrorSource,
  HostScope,
  HostScopeOptions as CoreHostScopeOptions,
} from '@floway-dev/pipeline-core';

const isVitestEnv = (): boolean => (
  globalThis as { process?: { env?: Record<string, string | undefined> } }
).process?.env?.VITEST === 'true';

const BACKGROUND_ERROR_LABELS: Readonly<Record<BackgroundErrorSource, string>> = {
  'cancelled-call': 'cancelled pending call',
  'resource-dispose': 'resource background cleanup',
  'detached-worker': 'detached worker',
};

// `assertions` is auto-enabled solely under Vitest and never exposed to
// production callers, keeping production runs free of deep-freeze and
// graph-verification overhead while failing fast in tests.
export type HostScopeOptions = Omit<CoreHostScopeOptions, 'assertions' | 'onBackgroundError'>;

export const createHostScope = (options: HostScopeOptions): HostScope => {
  const sink = redactLogSink(options.onLog ?? defaultLogSink);
  return createCoreHostScope({
    signal: options.signal,
    waitUntil: options.waitUntil,
    assertions: isVitestEnv(),
    onLog: sink,
    onBackgroundError: (error, source) => {
      sink({
        level: 'error',
        stage: 'pipeline:host',
        message: `Background ${BACKGROUND_ERROR_LABELS[source]} failed`,
        error,
      });
    },
  });
};
