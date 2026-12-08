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
  openaiApiErrorPayload,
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
  err,
  ok,
  optional,
  required,
  type CompiledPipeline,
} from '@floway-dev/pipeline';
import {
  isJsonObject,
  parseDecimalString,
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

const decisionCoreSpace = defineSpace<
  GatewayCoreOpRequest<'decision'>,
  DecisionCoreResponse,
  GatewayServices
>();

const apiErrorProtocolError = localApiError;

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
      'http.head': required,
      'http.body': required,
    },
    execute: async (req, scope) => {
      const { 'http.url': _url, 'http.method': _method, 'http.body': body, ...rest } = req;
      let parsedRequest: ParsedDecisionRequest;
      try {
        if (body.kind !== 'json') {
          throw new Error('Decision request body must be valid JSON');
        }
        parsedRequest = parseDecisionRequest(sourceProtocol, body.value);
      } catch (error) {
        scope.services.dump?.error('gateway');
        const message = error instanceof Error ? error.message : String(error);
        return {
          'http.head': {
            status: 400,
            headers: [['content-type', 'application/json']] as [string, string][],
          },
          'http.body': { kind: 'json' as const, value: openaiApiErrorPayload(message, 'api_error') },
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
  bodyEncoding: 'buffered',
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

// Inspects buffered upstream responses (parsed with raw-number preservation)
// so cross-dialect renders emit probability tokens unchanged. Cross-dialect
// parse/render failures become ordinary 502 upstream errors so performance
// settles as failed while any already-parsed upstream usage is still billed.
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
        'http.head': required,
        response: required,
      },
      provides: {
        response: required,
        decisionUsage: optional,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (!res.response.ok) return res;

      const target = req.model.decisionTarget;
      if (target === undefined) {
        throw new Error(`Decision model ${req.model.id} has no outbound target`);
      }

      const body = res.response.value;
      const sameProtocol = sourceProtocol === target.protocol;

      if (sameProtocol) {
        if (body.kind !== 'json') {
          scope.log.warn(
            `decision: failed to parse 2xx upstream body for ${req.model.id}; usage row will be request-only`,
            { bodyKind: body.kind },
          );
          return { ...res, decisionUsage: {} };
        }
        if (!isJsonObject(body.value)) {
          scope.log.warn(
            `decision: non-object 2xx upstream body for ${req.model.id}; usage row will be request-only`,
          );
          return { ...res, decisionUsage: {} };
        }
        const usage = parseDecisionUsage(body.value);
        return {
          ...res,
          decisionUsage: usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens },
        };
      }

      let measuredUsage: DecisionUsage = {};
      try {
        if (body.kind !== 'json') {
          throw new Error('Decision response body must be valid JSON');
        }
        if (!isJsonObject(body.value)) {
          throw new Error('Decision response body must be an object');
        }
        const usage = parseDecisionUsage(body.value);
        measuredUsage = usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens };
        const canonical = parseDecisionResponse(target.protocol, body.value);
        const rendered = renderDecisionResponse(sourceProtocol, canonical);
        return {
          ...res,
          response: ok({ kind: 'json', value: rendered }),
          decisionUsage: measuredUsage,
        };
      } catch (error) {
        const safeHeaders = res['http.head'] === null
          ? undefined
          : filterResponseHeaders(res['http.head'].headers, { stripContentType: true });
        return {
          ...res,
          response: err(jsonProtocolError(
            502,
            { error: toInternalDebugError(error) },
            'upstream',
            safeHeaders,
          )),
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
