import type {
  HostScope,
  ManagedStream,
} from '@floway-dev/pipeline';
import type {
  ProtocolError,
  UpstreamErrorOutcome,
  UpstreamResultOutcome,
  UpstreamStreamError,
} from '@floway-dev/upstream';

export type CollectStep<TResult> =
  | { readonly kind: 'continue' }
  | { readonly kind: 'done'; readonly value: TResult }
  | { readonly kind: 'error'; readonly error: ProtocolError };

export interface StreamCollector<TEvent, TResult> {
  push(event: TEvent): CollectStep<TResult>;
  finish(): { readonly kind: 'done'; readonly value: TResult } | { readonly kind: 'error'; readonly error: ProtocolError };
}

// Reads a ManagedStream incrementally, drains remaining frames on error so
// egress metering/performance settle before teardown abort, discards any
// remaining source tail on early terminal completion via `cursor.discard()`,
// and lets live stream panics propagate directly as stage panics.
export const collectManagedStream = async <TEvent, TResult>(
  scope: Pick<HostScope, 'read'>,
  stream: ManagedStream<TEvent, UpstreamStreamError>,
  collector: StreamCollector<TEvent, TResult>,
  onStreamError: (error: UpstreamStreamError) => ProtocolError,
): Promise<UpstreamResultOutcome<TResult> | UpstreamErrorOutcome> => {
  const cursor = scope.read(stream);
  try {
    let errorOutcome: UpstreamErrorOutcome | null = null;
    for await (const item of cursor) {
      if (!item.ok) {
        while (!(await cursor.next()).done) {
          // Drain past terminal Err to native EOF so egress settles synchronously.
        }
        return errorOutcome ?? { kind: 'error', error: onStreamError(item.error) };
      }
      if (errorOutcome !== null) continue;
      const step = collector.push(item.value);
      if (step.kind === 'done') {
        cursor.discard();
        return { kind: 'result', value: step.value };
      }
      if (step.kind === 'error') {
        errorOutcome = { kind: 'error', error: step.error };
      }
    }
    if (errorOutcome !== null) return errorOutcome;
    const final = collector.finish();
    return final.kind === 'done'
      ? { kind: 'result', value: final.value }
      : { kind: 'error', error: final.error };
  } catch (error) {
    cursor.discard();
    throw error;
  }
};
