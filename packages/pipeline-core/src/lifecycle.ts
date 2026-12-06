export type BackgroundErrorSource =
  | 'discarded-call'
  | 'stream-drain'
  | 'unread-future'
  | 'detached-worker';

export interface BackgroundSink {
  readonly submitBackground: (promise: Promise<unknown>, source: BackgroundErrorSource) => void;
}

export interface ProducerLifecycle {
  readonly checkNormalExit: () => void;
  readonly cleanupAbnormalExit: () => void;
}
