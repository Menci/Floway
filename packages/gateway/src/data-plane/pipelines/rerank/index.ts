import type { UsageQuantities } from '../../../repo/types.ts';
import { enumerateModelCandidates } from '../../upstreams/resolution.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEncodeScalarHttpStage,
  createFailoverStage,
  createMeasurePerformanceStage,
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

type RerankUsageFact = Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'>;

const textDecoder = new TextDecoder();
const rerankSpace = defineGatewayOpFacts<'rerank', Record<never, never>, { rerankUsage: RerankUsageFact }>();

const apiErrorProtocolError = localApiError;

const parseRerankJson = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(textDecoder.decode(bytes)) as unknown;
  } catch {
    throw new Error('Rerank request body must be valid JSON');
  }
};

const createParseRerankHttpStage = (sourceProtocol: RerankSourceProtocol) =>
  rerankSpace.defineStage({
    name: `rerank:${sourceProtocol}:parse-http`,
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

const encodeRerankHttpStage = createEncodeScalarHttpStage<'rerank'>({
  name: 'rerank:encode-http',
  bodyEncoding: 'bytes',
});

const resolveRerankCandidatesStage = rerankSpace.defineStage({
  name: 'rerank:resolve-candidates',
  through: {
    request: {
      needs: {
        modelId: required,
        payload: required,
      },
      provides: {
        candidates: required,
      },
    },
  },
  return: {
    http: required,
    outcome: required,
  },
  execute: async (facts, scope) => {
    const model = facts.modelId;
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

    const viable = routable.filter(({ target }) => rerankRequestIncompatibility(target.protocol, facts.payload) === null);
    if (viable.length === 0) {
      const reasons = [...new Set(routable.flatMap(({ target }) => {
        const reason = rerankRequestIncompatibility(target.protocol, facts.payload);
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
      ...facts,
      candidates: viable.map(({ candidate }) => candidate),
    });
  },
});

const computeRerankUsageStage = rerankSpace.defineStage({
  name: 'rerank:compute-usage',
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
        rerankUsage: optional,
      },
      consumes: ['usageModelKey', 'rerankUsage'],
      provides: {
        usage: required,
      },
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    const { usageModelKey, rerankUsage, ...rest } = answer;

    if (rerankUsage === undefined) {
      const usage = scope.createDeferred<readonly UsageEntry[]>(() => []);
      return { ...rest, usage };
    }

    const identity = telemetryIdentityForCandidate(facts.candidate, usageModelKey);
    const quantities: UsageQuantities = {};
    if (rerankUsage.searchUnits !== undefined) {
      quantities.rerank_searches = parseDecimalString(String(rerankUsage.searchUnits));
    }
    if (rerankUsage.totalTokens !== undefined) {
      quantities.input_tokens = parseDecimalString(String(rerankUsage.totalTokens));
    }
    const pricingFacts = rerankUsage.totalTokens === undefined ? {} : { inputTokens: rerankUsage.totalTokens };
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

// Decodes upstream bytes, extracts rerank usage into a typed response fact,
// and performs cross-dialect response translation below computeUsage and
// measurePerformance. Cross-dialect parse/validation/render failures become
// ordinary 502 upstream errors so performance settles as failed while any
// already-parsed upstream usage is still billed.
const createDecodeRerankResponseStage = (sourceProtocol: RerankSourceProtocol) =>
  rerankSpace.defineStage({
    name: `rerank:${sourceProtocol}:decode-response`,
    through: {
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
    },
    execute: async (facts, scope) => {
      const answer = await scope.next(facts);
      if (answer.outcome.kind !== 'result') return answer;

      const target = facts.model.rerankTarget;
      if (target === undefined) {
        throw new Error(`Rerank model ${facts.model.id} has no outbound target`);
      }

      const bytes = answer.outcome.value;
      const sameProtocol = sourceProtocol === target.protocol;

      if (sameProtocol) {
        let upstreamBody: unknown;
        try {
          upstreamBody = JSON.parse(textDecoder.decode(bytes)) as unknown;
        } catch (error) {
          scope.services.log.warn(
            `rerank: failed to parse same-protocol 2xx upstream body for ${sourceProtocol}; usage row will be request-only`,
            { error },
          );
          return { ...answer, rerankUsage: {} };
        }
        try {
          const measuredUsage = parseRerankUsage(target.protocol, upstreamBody);
          return { ...answer, rerankUsage: measuredUsage };
        } catch (error) {
          scope.services.log.warn(
            `rerank: failed to parse same-protocol usage for ${sourceProtocol}; usage row will be request-only`,
            { error },
          );
          return { ...answer, rerankUsage: {} };
        }
      }

      let measuredUsage: RerankUsageFact = {};
      try {
        const upstreamBody = JSON.parse(textDecoder.decode(bytes)) as unknown;
        measuredUsage = parseRerankUsage(target.protocol, upstreamBody);
        const canonical = parseRerankResponse(target.protocol, upstreamBody);
        const rendered = renderRerankResponse(sourceProtocol, target.protocol, canonical, facts.payload);
        return {
          ...answer,
          outcome: { kind: 'result', value: encodeJsonBody(rendered) },
          rerankUsage: measuredUsage,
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
          rerankUsage: measuredUsage,
        };
      }
    },
  });

export const createRerankEntry = (
  sourceProtocol: RerankSourceProtocol,
  plugins: readonly UpstreamPlugin[],
): Entry<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices> =>
  asEntry(rerankSpace.compose({
    entry: HTTP_PIPELINE_ENTRY,
    exit: HTTP_PIPELINE_EXIT,
    stages: [
      createParseRerankHttpStage(sourceProtocol),
      encodeRerankHttpStage,
      resolveRerankCandidatesStage,
      createFailoverStage<'rerank'>({ name: 'rerank:failover' }),
      recordUsageStage,
      createMeasurePerformanceStage<'rerank'>({
        name: 'rerank:measure-performance',
        operation: 'rerank',
      }),
      computeRerankUsageStage,
      createDecodeRerankResponseStage(sourceProtocol),
    ],
    ending: createDispatchUpstreamStage('rerank', {
      name: 'rerank:dispatch-upstream',
      billable: true,
    }),
    targets: buildUpstreamTargetsForOp(plugins, 'rerank'),
  }));
