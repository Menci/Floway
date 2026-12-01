import { copilotFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamPayload } from '@floway-dev/upstream';

type ResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

const stripServiceTier = <Payload extends { service_tier?: unknown }>(payload: Payload): Payload => {
  if (!('service_tier' in payload)) return payload;
  const next: Payload = { ...payload };
  delete next.service_tier;
  return next;
};

// Copilot selects the fast variant by its model id and rejects service_tier on the body.
// https://github.com/openai/codex/issues/32191
export const createResponsesStripServiceTier = <Op extends ResponsesOp>(name: string) =>
  copilotFactsFor<Op>().defineStage({
    name,
    through: {
      request: {
        needs: { payload: required<UpstreamPayload<Op>>() },
        provides: { payload: required<UpstreamPayload<Op>>() },
        consumes: [],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    async execute(facts, scope) {
      const updated = stripServiceTier(facts.payload);
      return await scope.next(updated === facts.payload ? facts : { ...facts, payload: updated });
    },
  });
