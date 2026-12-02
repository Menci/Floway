import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../../common/facts.ts';
import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import { validateCrossDialectDecisionBody } from '../lib/validate-response.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalDecisionRequest } from '@floway-dev/protocols/decision';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const upstreamParseError = (message: string): UpstreamOutcome<'decision'> => ({
  kind: 'error',
  error: {
    source: 'upstream',
    status: 502,
    body: {
      error: {
        type: 'api_error',
        message,
      },
    },
  },
});

// Cross-dialect decision responses must decode and be representable in the
// caller's dialect before performance metering and failover; same-dialect
// responses pass through opaquely.
export const decisionParseUpstreamStage = gatewayOperationFacts<'decision'>().defineStage({
  name: 'decision:parse-upstream',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<CanonicalDecisionRequest>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'decision'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'decision'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind !== 'result') return back;

    const targetProtocol = facts.candidate.model.decisionTarget?.protocol;
    if (targetProtocol === undefined || targetProtocol === facts.payload.sourceProtocol) {
      return back;
    }

    const parsedJson = parseJsonBytes(back.outcome.value, { preserveRawNumbers: true });
    if (!parsedJson.ok) {
      return {
        ...back,
        outcome: upstreamParseError(`Invalid upstream decision JSON response: ${parsedJson.message}`),
      };
    }

    const validated = validateCrossDialectDecisionBody(
      targetProtocol,
      parsedJson.value,
      facts.payload.sourceProtocol,
    );
    if (!validated.ok) {
      return {
        ...back,
        outcome: upstreamParseError(validated.message),
      };
    }

    return back;
  },
});
