import { createLogger, defaultLogSink } from './log.ts';
import type { Logger, LogSink } from './log.ts';
import { createHostScope as createCoreHostScope } from '@floway-dev/pipeline-core';
import type { BackgroundErrorSource, HostScope } from '@floway-dev/pipeline-core';

const isVitestEnv = (): boolean => (
  globalThis as { process?: { env?: Record<string, string | undefined> } }
).process?.env?.VITEST === 'true';

const BACKGROUND_ERROR_LABELS: Readonly<Record<BackgroundErrorSource, string>> = {
  'discarded-call': 'discarded pending call',
  'resource-dispose': 'resource background cleanup',
  'unread-future': 'unread future panic',
  'detached-worker': 'detached worker',
};

export interface FlowayHostScopeOptions {
  readonly signal: AbortSignal;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly log?: LogSink | Logger;
  readonly assertions?: boolean;
}

export const createHostScope = (options: FlowayHostScopeOptions): HostScope => {
  const rootLog = typeof options.log === 'function'
    ? createLogger(options.log)
    : options.log ?? createLogger(defaultLogSink);

  return createCoreHostScope({
    signal: options.signal,
    waitUntil: options.waitUntil,
    assertions: options.assertions ?? isVitestEnv(),
    onBackgroundError: (error, source) => {
      rootLog.error(`Background ${BACKGROUND_ERROR_LABELS[source]} failed`, error);
    },
  });
};
