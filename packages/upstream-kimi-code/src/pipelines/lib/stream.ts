import { mapKimiCodeStreamEvents } from '../../speed.ts';
import type { Result, StageScope, Stream } from '@floway-dev/pipeline';
import {
  upstreamOk,
  withUsageModelKey,
  type UpstreamError,
  type UpstreamOk,
  type UpstreamServices,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

export const finalizeStreamResponse = <TEvent>(
  result: Result<UpstreamOk<Stream<TEvent, UpstreamStreamError>>, UpstreamError>,
  scope: StageScope<UpstreamServices>,
  usageModelKey: string | undefined,
  mapEvent?: (event: TEvent) => TEvent,
): Result<UpstreamOk<Stream<TEvent, UpstreamStreamError>>, UpstreamError> => {
  if (!result.ok) return result;
  if (mapEvent !== undefined) {
    return upstreamOk(
      result.value.head,
      mapKimiCodeStreamEvents(scope, result.value.value, mapEvent),
      usageModelKey,
    );
  }
  return usageModelKey !== undefined ? withUsageModelKey(result, usageModelKey) : result;
};
