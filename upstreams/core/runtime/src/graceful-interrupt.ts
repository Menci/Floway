// Protocol-agnostic out-of-band graceful-interrupt control for a single turn.
// Exposed on `UpstreamServices.gracefulInterrupt` when the inbound transport
// supports graceful interruption (e.g. OpenAI Responses WebSocket ingress) and
// omitted on HTTP ingress and `subRequestServices()`.

export interface GracefulInterruptCallbacks {
  /** Upstream acknowledged the interrupt and is draining cleanly toward a terminal event. */
  readonly onAccepted: () => void;
  /** Upstream rejected or failed to accept the interrupt; escalate to hard cancellation immediately. */
  readonly onRejected: () => void;
}

export type GracefulInterruptHandler = (callbacks: GracefulInterruptCallbacks) => void;

export interface GracefulInterruptControl {
  /**
   * Register the active producer's graceful-interrupt handler for the current
   * turn. Returns an idempotent unregister callback for terminal/teardown paths.
   */
  readonly register: (handler: GracefulInterruptHandler) => () => void;
}

export interface GracefulInterruptController {
  readonly control: GracefulInterruptControl;
  /**
   * Trigger graceful interruption on the currently registered producer, if any.
   * Returns `true` when an active producer claimed the interrupt; `false` when
   * no producer supports graceful interruption right now so the caller can
   * escalate to hard `scope.cancel()` immediately.
   */
  readonly trigger: (callbacks: GracefulInterruptCallbacks) => boolean;
}

export const createGracefulInterruptController = (): GracefulInterruptController => {
  let activeHandler: GracefulInterruptHandler | null = null;
  let triggered = false;

  const register = (handler: GracefulInterruptHandler): (() => void) => {
    activeHandler = handler;
    return () => {
      if (activeHandler === handler) {
        activeHandler = null;
      }
    };
  };

  const trigger = (callbacks: GracefulInterruptCallbacks): boolean => {
    if (triggered || activeHandler === null) return false;
    triggered = true;
    const handler = activeHandler;
    activeHandler = null;
    handler(callbacks);
    return true;
  };

  return {
    control: { register },
    trigger,
  };
};
