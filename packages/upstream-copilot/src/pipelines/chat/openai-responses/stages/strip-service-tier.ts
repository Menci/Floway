import { defineCopilotOpFacts, type CopilotOpRequestFacts } from '../../../dispatch.ts';
import { required, type Stage } from '@floway-dev/pipeline';
import type { UpstreamResponseFacts, UpstreamServices } from '@floway-dev/upstream';

type ResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

/**
 * Copilot has no request-side `service_tier`: `/responses` answers any value
 * of the field with HTTP 400
 * `{"code":"unsupported_value","param":"service_tier"}`, on a base id and a
 * `-fast` id alike. The tier reaches the upstream as the raw model id
 * selected earlier, so by the time this runs the value has already been
 * consumed and only the unusable field is left to drop.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/commit/f7835a44f06976cab874700e4d94a5f5c0379369
 * - https://platform.openai.com/docs/api-reference/responses/create
 */
export const createStripServiceTierStage = <Op extends ResponsesOp>(
  op: Op,
): Stage<CopilotOpRequestFacts<Op>, UpstreamResponseFacts<Op>, UpstreamServices, 'through'> => {
  const space = defineCopilotOpFacts<Op>();
  return space.defineStage({
    name: `copilot:${op}:strip-service-tier`,
    through: {
      request: {
        needs: { payload: required },
        provides: { payload: required },
      },
    },
    execute: async (facts, scope) => {
      if (!('service_tier' in facts.payload)) return await scope.next(facts);
      const { service_tier: _stripped, ...payload } = facts.payload;
      return await scope.next({
        ...facts,
        payload: payload as typeof facts.payload,
      });
    },
  });
};
