import { copilotOpSpaces, type CopilotOpRequest } from '../../../dispatch.ts';
import { required, type Step } from '@floway-dev/pipeline';
import { UPSTREAM_OP_SLUG, type UpstreamResponse, type UpstreamServices } from '@floway-dev/upstream';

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
): Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = copilotOpSpaces[op];
  return space.stage.step({
    name: `copilot:${UPSTREAM_OP_SLUG[op]}:strip-service-tier`,
    request: {
      needs: { payload: required },
      provides: { payload: required },
    },
    execute: async (req, scope) => {
      if (!('service_tier' in req.payload)) return await scope.next(req);
      const { service_tier: _stripped, ...payload } = req.payload;
      return await scope.next({
        ...req,
        payload: payload as typeof req.payload,
      });
    },
  });
};
