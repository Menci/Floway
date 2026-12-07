import { defaultLogSink, redactLogSink } from './log.ts';
import type { LogSink } from './log.ts';
import { createHostScope as createCoreHostScope } from '@floway-dev/pipeline-core';
import type { BackgroundErrorSource, HostScope } from '@floway-dev/pipeline-core';

const isVitestEnv = (): boolean => (
  globalThis as { process?: { env?: Record<string, string | undefined> } }
).process?.env?.VITEST === 'true';

const BACKGROUND_ERROR_LABELS: Readonly<Record<BackgroundErrorSource, string>> = {
  'cancelled-call': 'cancelled pending call',
  'resource-dispose': 'resource background cleanup',
  'detached-worker': 'detached worker',
};

export interface FlowayHostScopeOptions {
  readonly signal: AbortSignal;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly onLog?: LogSink;
  readonly assertions?: boolean;
}

export const createHostScope = (options: FlowayHostScopeOptions): HostScope => {
  const sink = redactLogSink(options.onLog ?? defaultLogSink);
  return createCoreHostScope({
    signal: options.signal,
    waitUntil: options.waitUntil,
    assertions: options.assertions ?? isVitestEnv(),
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
