export type BackgroundErrorSource =
  | 'cancelled-call'
  | 'resource-dispose'
  | 'detached-worker';

export interface BackgroundSink {
  readonly submitBackground: (promise: Promise<unknown>, source: BackgroundErrorSource) => void;
}
