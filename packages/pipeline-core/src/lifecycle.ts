export type BackgroundErrorContext =
  | 'discarded-call'
  | 'stream-drain'
  | 'unread-deferred'
  | 'pending-deferred'
  | 'detached-worker';

export interface BackgroundSink {
  readonly submitBackground: (promise: Promise<unknown>, context: BackgroundErrorContext) => void;
}

export interface ProducerLifecycle {
  readonly checkNormalExit: () => void;
  readonly cleanupAbnormalExit: () => void;
}
