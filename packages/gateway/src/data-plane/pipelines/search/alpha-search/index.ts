import { z } from 'zod';

import {
  assertLocalWebSearchSupport,
  executeOperationToText,
  isSearchResponseLength,
  maxResultsForContextSize,
  parseWebSearchOperations,
  startBatchFetch,
  UnsupportedLocalWebSearchFeatureError,
  type WebSearchFilters,
} from '../../../tools/web-search/operations.ts';
import type { WebSearchConfig } from '../../../tools/web-search/types.ts';
import {
  enumerateModelCandidates,
  type GatewayModelCandidate,
} from '../../../upstreams/resolution.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createFailoverStage,
  filterResponseHeaders,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  renderUpstreamErrorResponse,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../../common/index.ts';
import {
  compile,
  err,
  filterHeaders,
  ok,
  required,
  type CompiledPipeline,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import {
  jsonProtocolError,
  type HttpResponseHead,
  type ProtocolError,
  type UpstreamPlugin,
  type UpstreamProtocolResponse,
} from '@floway-dev/upstream';

const ALPHA_SEARCH_CORE_REQUEST = {
  'http.headers': required,
  payload: required,
} as const;

const domainListSchema = z.array(z.string());

// OpenAI Codex SearchSettings schema. Loose objects keep future fields intact
// for passthrough while local providers consume the routing fields they support.
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L215-L295
const searchSettingsSchema = z.looseObject({
  filters: z.looseObject({
    allowed_domains: domainListSchema.exactOptional(),
    blocked_domains: domainListSchema.exactOptional(),
  }).exactOptional(),
  user_location: z.looseObject({
    type: z.literal('approximate').exactOptional(),
    city: z.string().exactOptional(),
    region: z.string().exactOptional(),
    country: z.string().exactOptional(),
    timezone: z.string().exactOptional(),
  }).exactOptional(),
  search_context_size: z.enum(['low', 'medium', 'high']).exactOptional(),
  image_settings: z.looseObject({
    max_results: z.number().int().nonnegative().exactOptional(),
    caption: z.boolean().exactOptional(),
  }).exactOptional(),
  allowed_callers: z.array(z.enum(['direct', 'shell', 'code_interpreter'])).exactOptional(),
  external_web_access: z.union([
    z.boolean(),
    z.enum(['cached', 'indexed', 'live']),
  ]).exactOptional(),
});

// `commands` is validated only as an object; per-kind arrays are parsed by the
// shared command engine so passthrough stays lossless and the local capability
// gate can reject unimplemented fields explicitly.
export const alphaSearchRequestSchema = z.looseObject({
  commands: z.looseObject({}).exactOptional(),
  settings: searchSettingsSchema.exactOptional(),
});

type AlphaSearchRequest = z.infer<typeof alphaSearchRequestSchema>;

export interface AlphaSearchSubRequestInput {
  'http.headers': HttpHeaders;
  payload: Record<string, unknown>;
}

export interface AlphaSearchSubRequestOutput {
  'http.head': HttpResponseHead | null;
  response: Result<UpstreamProtocolResponse<'alphaSearch'>, ProtocolError>;
}

const filtersFromSettings = (settings: AlphaSearchRequest['settings']): WebSearchFilters => {
  const filters: WebSearchFilters = {
    maxResults: maxResultsForContextSize(settings?.search_context_size),
  };
  if (settings?.filters?.allowed_domains) filters.allowedDomains = settings.filters.allowed_domains;
  if (settings?.filters?.blocked_domains) filters.blockedDomains = settings.filters.blocked_domains;
  const loc = settings?.user_location;
  if (
    loc
    && (loc.city !== undefined || loc.region !== undefined || loc.country !== undefined || loc.timezone !== undefined)
  ) {
    filters.userLocation = {
      ...(loc.city !== undefined ? { city: loc.city } : {}),
      ...(loc.region !== undefined ? { region: loc.region } : {}),
      ...(loc.country !== undefined ? { country: loc.country } : {}),
      ...(loc.timezone !== undefined ? { timezone: loc.timezone } : {}),
    };
  }
  return filters;
};

// The configured passthrough model is private; missing models, disabled
// passthrough, and missing caller grants share the same 404 response.
const searchModelNotFoundError = () =>
  jsonProtocolError(404, { error: { message: 'Search model not found.', type: 'api_error' } }, 'local');

const wrapNonJsonError = (text: string, status: number) => ({
  error: {
    message: text.length > 0 ? text : `Upstream returned HTTP ${status}`,
    type: 'api_error',
  },
});

const resolvePassthroughCandidates = async (
  config: WebSearchConfig['passthroughOpenAiSearch'],
  services: GatewayServices,
): Promise<readonly GatewayModelCandidate[]> => {
  if (!config.enabled) return [];
  const allowedUpstreamIds = services.auth.upstreamIds;
  if (allowedUpstreamIds !== null && !allowedUpstreamIds.includes(config.upstreamId)) {
    return [];
  }
  const { candidates } = await enumerateModelCandidates({
    subject: services.auth.user,
    upstreamIds: [config.upstreamId],
    randomizeUpstreams: false,
    model: config.model,
    kind: 'chat',
    repo: services.gatewayRepo,
  });
  return candidates.filter(candidate => candidate.upstream.id === config.upstreamId);
};

const jsonOkResponse = (body: Record<string, unknown>): AlphaSearchSubRequestOutput => ({
  'http.head': {
    status: 200,
    headers: [['content-type', 'application/json']],
  },
  response: ok({
    kind: 'json',
    value: body,
  }),
});

const parseAlphaSearchHttpStage = gatewayHttpSpaces.alphaSearch.stage.step({
  name: 'alphaSearch:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      payload: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const { 'http.url': _url, 'http.method': _method, 'http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return {
        'http.head': {
          status: 400,
          headers: [['content-type', 'application/json']] as [string, string][],
        },
        'http.body': { kind: 'json' as const, value: { error: message } },
      };
    };

    if (rawBody.kind !== 'json') {
      return invalid('Malformed JSON in request body');
    }

    const validated = alphaSearchRequestSchema.safeParse(rawBody.value);
    if (!validated.success) {
      const issue = validated.error.issues[0];
      return invalid(issue?.message ?? 'Invalid input');
    }

    return await scope.next({
      ...rest,
      payload: validated.data,
    });
  },
});

const encodeAlphaSearchHttpStage = gatewayHttpSpaces.alphaSearch.stage.step({
  name: 'alphaSearch:encode-http',
  response: {
    needs: {
      'upstream.head': required,
      response: required,
    },
    consumes: ['upstream.head', 'response'],
    provides: {
      'http.head': required,
      'http.body': required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { 'upstream.head': upstreamHead, response, ...rest } = res;

    if (!response.ok) {
      const rendered = renderUpstreamErrorResponse(response.error, {
        head: upstreamHead,
        wrapNonJson: wrapNonJsonError,
      });
      return {
        ...rest,
        'http.head': rendered.head,
        'http.body': rendered.body,
      };
    }

    return {
      ...rest,
      'http.head': {
        status: upstreamHead?.status ?? 200,
        headers: filterResponseHeaders(upstreamHead?.headers ?? []),
      },
      'http.body': response.value,
    };
  },
});

const enterAlphaSearchCoreStage = gatewayHttpSpaces.alphaSearch.stage.branch({
  name: 'alphaSearch:enter-core',
  request: ALPHA_SEARCH_CORE_REQUEST,
  to: {
    core: {
      space: gatewayCoreSpaces.alphaSearch,
      response: {
        needs: GATEWAY_CORE_RESPONSE,
        consumes: ['http.head'],
        provides: {
          'upstream.head': required,
        },
      },
    },
  },
  execute: async (req, scope) => {
    const res = await scope.to.core(req);
    const { 'http.head': upstreamHead, ...rest } = res;
    return {
      ...rest,
      'upstream.head': upstreamHead,
    };
  },
});

const routeAlphaSearchCoreStage = gatewayCoreSpaces.alphaSearch.stage.step({
  name: 'alphaSearch:route',
  request: {
    needs: {
      'http.headers': required,
      payload: required,
    },
    provides: {
      'http.headers': required,
      candidates: required,
      payload: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    response: required,
  },
  execute: async (req, scope) => {
    const webSearchConfig = await scope.services.localWebSearch.loadConfig();

    if (webSearchConfig.passthroughOpenAiSearch.enabled) {
      const candidates = await resolvePassthroughCandidates(
        webSearchConfig.passthroughOpenAiSearch,
        scope.services,
      );
      if (candidates.length === 0) {
        scope.services.dump?.error('gateway');
        return {
          'http.head': null,
          response: err(searchModelNotFoundError()),
        };
      }

      const forwardedHeaders = filterHeaders(
        req['http.headers'],
        name => name.toLowerCase() === 'x-codex-turn-metadata',
      );
      const { model: _callerModel, ...request } = req.payload;
      return await scope.next({
        ...req,
        'http.headers': forwardedHeaders,
        candidates,
        payload: request,
      });
    }

    const body = req.payload as AlphaSearchRequest;
    try {
      assertLocalWebSearchSupport(body.commands ?? {});
    } catch (error) {
      if (error instanceof UnsupportedLocalWebSearchFeatureError) {
        return jsonOkResponse({ encrypted_output: null, output: error.message });
      }
      throw error;
    }

    const parsed = parseWebSearchOperations(body.commands ?? {});
    if (parsed.kind !== 'ops' || parsed.ops.length === 0) {
      return jsonOkResponse({
        encrypted_output: null,
        output: 'No web search commands were provided. Populate at least one of `search_query`, `open`, or `find`.',
      });
    }

    const responseLength = body.commands?.response_length;
    const session = scope.services.localWebSearch.createSession({
      ...(isSearchResponseLength(responseLength) ? { responseLength } : {}),
      filters: filtersFromSettings(body.settings),
      apiKeyId: scope.services.auth.apiKey.id,
      includeSearchActionSources: false,
      signal: scope.signal,
    });

    const batch = await startBatchFetch(parsed, session);
    const blocks = await Promise.all(parsed.ops.map(op => executeOperationToText(op, session, batch)));
    return jsonOkResponse({ encrypted_output: null, output: blocks.join('\n\n') });
  },
});

const resolveAlphaSearchSubRequestStage = gatewayCoreSpaces.alphaSearch.stage.step({
  name: 'alphaSearch:resolve-sub-request',
  request: {
    needs: {
      payload: required,
    },
    provides: {
      candidates: required,
      payload: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    response: required,
  },
  execute: async (req, scope) => {
    const webSearchConfig = await scope.services.localWebSearch.loadConfig();
    const candidates = await resolvePassthroughCandidates(
      webSearchConfig.passthroughOpenAiSearch,
      scope.services,
    );
    if (candidates.length === 0) {
      return {
        'http.head': null,
        response: err(searchModelNotFoundError()),
      };
    }

    const { model: _callerModel, ...request } = req.payload;
    return await scope.next({
      ...req,
      candidates,
      payload: request,
    });
  },
});

export const createAlphaSearchSubRequestEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<AlphaSearchSubRequestInput, AlphaSearchSubRequestOutput, GatewayServices> =>
  compile(gatewayCoreSpaces.alphaSearch.compose('gateway:alpha-search:sub-request', {
    request: ALPHA_SEARCH_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      resolveAlphaSearchSubRequestStage,
      createFailoverStage('alphaSearch', { name: 'alphaSearch:failover' }),
      createDispatchUpstreamStage('alphaSearch', {
        name: 'alphaSearch:dispatch-upstream',
        billable: false,
      }).to(buildUpstreamTargetsForOp(plugins, 'alphaSearch')),
    ],
  }));

export const createAlphaSearchEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices> => {
  const core = gatewayCoreSpaces.alphaSearch.compose('gateway:alpha-search:core', {
    request: ALPHA_SEARCH_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      routeAlphaSearchCoreStage,
      createFailoverStage('alphaSearch', { name: 'alphaSearch:failover' }),
      createDispatchUpstreamStage('alphaSearch', {
        name: 'alphaSearch:dispatch-upstream',
        billable: false,
      }).to(buildUpstreamTargetsForOp(plugins, 'alphaSearch')),
    ],
  });

  return compile(gatewayHttpSpaces.alphaSearch.compose('gateway:alpha-search', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseAlphaSearchHttpStage,
      encodeAlphaSearchHttpStage,
      enterAlphaSearchCoreStage.to({ core }),
    ],
  }));
};
