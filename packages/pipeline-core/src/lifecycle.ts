export type BackgroundErrorSource =
  | 'discarded-call'
  | 'resource-dispose'
  | 'unread-future'
  | 'detached-worker';

export interface BackgroundSink {
  readonly submitBackground: (promise: Promise<unknown>, source: BackgroundErrorSource) => void;
}
