import { mapKimiCodeStreamEvents } from '../../speed.ts';
import { ok, type Result, type StageScope, type Stream } from '@floway-dev/pipeline';
import type { UpstreamServices, UpstreamStreamError } from '@floway-dev/upstream';

export const mapStreamResponse = <TEvent, TError>(
  result: Result<Stream<TEvent, UpstreamStreamError>, TError>,
  scope: StageScope<UpstreamServices>,
  mapEvent: (event: TEvent) => TEvent,
): Result<Stream<TEvent, UpstreamStreamError>, TError> =>
  result.ok ? ok(mapKimiCodeStreamEvents(scope, result.value, mapEvent)) : result;
