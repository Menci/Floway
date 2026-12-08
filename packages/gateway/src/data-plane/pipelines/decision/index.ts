import type { UsageQuantities } from '../../../repo/types.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEncodeScalarHttpStage,
  createEnterHttpCoreStage,
  createFailoverStage,
  createResolveCandidatesStage,
  filterResponseHeaders,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  localApiError,
  openaiApiErrorBytes,
  performanceTelemetryForCandidate,
  recordScalarMetering,
  telemetryIdentityForCandidate,
  type GatewayCoreOpRequest,
  type GatewayCoreOpResponse,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
  type UsageEntry,
} from '../common/index.ts';
import {
  compile,
  defineSpace,
  optional,
  required,
  type CompiledPipeline,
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

interface DecisionUsage {
  readonly inputTokens?: number;
}

interface DecisionCoreResponse extends GatewayCoreOpResponse<'decision'> {
  decisionUsage: DecisionUsage;
}

const textDecoder = new TextDecoder();
const decisionCoreSpace = defineSpace<
  GatewayCoreOpRequest<'decision'>,
  DecisionCoreResponse,
  GatewayServices
>();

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
  gatewayHttpSpaces.decision.stage.step({
    name: `decision:${sourceProtocol}:parse-http`,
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
    shortCircuit: {
      'http.status': required,
      'http.headers': required,
      'http.body': required,
    },
    execute: async (req, scope) => {
      const { 'http.url': _url, 'http.method': _method, 'http.body': rawBody, ...rest } = req;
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

const encodeDecisionHttpStage = createEncodeScalarHttpStage('decision', {
  name: 'decision:encode-http',
  bodyEncoding: 'bytes',
});

// Floway bills decision models on input tokens only; responses without usage
// still settle a request-only usage entry alongside performance telemetry.
const decisionMeteringStage = decisionCoreSpace.stage.step({
  name: 'decision:metering',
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
      outcome: res.outcome,
      entries,
      finishedAt: performance.now(),
    });
    return rest;
  },
});

// Decodes upstream bytes with raw-number preservation so cross-dialect renders
// emit probability tokens unchanged. Cross-dialect parse/render failures become
// ordinary 502 upstream errors so performance settles as failed while any
// already-parsed upstream usage is still billed.
const createDecodeDecisionResponseStage = (sourceProtocol: DecisionProtocol) =>
  decisionCoreSpace.stage.step({
    name: `decision:${sourceProtocol}:decode-response`,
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
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (res.outcome.kind !== 'result') return res;

      const target = req.model.decisionTarget;
      if (target === undefined) {
        throw new Error(`Decision model ${req.model.id} has no outbound target`);
      }

      const bytes = res.outcome.value;
      const sameProtocol = sourceProtocol === target.protocol;

      if (sameProtocol) {
        let upstreamBody: unknown;
        try {
          upstreamBody = parseJSONWithRawNumbers(textDecoder.decode(bytes));
        } catch (error) {
          scope.log.warn(
            `decision: failed to parse 2xx upstream body for ${req.model.id}; usage row will be request-only`,
            { error },
          );
          return { ...res, decisionUsage: {} };
        }
        if (!isJsonObject(upstreamBody)) {
          scope.log.warn(
            `decision: non-object 2xx upstream body for ${req.model.id}; usage row will be request-only`,
          );
          return { ...res, decisionUsage: {} };
        }
        const usage = parseDecisionUsage(upstreamBody);
        return {
          ...res,
          decisionUsage: usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens },
        };
      }

      let measuredUsage: DecisionUsage = {};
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
          ...res,
          outcome: { kind: 'result', value: encodeJsonBody(rendered) },
          decisionUsage: measuredUsage,
        };
      } catch (error) {
        const safeHeaders = res.http === null
          ? undefined
          : filterResponseHeaders(res.http.headers, { stripContentType: true });
        return {
          ...res,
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
): CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices> => {
  const core = decisionCoreSpace.compose(`gateway:decision:${sourceProtocol}:core`, {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('decision', {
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
      createFailoverStage('decision', { name: 'decision:failover' }),
      decisionMeteringStage,
      createDecodeDecisionResponseStage(sourceProtocol),
      createDispatchUpstreamStage('decision', {
        name: 'decision:dispatch-upstream',
        billable: true,
      }).to(buildUpstreamTargetsForOp(plugins, 'decision')),
    ],
  });

  return compile(gatewayHttpSpaces.decision.compose(`gateway:decision:${sourceProtocol}`, {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      createParseDecisionHttpStage(sourceProtocol),
      encodeDecisionHttpStage,
      createEnterHttpCoreStage('decision').to({ core }),
    ],
  }));
};
