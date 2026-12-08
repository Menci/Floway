import type { UsageQuantities } from '../../../../repo/types.ts';
import {
  performanceTelemetryForCandidate,
  recordScalarMetering,
  telemetryIdentityForCandidate,
  type UsageEntry,
} from '../../common/index.ts';
import { decisionCoreSpace } from '../space.ts';
import { optional, required } from '@floway-dev/pipeline';
import { parseDecimalString } from '@floway-dev/protocols/common';

// Floway bills decision models on input tokens only; responses without usage
// still settle a request-only usage entry alongside performance telemetry.
export const recordDecisionMeteringStage = decisionCoreSpace.stage.step({
  name: 'gateway:decision:record-metering',
  request: {
    needs: {
      candidate: required,
    },
  },
  response: {
    needs: {
      'http.head': required,
      response: required,
      usageModelKey: optional,
      decisionUsage: optional,
    },
    consumes: ['usageModelKey', 'decisionUsage'],
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { usageModelKey, decisionUsage, ...rest } = res;

    const entries: UsageEntry[] = [];
    if (decisionUsage !== undefined) {
      const identity = telemetryIdentityForCandidate(req.candidate, usageModelKey);
      const quantities: UsageQuantities = {};
      if (decisionUsage.inputTokens !== undefined) {
        quantities.input_tokens = parseDecimalString(String(decisionUsage.inputTokens));
      }
      const pricingFacts = decisionUsage.inputTokens === undefined ? {} : { inputTokens: decisionUsage.inputTokens };
      entries.push({
        identity,
        quantities,
        pricingFacts,
        dumpTokenUsage: null,
      });
    }

    recordScalarMetering(scope, {
      telemetry: performanceTelemetryForCandidate(req.candidate, 'decision', scope.services),
      response: res.response,
      entries,
      finishedAt: performance.now(),
    });
    return rest;
  },
});
