import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../../common/facts.ts';
import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import { validateCrossDialectRerankBody } from '../lib/validate-response.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalRerankRequest } from '@floway-dev/protocols/rerank';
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

// Cross-dialect rerank responses must decode cleanly before performance
// metering and failover so malformed upstream payloads become ordinary
// upstream 502 error outcomes. Same-dialect responses pass through opaquely.
export const rerankParseUpstreamStage = gatewayOperationFacts<'rerank'>().defineStage({
  name: 'rerank:parse-upstream',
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

    const parsedJson = parseJsonBytes(back.outcome.value);
    if (!parsedJson.ok) {
      return {
        ...back,
        outcome: upstreamParseError(`Invalid upstream rerank JSON response: ${parsedJson.message}`),
      };
    }

    const validated = validateCrossDialectRerankBody(targetProtocol, parsedJson.value, facts.payload);
    if (!validated.ok) {
      return {
        ...back,
        outcome: upstreamParseError(validated.message),
      };
    }

    return back;
  },
});
