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
import { gatewayCoreSpaces } from '../../../common/index.ts';
import {
  resolvePassthroughCandidates,
  searchModelNotFoundError,
} from '../lib/passthrough.ts';
import type { AlphaSearchSubRequestOutput } from '../lib/schema.ts';
import { filterHeaders, ok, optional, required } from '@floway-dev/pipeline';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';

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

export const routeAlphaSearchCoreStage = gatewayCoreSpaces.alphaSearch.stage.step({
  name: 'gateway:alpha-search:route-search',
  request: {
    needs: {
      'inbound.http.headers': required,
      payload: required,
    },
    provides: {
      'inbound.http.headers': required,
      candidates: required,
      payload: required,
    },
  },
  response: {
    needs: {
      model: optional,
    },
    consumes: ['model'],
  },
  shortCircuit: {
    'outbound.http.head': required,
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
        return searchModelNotFoundError();
      }

      const forwardedHeaders = filterHeaders(
        req['inbound.http.headers'],
        name => name.toLowerCase() === 'x-codex-turn-metadata',
      );
      const { model: _callerModel, ...request } = req.payload;
      const { model: _resolvedModel, ...res } = await scope.next({
        ...req,
        'inbound.http.headers': forwardedHeaders,
        candidates,
        payload: request,
      });
      return res;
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
