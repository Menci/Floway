import type { UsageQuantities } from '../../../repo/types.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEncodeScalarHttpStage,
  createFailoverStage,
  createMeasurePerformanceStage,
  createResolveCandidatesStage,
  defineGatewayOpFacts,
  filterResponseHeaders,
  HTTP_PIPELINE_ENTRY,
  HTTP_PIPELINE_EXIT,
  localApiError,
  openaiApiErrorBytes,
  recordUsageStage,
  telemetryIdentityForCandidate,
  type GatewayServices,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
  type UsageEntry,
} from '../common/index.ts';
import {
  asEntry,
  optional,
  required,
  type Entry,
} from '@floway-dev/pipeline';
import {
  isJsonObject,
  parseDecimalString,
  parseJSONWithRawNumbers,
  type DecisionProtocol,
} from '@floway-dev/protocols/common';
import {
  parseDecisionRequest,
  parseDecisionResponse,
  parseDecisionUsage,
  renderDecisionResponse,
  type ParsedDecisionRequest,
} from '@floway-dev/protocols/decision';
import {
  encodeJsonBody,
  jsonProtocolError,
  toInternalDebugError,
  type UpstreamPlugin,
} from '@floway-dev/upstream';

interface DecisionUsageFact {
  readonly inputTokens?: number;
}

const textDecoder = new TextDecoder();
const decisionSpace = defineGatewayOpFacts<'decision', Record<never, never>, { decisionUsage: DecisionUsageFact }>();

const apiErrorProtocolError = localApiError;

// Raw-number parsing preserves caller digits verbatim so same-dialect forwards
// re-emit exact numeric source tokens without JS Number reformatting.
const parseDecisionJson = (bytes: Uint8Array): unknown => {
  try {
    return parseJSONWithRawNumbers(textDecoder.decode(bytes));
  } catch {
    throw new Error('Decision request body must be valid JSON');
  }
};

const createParseDecisionHttpStage = (sourceProtocol: DecisionProtocol) =>
  decisionSpace.defineStage({
    name: `decision:${sourceProtocol}:parse-http`,
    through: {
      request: {
        needs: {
          'http.url': required,
          'http.method': required,
          'http.body': required,
        },
        consumes: ['http.url', 'http.method', 'http.body'],
        provides: {
          modelId: required,
          payload: required,
        },
      },
    },
    return: {
      'http.status': required,
      'http.headers': required,
      'http.body': required,
    },
    execute: async (facts, scope) => {
      const { 'http.url': _url, 'http.method': _method, 'http.body': rawBody, ...rest } = facts;
      let parsedRequest: ParsedDecisionRequest;
      try {
        parsedRequest = parseDecisionRequest(sourceProtocol, parseDecisionJson(rawBody ?? new Uint8Array(0)));
      } catch (error) {
        scope.services.dump?.error('gateway');
        const message = error instanceof Error ? error.message : String(error);
        return {
          'http.status': 400,
          'http.headers': [['content-type', 'application/json']] as [string, string][],
          'http.body': openaiApiErrorBytes(message, 'api_error'),
        };
      }

      return await scope.next({
        ...rest,
        modelId: parsedRequest.model,
        payload: parsedRequest.request,
      });
    },
  });

const encodeDecisionHttpStage = createEncodeScalarHttpStage<'decision'>({
  name: 'decision:encode-http',
  bodyEncoding: 'bytes',
});

// Floway bills decision models on input tokens only; responses without usage
// still settle a request-only usage entry alongside performance telemetry.
const computeDecisionUsageStage = decisionSpace.defineStage({
  name: 'decision:compute-usage',
  through: {
    request: {
      needs: {
        candidate: required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
        usageModelKey: optional,
        decisionUsage: optional,
      },
      consumes: ['usageModelKey', 'decisionUsage'],
      provides: {
        usage: required,
      },
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    const { usageModelKey, decisionUsage, ...rest } = answer;

    if (decisionUsage === undefined) {
      const usage = scope.createDeferred<readonly UsageEntry[]>(() => []);
      return { ...rest, usage };
    }

    const identity = telemetryIdentityForCandidate(facts.candidate, usageModelKey);
    const quantities: UsageQuantities = {};
    if (decisionUsage.inputTokens !== undefined) {
      quantities.input_tokens = parseDecimalString(String(decisionUsage.inputTokens));
    }
    const pricingFacts = decisionUsage.inputTokens === undefined ? {} : { inputTokens: decisionUsage.inputTokens };
    const entry: UsageEntry = {
      identity,
      quantities,
      pricingFacts,
      dumpTokenUsage: null,
    };

    const usage = scope.createDeferred<readonly UsageEntry[]>(() => [entry]);
    return { ...rest, usage };
  },
});

// Decodes upstream bytes with raw-number preservation so cross-dialect renders
// emit probability tokens unchanged. Cross-dialect parse/render failures become
// ordinary 502 upstream errors so performance settles as failed while any
// already-parsed upstream usage is still billed.
const createDecodeDecisionResponseStage = (sourceProtocol: DecisionProtocol) =>
  decisionSpace.defineStage({
    name: `decision:${sourceProtocol}:decode-response`,
    through: {
      request: {
        needs: {
          model: required,
        },
      },
      response: {
        needs: {
          http: required,
          outcome: required,
        },
        provides: {
          outcome: required,
          decisionUsage: optional,
        },
      },
    },
    execute: async (facts, scope) => {
      const answer = await scope.next(facts);
      if (answer.outcome.kind !== 'result') return answer;

      const target = facts.model.decisionTarget;
      if (target === undefined) {
        throw new Error(`Decision model ${facts.model.id} has no outbound target`);
      }

      const bytes = answer.outcome.value;
      const sameProtocol = sourceProtocol === target.protocol;

      if (sameProtocol) {
        let upstreamBody: unknown;
        try {
          upstreamBody = parseJSONWithRawNumbers(textDecoder.decode(bytes));
        } catch (error) {
          scope.services.log.warn(
            `decision: failed to parse 2xx upstream body for ${facts.model.id}; usage row will be request-only`,
            { error },
          );
          return { ...answer, decisionUsage: {} };
        }
        if (!isJsonObject(upstreamBody)) {
          scope.services.log.warn(
            `decision: non-object 2xx upstream body for ${facts.model.id}; usage row will be request-only`,
          );
          return { ...answer, decisionUsage: {} };
        }
        const usage = parseDecisionUsage(upstreamBody);
        return {
          ...answer,
          decisionUsage: usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens },
        };
      }

      let measuredUsage: DecisionUsageFact = {};
      try {
        const upstreamBody = parseJSONWithRawNumbers(textDecoder.decode(bytes));
        if (!isJsonObject(upstreamBody)) {
          throw new Error('Decision response body must be an object');
        }
        const usage = parseDecisionUsage(upstreamBody);
        measuredUsage = usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens };
        const canonical = parseDecisionResponse(target.protocol, upstreamBody);
        const rendered = renderDecisionResponse(sourceProtocol, canonical);
        return {
          ...answer,
          outcome: { kind: 'result', value: encodeJsonBody(rendered) },
          decisionUsage: measuredUsage,
        };
      } catch (error) {
        const safeHeaders = answer.http === null
          ? undefined
          : filterResponseHeaders(answer.http.headers, { stripContentType: true });
        return {
          ...answer,
          outcome: {
            kind: 'error',
            error: jsonProtocolError(
              502,
              { error: toInternalDebugError(error) },
              'upstream',
              safeHeaders,
            ),
          },
          decisionUsage: measuredUsage,
        };
      }
    },
  });

export const createDecisionEntry = (
  sourceProtocol: DecisionProtocol,
  plugins: readonly UpstreamPlugin[],
): Entry<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices> =>
  asEntry(decisionSpace.compose({
    entry: HTTP_PIPELINE_ENTRY,
    exit: HTTP_PIPELINE_EXIT,
    stages: [
      createParseDecisionHttpStage(sourceProtocol),
      encodeDecisionHttpStage,
      createResolveCandidatesStage<'decision'>({
        name: 'decision:resolve-candidates',
        kind: 'decision',
        supports: candidate =>
          candidate.model.endpoints.decision !== undefined
          && candidate.model.decisionTarget !== undefined,
        missingModelError: modelId =>
          apiErrorProtocolError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          apiErrorProtocolError(400, `Model ${modelId} does not support decision.`),
      }),
      createFailoverStage<'decision'>({ name: 'decision:failover' }),
      recordUsageStage,
      createMeasurePerformanceStage<'decision'>({
        name: 'decision:measure-performance',
        operation: 'decision',
      }),
      computeDecisionUsageStage,
      createDecodeDecisionResponseStage(sourceProtocol),
    ],
    ending: createDispatchUpstreamStage('decision', {
      name: 'decision:dispatch-upstream',
      billable: true,
    }),
    targets: buildUpstreamTargetsForOp(plugins, 'decision'),
  }));
