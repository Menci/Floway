import { copilotFactsFor } from '../../../common/facts.ts';
import { mapChanged } from '../../../common/lib/map-changed.ts';
import {
  normalizeStreamEvent,
  restoreInputItem,
  type StreamItemState,
} from '../../common/lib/responses-item-id-normalize.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

const space = copilotFactsFor<'openaiResponses'>();

export const itemIdMembrane = space.defineStage({
  name: 'copilot.openaiResponses.itemIdMembrane',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'openaiResponses'>>() },
      provides: { payload: required<UpstreamPayload<'openaiResponses'>>() },
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'openaiResponses'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiResponses'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const { payload } = facts;
    const input = mapChanged(payload.input, restoreInputItem);
    const back = await scope.next(input === payload.input ? facts : { ...facts, payload: { ...payload, input } });
    const { outcome } = back;
    if (outcome.kind !== 'stream') return back;

    const stream = scope.wrapStream(outcome.stream, async function* (source, producer) {
      const state: StreamItemState = { items: new Map() };
      for await (const item of producer.read(source)) {
        if (!item.ok) {
          yield item;
          return;
        }
        yield { ok: true, value: normalizeStreamEvent(item.value, state) };
      }
    });
    return { ...back, outcome: { kind: 'stream', stream } };
  },
});
