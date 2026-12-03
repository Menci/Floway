import type { ModelCandidate } from '../../../../models/resolution.ts';
import { decodeCrossDialectDecisionBytes } from '../lib/decode.ts';
import { decisionFacts } from '../lib/facts.ts';
import { optional, required } from '@floway-dev/pipeline';
import type {
  CanonicalDecisionRequest,
  CanonicalDecisionResponse,
} from '@floway-dev/protocols/decision';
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

// Parses cross-dialect upstream decision bytes once inside egress before
// metering and failover so malformed or unrepresentable upstream payloads
// become ordinary upstream 502 errors while valid canonical responses flow to
// usage and encode without re-parsing. Same-dialect responses pass through
// opaquely.
export const decisionParseUpstreamStage = decisionFacts.defineStage({
  name: 'parse-upstream:decision',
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
        decodedDecision: optional<CanonicalDecisionResponse>(),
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

    const decoded = decodeCrossDialectDecisionBytes(
      back.outcome.value,
      targetProtocol,
      facts.payload.sourceProtocol,
    );
    if (!decoded.ok) {
      return {
        ...back,
        outcome: upstreamParseError(decoded.message),
      };
    }

    return {
      ...back,
      decodedDecision: decoded.value,
    };
  },
});
