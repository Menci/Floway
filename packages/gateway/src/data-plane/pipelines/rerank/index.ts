import type { UsageQuantities } from '../../../repo/types.ts';
import { enumerateModelCandidates } from '../../upstreams/resolution.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEncodeScalarHttpStage,
  createEnterHttpCoreStage,
  createFailoverStage,
  filterResponseHeaders,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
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
  parseDecimalString,
  type RerankSourceProtocol,
} from '@floway-dev/protocols/common';
import {
  parseRerankRequest,
  parseRerankResponse,
  parseRerankUsage,
  renderRerankResponse,
  rerankRequestIncompatibility,
  type CanonicalRerankResponse,
  type ParsedRerankRequest,
} from '@floway-dev/protocols/rerank';
import {
  encodeJsonBody,
  jsonProtocolError,
  toInternalDebugError,
  type UpstreamPlugin,
} from '@floway-dev/upstream';

type RerankUsage = Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'>;

interface RerankCoreResponse extends GatewayCoreOpResponse<'rerank'> {
  rerankUsage: RerankUsage;
}

const textDecoder = new TextDecoder();
const rerankCoreSpace = defineSpace<
  GatewayCoreOpRequest<'rerank'>,
  RerankCoreResponse,
  GatewayServices
>();

const apiErrorProtocolError = localApiError;

const parseRerankJson = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(textDecoder.decode(bytes)) as unknown;
  } catch {
    throw new Error('Rerank request body must be valid JSON');
  }
};

const createParseRerankHttpStage = (sourceProtocol: RerankSourceProtocol) =>
  gatewayHttpSpaces.rerank.stage.step({
    name: `rerank:${sourceProtocol}:parse-http`,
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
      let parsedRequest: ParsedRerankRequest;
      try {
        parsedRequest = parseRerankRequest(sourceProtocol, parseRerankJson(rawBody ?? new Uint8Array(0)));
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

const encodeRerankHttpStage = createEncodeScalarHttpStage('rerank', {
  name: 'rerank:encode-http',
  bodyEncoding: 'bytes',
});

const resolveRerankCandidatesStage = gatewayCoreSpaces.rerank.stage.step({
  name: 'rerank:resolve-candidates',
  request: {
    needs: {
      modelId: required,
      payload: required,
    },
    provides: {
      candidates: required,
    },
  },
  shortCircuit: {
    http: required,
    outcome: required,
  },
  execute: async (req, scope) => {
    const model = req.modelId;
    scope.services.dump?.requestedModel(model);

    const { candidates, sawModel } = await enumerateModelCandidates({
      subject: scope.services.auth.user,
      upstreamIds: scope.services.auth.upstreamIds,
      randomizeUpstreams: scope.services.auth.randomizeUpstreams,
      model,
      kind: 'rerank',
      repo: scope.services.gatewayRepo,
    });

    if (candidates.length === 0) {
      scope.services.dump?.error('gateway');
      const error = sawModel
        ? apiErrorProtocolError(400, `Model ${model} does not support rerank.`)
        : apiErrorProtocolError(404, `Model ${model} is not available on any configured upstream.`);
      return { http: null, outcome: { kind: 'error', error } };
    }

    const routable = candidates.flatMap(candidate =>
      candidate.model.endpoints.rerank === undefined || candidate.model.rerankTarget === undefined
        ? []
        : [{ candidate, target: candidate.model.rerankTarget }]);

    if (routable.length === 0) {
      scope.services.dump?.error('gateway');
      return {
        http: null,
        outcome: { kind: 'error', error: apiErrorProtocolError(400, `Model ${model} does not support rerank.`) },
      };
    }

    const viable = routable.filter(({ target }) => rerankRequestIncompatibility(target.protocol, req.payload) === null);
    if (viable.length === 0) {
      const reasons = [...new Set(routable.flatMap(({ target }) => {
        const reason = rerankRequestIncompatibility(target.protocol, req.payload);
        return reason === null ? [] : [reason];
      }))];
      scope.services.dump?.error('gateway');
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: apiErrorProtocolError(400, `Model ${model} does not support this rerank request: ${reasons.join('; ')}.`),
        },
      };
    }

    return await scope.next({
      ...req,
      candidates: viable.map(({ candidate }) => candidate),
    });
  },
});

const rerankMeteringStage = rerankCoreSpace.stage.step({
  name: 'rerank:metering',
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
      rerankUsage: optional,
    },
    consumes: ['usageModelKey', 'rerankUsage'],
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { usageModelKey, rerankUsage, ...rest } = res;

    const entries: UsageEntry[] = [];
    if (rerankUsage !== undefined) {
      const identity = telemetryIdentityForCandidate(req.candidate, usageModelKey);
      const quantities: UsageQuantities = {};
      if (rerankUsage.searchUnits !== undefined) {
        quantities.rerank_searches = parseDecimalString(String(rerankUsage.searchUnits));
      }
      if (rerankUsage.totalTokens !== undefined) {
        quantities.input_tokens = parseDecimalString(String(rerankUsage.totalTokens));
      }
      const pricingFacts = rerankUsage.totalTokens === undefined ? {} : { inputTokens: rerankUsage.totalTokens };
      entries.push({
        identity,
        quantities,
        pricingFacts,
        dumpTokenUsage: null,
      });
    }

    recordScalarMetering(scope, {
      telemetry: performanceTelemetryForCandidate(req.candidate, 'rerank', scope.services),
      outcome: res.outcome,
      entries,
      finishedAt: performance.now(),
    });
    return rest;
  },
});

// Decodes upstream bytes, extracts rerank usage into a typed response field,
// and performs cross-dialect response translation below metering. Cross-dialect
// parse/validation/render failures become ordinary 502 upstream errors so
// performance settles as failed while any already-parsed upstream usage is still billed.
const createDecodeRerankResponseStage = (sourceProtocol: RerankSourceProtocol) =>
  rerankCoreSpace.stage.step({
    name: `rerank:${sourceProtocol}:decode-response`,
    request: {
      needs: {
        model: required,
        payload: required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
      },
      provides: {
        outcome: required,
        rerankUsage: optional,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (res.outcome.kind !== 'result') return res;

      const target = req.model.rerankTarget;
      if (target === undefined) {
        throw new Error(`Rerank model ${req.model.id} has no outbound target`);
      }

      const bytes = res.outcome.value;
      const sameProtocol = sourceProtocol === target.protocol;

      if (sameProtocol) {
        let upstreamBody: unknown;
        try {
          upstreamBody = JSON.parse(textDecoder.decode(bytes)) as unknown;
        } catch (error) {
          scope.log.warn(
            `rerank: failed to parse same-protocol 2xx upstream body for ${sourceProtocol}; usage row will be request-only`,
            { error },
          );
          return { ...res, rerankUsage: {} };
        }
        try {
          const measuredUsage = parseRerankUsage(target.protocol, upstreamBody);
          return { ...res, rerankUsage: measuredUsage };
        } catch (error) {
          scope.log.warn(
            `rerank: failed to parse same-protocol usage for ${sourceProtocol}; usage row will be request-only`,
            { error },
          );
          return { ...res, rerankUsage: {} };
        }
      }

      let measuredUsage: RerankUsage = {};
      try {
        const upstreamBody = JSON.parse(textDecoder.decode(bytes)) as unknown;
        measuredUsage = parseRerankUsage(target.protocol, upstreamBody);
        const canonical = parseRerankResponse(target.protocol, upstreamBody);
        const rendered = renderRerankResponse(sourceProtocol, target.protocol, canonical, req.payload);
        return {
          ...res,
          outcome: { kind: 'result', value: encodeJsonBody(rendered) },
          rerankUsage: measuredUsage,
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
          rerankUsage: measuredUsage,
        };
      }
    },
  });

export const createRerankEntry = (
  sourceProtocol: RerankSourceProtocol,
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices> => {
  const core = rerankCoreSpace.compose(`gateway:rerank:${sourceProtocol}:core`, {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      resolveRerankCandidatesStage,
      createFailoverStage('rerank', { name: 'rerank:failover' }),
      rerankMeteringStage,
      createDecodeRerankResponseStage(sourceProtocol),
      createDispatchUpstreamStage('rerank', {
        name: 'rerank:dispatch-upstream',
        billable: true,
      }).to(buildUpstreamTargetsForOp(plugins, 'rerank')),
    ],
  });

  return compile(gatewayHttpSpaces.rerank.compose(`gateway:rerank:${sourceProtocol}`, {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      createParseRerankHttpStage(sourceProtocol),
      encodeRerankHttpStage,
      createEnterHttpCoreStage('rerank').to({ core }),
    ],
  }));
};
