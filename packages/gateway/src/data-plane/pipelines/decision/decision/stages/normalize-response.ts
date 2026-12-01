import { gatewayFactsFor } from '../../../common/facts.ts';
import { parseJsonRequestBody } from '../../../common/lib/parse-body.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import {
  decodeDecisionResponse,
  type CanonicalDecisionRequest,
  type CanonicalDecisionResponse,
} from '@floway-dev/protocols/decision';
import type { UpstreamModelSnapshot, UpstreamOutcome } from '@floway-dev/upstream';

const utf8 = new TextEncoder();

const invalidResult = (message: string): UpstreamOutcome<'decision'> => ({
  kind: 'error',
  source: 'upstream',
  error: { error: { type: 'server_error', message } },
});

const { defineStage } = gatewayFactsFor<'decision'>();

export const normalizeDecisionResponse = defineStage({
  name: 'decision.normalize-response',
  through: {
    request: {
      needs: {
        model: required<UpstreamModelSnapshot>(),
        payload: required<CanonicalDecisionRequest>(),
      },
      provides: {},
      consumes: [],
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'decision'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'decision'>>(),
      },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    const { outcome } = answer;
    if (outcome.kind === 'error') return answer;

    const target = facts.model.decisionTarget;
    if (target === undefined) throw new Error(`Decision model ${facts.model.id} has no outbound target`);

    if (facts.payload.sourceProtocol === target.protocol) {
      // Preserve vendor extensions and raw numbers on pre-decoded same-dialect responses
      // instead of dropping them through cross-dialect rendering.
      if (!(outcome.result instanceof Uint8Array)) {
        return {
          ...answer,
          outcome: { kind: 'result', result: utf8.encode(JSON.stringify(outcome.result.raw)) },
        };
      }
      return answer;
    }

    let decoded: CanonicalDecisionResponse;
    if (outcome.result instanceof Uint8Array) {
      // Raw-number parsing keeps each probability's source token across cross-dialect rendering.
      const body = parseJsonRequestBody(outcome.result, { rawNumbers: true });
      if (!body.ok) return { ...answer, outcome: invalidResult(body.error.message) };
      if (!isJsonObject(body.value)) return { ...answer, outcome: invalidResult('Decision response body must be an object') };
      const parsed = decodeDecisionResponse(target.protocol, body.value);
      if (!parsed.ok) return { ...answer, outcome: invalidResult(parsed.error.message) };
      decoded = parsed.value;
    } else {
      decoded = outcome.result;
    }

    // System One defines no refusal answer; reject before metering/performance so failover can recover.
    if (facts.payload.sourceProtocol === 'typesafe-systemone') {
      const refusal = decoded.answers.find(entry => entry.type === 'refusal');
      if (refusal !== undefined) {
        return {
          ...answer,
          outcome: invalidResult(`answers.${refusal.name} is a refusal, which System One cannot express`),
        };
      }
    }

    return { ...answer, outcome: { kind: 'result', result: decoded } };
  },
});
