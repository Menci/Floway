import { gatewayFactsFor } from '../../../common/facts.ts';
import { parseJsonRequestBody } from '../../../common/lib/parse-body.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import { decodeRerankResponse, type CanonicalRerankRequest } from '@floway-dev/protocols/rerank';
import type { UpstreamModelSnapshot, UpstreamOutcome } from '@floway-dev/upstream';

const invalidResult = (message: string): UpstreamOutcome<'rerank'> => ({
  kind: 'error',
  source: 'upstream',
  error: { error: { type: 'server_error', message } },
});

const { defineStage } = gatewayFactsFor<'rerank'>();

export const normalizeRerankResponse = defineStage({
  name: 'rerank.normalize-response',
  through: {
    request: {
      needs: {
        model: required<UpstreamModelSnapshot>(),
        payload: required<CanonicalRerankRequest>(),
      },
      provides: {},
      consumes: [],
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'rerank'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'rerank'>>(),
      },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    const { outcome } = answer;
    if (outcome.kind === 'error') return answer;

    const target = facts.model.rerankTarget;
    if (target === undefined) throw new Error(`Rerank model ${facts.model.id} has no outbound target`);
    if (facts.payload.sourceProtocol === target.protocol) return answer;

    const body = outcome.result instanceof Uint8Array
      ? parseJsonRequestBody(outcome.result)
      : { ok: true as const, value: outcome.result.raw };
    if (!body.ok) return { ...answer, outcome: invalidResult(body.error.message) };
    if (!isJsonObject(body.value)) return { ...answer, outcome: invalidResult('Rerank response body must be an object') };

    const decoded = decodeRerankResponse(target.protocol, body.value);
    if (!decoded.ok) return { ...answer, outcome: invalidResult(decoded.error.message) };
    const outOfBounds = decoded.value.results.find(({ index }) => index >= facts.payload.documents.length);
    if (outOfBounds !== undefined) {
      return {
        ...answer,
        outcome: invalidResult(`Rerank response result index ${outOfBounds.index} is outside the request documents array`),
      };
    }

    return { ...answer, outcome: { kind: 'result', result: decoded.value } };
  },
});
