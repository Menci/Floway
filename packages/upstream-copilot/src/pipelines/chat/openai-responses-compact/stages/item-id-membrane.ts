import { copilotFactsFor } from '../../../common/facts.ts';
import { mapChanged } from '../../../common/lib/map-changed.ts';
import {
  normalizeCompactionResult,
  restoreInputItem,
} from '../../common/lib/responses-item-id-normalize.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

const space = copilotFactsFor<'openaiResponsesCompact'>();

export const itemIdMembrane = space.defineStage({
  name: 'copilot.openaiResponsesCompact.itemIdMembrane',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'openaiResponsesCompact'>>() },
      provides: { payload: required<UpstreamPayload<'openaiResponsesCompact'>>() },
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const { payload } = facts;
    const input = mapChanged(payload.input, restoreInputItem);
    const back = await scope.next(input === payload.input ? facts : { ...facts, payload: { ...payload, input } });
    const { outcome } = back;
    return outcome.kind === 'result'
      ? { ...back, outcome: { ...outcome, result: normalizeCompactionResult(outcome.result) } }
      : back;
  },
});
