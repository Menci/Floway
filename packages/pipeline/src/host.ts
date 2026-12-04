import { createLogger, defaultLogSink } from './log.ts';
import type { Logger, LogSink } from './log.ts';
import { createHostScope as createCoreHostScope } from '@floway-dev/pipeline-core';
import type { BackgroundErrorContext, RootHostScope } from '@floway-dev/pipeline-core';

const isVitestEnv = (): boolean => (
  globalThis as { process?: { env?: Record<string, string | undefined> } }
).process?.env?.VITEST === 'true';

const BACKGROUND_ERROR_LABELS: Readonly<Record<BackgroundErrorContext, string>> = {
  'discarded-call': 'discarded pending call',
  'stream-drain': 'stream background drain',
  'unread-deferred': 'unread deferred panic',
  'pending-deferred': 'pending deferred',
  'detached-worker': 'detached worker',
};

export interface FlowayHostScopeOptions {
  readonly signal: AbortSignal;
  readonly waitUntil: (promise: Promise<unknown>) => void;
  readonly log?: LogSink | Logger;
  readonly strict?: boolean;
}

export const createHostScope = (options: FlowayHostScopeOptions): RootHostScope => {
  const rootLog = typeof options.log === 'function'
    ? createLogger(options.log)
    : options.log ?? createLogger(defaultLogSink);

  return createCoreHostScope({
    signal: options.signal,
    waitUntil: options.waitUntil,
    strict: options.strict ?? isVitestEnv(),
    onBackgroundError: (error, context) => {
      rootLog.error(`Background ${BACKGROUND_ERROR_LABELS[context]} failed`, error);
    },
  });
};
