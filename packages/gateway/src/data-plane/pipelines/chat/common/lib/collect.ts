import type { RenderedHttpError } from '../../../common/index.ts';
import {
  err,
  ok,
  type Result,
  type Scope,
  type Stream,
} from '@floway-dev/pipeline';
import type { OperationStreamError } from '@floway-dev/upstream';

export type CollectStep<TResult, TError = RenderedHttpError> =
  | { readonly kind: 'continue' }
  | { readonly kind: 'done'; readonly value: TResult }
  | { readonly kind: 'error'; readonly error: TError };

export interface StreamCollector<TEvent, TResult, TError = RenderedHttpError> {
  push(event: TEvent): CollectStep<TResult, TError>;
  finish(): { readonly kind: 'done'; readonly value: TResult } | { readonly kind: 'error'; readonly error: TError };
}

// Reads a Stream incrementally, drains remaining frames on error so
// egress metering/performance settle before teardown abort, discards any
// remaining source tail on early terminal completion via `reader.discard()`,
// and lets live stream panics propagate directly as stage panics.
export const collectStream = async <TEvent, TResult, TError = RenderedHttpError>(
  scope: Pick<Scope, 'open'>,
  stream: Stream<TEvent, OperationStreamError>,
  collector: StreamCollector<TEvent, TResult, TError>,
  onStreamError: (error: OperationStreamError) => TError,
): Promise<Result<TResult, TError>> => {
  const reader = scope.open(stream);
  try {
    let collectedError: TError | null = null;
    for await (const item of reader) {
      if (!item.ok) {
        while (!(await reader.next()).done) {
          // Drain past terminal Err to native EOF so egress settles synchronously.
        }
        return err(collectedError ?? onStreamError(item.error));
      }
      if (collectedError !== null) continue;
      const step = collector.push(item.value);
      if (step.kind === 'done') {
        reader.discard();
        return ok(step.value);
      }
      if (step.kind === 'error') {
        collectedError = step.error;
      }
    }
    if (collectedError !== null) return err(collectedError);
    const final = collector.finish();
    return final.kind === 'done'
      ? ok(final.value)
      : err(final.error);
  } catch (error) {
    reader.discard();
    throw error;
  }
};
