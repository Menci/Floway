import type { ModelCandidate } from '../../../../models/resolution.ts';
import { decodeCrossDialectRerankBytes } from '../lib/decode.ts';
import { rerankFacts } from '../lib/facts.ts';
import { optional, required } from '@floway-dev/pipeline';
import type {
  CanonicalRerankRequest,
  CanonicalRerankResponse,
} from '@floway-dev/protocols/rerank';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const upstreamParseError = (message: string): UpstreamOutcome<'rerank'> => ({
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

// Parses cross-dialect upstream rerank bytes once inside egress before metering
// and failover so malformed upstream payloads become ordinary upstream 502
// errors while valid canonical responses flow to usage and encode without
// re-parsing. Same-dialect responses pass through opaquely.
export const rerankParseUpstreamStage = rerankFacts.defineStage({
  name: 'parse-upstream:rerank',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<CanonicalRerankRequest>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'rerank'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'rerank'>>(),
        decodedRerank: optional<CanonicalRerankResponse>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind !== 'result') return back;

    const targetProtocol = facts.candidate.model.rerankTarget?.protocol;
    if (targetProtocol === undefined || targetProtocol === facts.payload.sourceProtocol) {
      return back;
    }

    const decoded = decodeCrossDialectRerankBytes(back.outcome.value, targetProtocol, facts.payload);
    if (!decoded.ok) {
      return {
        ...back,
        outcome: upstreamParseError(decoded.message),
      };
    }

    return {
      ...back,
      decodedRerank: decoded.value,
    };
  },
});
