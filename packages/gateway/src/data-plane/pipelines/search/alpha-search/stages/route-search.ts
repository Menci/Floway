import {
  assertLocalWebSearchSupport,
  executeOperationToText,
  isSearchResponseLength,
  maxResultsForContextSize,
  parseWebSearchOperations,
  startBatchFetch,
  UnsupportedLocalWebSearchFeatureError,
  type WebSearchFilters,
} from '../../../../tools/web-search/operations.ts';
import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
import type { GatewayServices } from '../../../common/index.ts';
import {
  resolvePassthroughCandidates,
  searchModelNotFoundError,
} from '../lib/passthrough.ts';
import type { AlphaSearchSubRequestOutput } from '../lib/schema.ts';
import {
  defineStep,
  filterHeaders,
  ok,
  required,
  service,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

const filtersFromSettings = (settings: OpenAIAlphaSearchPayload['settings']): WebSearchFilters => {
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

const jsonOkResponse = (body: Record<string, unknown>): AlphaSearchSubRequestOutput => ({
  'outbound.http.head': ok({ status: 200, headers: [['content-type', 'application/json']] }),
  response: ok({ kind: 'json', value: body }),
});

export const routeAlphaSearchCoreStage = defineStep({
  name: 'gateway:alpha-search:route-search',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.headers': required<HttpHeaders>(),
      payload: required<OpenAIAlphaSearchPayload>(),
    },
    provides: {
      'inbound.http.headers': required<HttpHeaders>(),
      candidates: required<readonly GatewayModelCandidate[]>(),
      payload: required<OpenAIAlphaSearchPayload>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'alphaSearch'>, UpstreamOperationError<'alphaSearch'>>>(),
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
        return searchModelNotFoundError();
      }

      const forwardedHeaders = filterHeaders(
        req['inbound.http.headers'],
        name => name.toLowerCase() === 'x-codex-turn-metadata',
      );
      const { model: _callerModel, ...request } = req.payload;
      return await scope.next({
        ...req,
        'inbound.http.headers': forwardedHeaders,
        candidates,
        payload: request,
      });
    }

    const body = req.payload;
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
